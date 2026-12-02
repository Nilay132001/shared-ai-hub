// packages/daemon/test/snapshots/capture.test.ts — basic capture, store shape, dedupe, source repo untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, initRepo } from '../../../fixtures/src/git-trees.ts';
import { hashTree } from './tree-hash.ts';
import { makeEngine, must, trig } from './helpers.ts';
import { storeGit } from '../../src/snapshots/store.ts';

test('capture: parentless commit + report ref in a bare store without alternates; source .git untouched', async () => {
  const { engine } = makeEngine();
  const root = initRepo('cap');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  git(root, ['add', 'a.txt']); git(root, ['commit', '-q', '-m', 'c1']);
  writeFileSync(join(root, 'b.txt'), 'untracked\n');
  const before = hashTree(join(root, '.git'));
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.deepEqual(hashTree(join(root, '.git')), before, 'source .git unchanged');
  assert.equal(r.unchanged, false);
  assert.equal(r.row.counts.protected, 2);
  const store = engine.storeDir(r.row.repoId);
  assert.equal(existsSync(join(store, 'objects', 'info', 'alternates')), false);
  assert.equal(storeGit(store, ['rev-parse', '--is-bare-repository']).toString().trim(), 'true');
  assert.equal(storeGit(store, ['rev-list', '--parents', '-n', '1', r.row.commit]).toString().trim(), r.row.commit, 'parentless');
  assert.match(r.row.ref, new RegExp(`^refs/snap/${r.row.worktree}/${r.row.id}$`));
  const rep = await engine.report(r.row.id);
  assert.equal(rep?.v, 1);
  assert.equal(rep?.snapshot, r.row.id);
});

test('capture: identical tree is not recorded twice; a pin on an unchanged capture lands on the previous row', async () => {
  const { engine } = makeEngine();
  const root = initRepo('dedupe');
  writeFileSync(join(root, 'a.txt'), 'x\n');
  const a = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  const b = must(await engine.capture({ trigger: trig(root), pin: { reason: 'user', task: null }, deadlineMs: null }));
  assert.equal(b.unchanged, true);
  assert.equal(b.row.id, a.row.id);
  assert.deepEqual(b.row.pins.map((p) => p.reason), ['user']);
  assert.equal(engine.list({ worktree: a.row.worktree }).length, 1);
  writeFileSync(join(root, 'a.txt'), 'y\n');
  const c = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(c.unchanged, false);
  assert.equal(engine.list({ worktree: a.row.worktree }).length, 2);
});

test('capture: errors for a missing path and a non-repo dir', async () => {
  const { engine, hub } = makeEngine();
  const r1 = await engine.capture({ trigger: { ...trig(hub), worktreePath: join(hub, 'nope') }, pin: null, deadlineMs: null });
  assert.equal(r1.ok, false); assert.equal(!r1.ok && r1.error, 'worktree-missing');
  const r2 = await engine.capture({ trigger: trig(hub), pin: null, deadlineMs: null });
  assert.equal(r2.ok, false); assert.equal(!r2.ok && r2.error, 'not-a-repo');
});
