// status.test.ts — `worktree_status` (owner M11) in the exact M10 v3 shape; lease state uses the holder's lifecycle;
// a refused worktree is reported conservatively, not as a failed call. Metadata only.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Lifecycle } from '../../../core/src/contracts/takeover.ts';
import { LeaseService } from '../../src/worktree/lease.ts';
import { createLabWorktree } from '../../src/worktree/labWorktree.ts';
import { worktreeStatus } from '../../src/worktree/status.ts';
import { g, labRepo, tempLab } from './helpers.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const IDLE = 15 * 60 * 1000;
const NOW = 1_700_000_000_000;
const ROW_KEYS = ['path', 'worktreeId', 'branch', 'head', 'dirty', 'task', 'lease', 'overlaps'];

test('worktree_status: M10 v3 row shape, lease held / idle / ended, active task, per-worktree overlaps, no content', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const a = createLabWorktree({ labRoot: lab, repo, name: 'a' });
  const b = createLabWorktree({ labRoot: lab, repo, name: 'b' });
  const c = createLabWorktree({ labRoot: lab, repo, name: 'c' });
  let now = NOW;
  const life: Record<string, Lifecycle> = { 'claude:e-1': 'ended' };
  const lifecycle = (r: { app: string; sessionId: string }) => life[`${r.app}:${r.sessionId}`] ?? 'active';
  const leases = new LeaseService({ hubHome: mkdtempSync(join(tmpdir(), 'aihub-hub-')), idleMs: IDLE, now: () => now, holderState: (r) => ({ lifecycle: lifecycle(r), interrupt: null }), suggest: () => null });
  leases.acquire(sha(b.path), b.path, { app: 'cursor', sessionId: 'u-1' }, 'session-start');
  now += IDLE;
  leases.acquire(sha(a.path), a.path, { app: 'codex', sessionId: 'c-1' }, 'session-start');
  leases.acquire(sha(c.path), c.path, { app: 'claude', sessionId: 'e-1' }, 'session-start');
  writeFileSync(join(a.path, 'a.txt'), 'A-CONTENT\n');
  writeFileSync(join(b.path, 'a.txt'), 'B-CONTENT\n');
  const st = worktreeStatus(repo, { leases, tasks: { activeTask: (w) => (w === sha(a.path) ? 'task-a' : null) }, now: now + 1000, idleMs: IDLE, baseRef: 'main', lifecycle });
  assert.deepEqual(Object.keys(st), ['v', 'worktrees']);
  for (const r of st.worktrees) assert.deepEqual(Object.keys(r), ROW_KEYS);
  assert.deepEqual(st.worktrees.map((w) => [w.branch, w.dirty, w.lease?.state ?? null, w.lease?.app ?? null, w.task, w.overlaps]), [
    ['main', false, null, null, null, []],
    ['aihub/a', true, 'held', 'codex', 'task-a', ['a.txt']],
    ['aihub/b', true, 'idle', 'cursor', null, ['a.txt']],
    ['aihub/c', false, 'ended', 'claude', null, []]]);
  assert.ok(!JSON.stringify(st).includes('CONTENT'), 'no file content');
});

test('M11-M5: a worktree git refuses is reported dirty with no overlaps; the call still succeeds', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const a = createLabWorktree({ labRoot: lab, repo, name: 'a' });
  g(repo, 'config', 'extensions.worktreeConfig', 'true');
  g(a.path, 'config', '--worktree', 'core.fsmonitor', '/bin/true');
  const leases = new LeaseService({ hubHome: mkdtempSync(join(tmpdir(), 'aihub-hub-')), idleMs: IDLE, now: () => NOW, holderState: () => ({ lifecycle: 'active', interrupt: null }), suggest: () => null });
  const st = worktreeStatus(repo, { leases, tasks: { activeTask: () => null }, now: NOW, idleMs: IDLE, baseRef: 'main', lifecycle: () => 'active' });
  assert.deepEqual(st.worktrees.map((w) => [w.branch, w.dirty, w.overlaps]), [['main', false, []], ['aihub/a', true, []]]);
});

test('review I2: the change scan has a time budget; a spent budget gives conservative rows and the call still answers', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  createLabWorktree({ labRoot: lab, repo, name: 'a' });
  const leases = new LeaseService({ hubHome: mkdtempSync(join(tmpdir(), 'aihub-hub-')), idleMs: IDLE, now: () => NOW, holderState: () => null, suggest: () => null });
  const st = worktreeStatus(repo, { leases, tasks: { activeTask: () => null }, now: NOW, idleMs: IDLE, baseRef: 'main', lifecycle: () => null, budgetMs: 0 });
  assert.deepEqual(st.worktrees.map((w) => [w.branch, w.dirty, w.overlaps]), [['main', true, []], ['aihub/a', true, []]]);
});
