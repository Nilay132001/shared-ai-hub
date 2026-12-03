// discovery.test.ts — 11.1: `git worktree list --porcelain -z` and mapping to tasks.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { commonDir, listWorktrees, mapToTasks, parsePorcelainZ } from '../../src/worktree/discovery.ts';
import { createLabWorktree } from '../../src/worktree/labWorktree.ts';
import { labRepo, tempLab } from './helpers.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('porcelain -z parser: branch, detached, bare, locked, prunable', () => {
  const out = ['worktree /r', 'HEAD aaa', 'branch refs/heads/main', '', 'worktree /r-x', 'HEAD bbb', 'detached', 'locked moving disks', '',
    'worktree /r-y', 'HEAD ccc', 'branch refs/heads/y', 'prunable gitdir file points to non-existent location', '', 'worktree /bare', 'bare', '', ''].join('\0');
  const r = parsePorcelainZ(out);
  assert.deepEqual(r.map((w) => [w.path, w.branch, w.detached, w.bare, w.locked, w.prunable !== null]), [
    ['/r', 'main', false, false, null, false], ['/r-x', null, true, false, 'moving disks', false],
    ['/r-y', 'y', false, false, null, true], ['/bare', null, false, true, null, false]]);
});

test('lab: add worktrees → discovered with M2 ids; a moved-away worktree shows as prunable with no id', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const w1 = createLabWorktree({ labRoot: lab, repo, name: 'one' });
  const w2 = createLabWorktree({ labRoot: lab, repo, name: 'two' });
  let ws = listWorktrees(repo);
  assert.deepEqual(ws.map((w) => w.path), [repo, w1.path, w2.path]);
  assert.deepEqual(ws.map((w) => w.worktreeId), [sha(repo), sha(w1.path), sha(w2.path)]);
  assert.deepEqual(ws.map((w) => w.branch), ['main', 'aihub/one', 'aihub/two']);
  assert.equal(commonDir(w1.path), realpathSync(join(repo, '.git')));
  mkdirSync(join(lab, 'moved'));
  renameSync(w2.path, join(lab, 'moved', 'two'));                 // "removed" without deleting anything
  ws = listWorktrees(repo);
  assert.notEqual(ws[2].prunable, null);
  assert.equal(ws[2].worktreeId, null);
  const mapped = mapToTasks(ws, { activeTask: (id) => (id === sha(w1.path) ? 'task-1' : null) });
  assert.deepEqual(mapped.map((m) => m.task), [null, 'task-1', null]);
});

test('review I2: listWorktrees and commonDir honour the until/clock deadline (spent budget → GitFailed, no spawn)', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const clock = () => 5_000;
  assert.throws(() => listWorktrees(repo, { until: 5_000, clock }), /time budget spent/);
  assert.throws(() => commonDir(repo, { until: 4_000, clock }), /time budget spent/);
  assert.equal(listWorktrees(repo, { until: 15_000, clock }).length, 1);
});
