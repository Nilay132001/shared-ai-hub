// packages/daemon/test/snapshots/human.test.ts — human-only actions (m10-functions §5): restore, pin and unpin run only
// after approval; a refusal writes nothing. The cross-process store lock serialises the CLI engine with aihubd's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { acquireStoreLock, LockTimeoutError } from '../../src/snapshots/lock.ts';
import { engineForCli, humanPin, humanRestore, humanUnpin } from '../../src/snapshots/human.ts';
import type { HumanApproval } from '../../src/snapshots/human.ts';
import { M6_MIGRATIONS, makeEngine, must, trig } from './helpers.ts';
import { testGitEnv } from '../../../fixtures/src/git-trees.ts';

const allowAll = () => ({ ok: true as const, value: { secretPatterns: [] } });
const yes: HumanApproval = () => ({ ok: true, value: { method: 'tty-phrase' } });
const no: HumanApproval = () => ({ ok: false, error: 'agent-context', detail: 'agent ancestor' });

test('human restore: preview is shown, refusal writes nothing, approval restores; the action names are fixed', async () => {
  const { engine } = makeEngine();
  const root = initRepo('human');
  writeFileSync(join(root, 'a.txt'), 'v1\n');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  writeFileSync(join(root, 'a.txt'), 'v2\n');
  const asked: string[] = [];
  let shown = 0;
  const refused = await humanRestore(engine, { snapshot: snap.id, target: { kind: 'files', paths: ['a.txt'] } },
    { approve: (a, s) => { asked.push(a); assert.match(s, /1 overwrite/); return no('', ''); }, show: () => { shown++; } });
  assert.equal(!refused.ok && refused.error, 'not-approved');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'v2\n');
  assert.equal(engine.previews.size, 0, 'refused preview token discarded');
  assert.equal(engine.list().length, 1, 'no pre-restore snapshot without approval');
  const done = must(await humanRestore(engine, { snapshot: snap.id, target: { kind: 'files', paths: ['a.txt'] } }, { approve: yes, show: () => { shown++; } }));
  assert.deepEqual(done.restored, ['a.txt']);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'v1\n');
  assert.deepEqual(asked, ['restore']); assert.equal(shown, 2);
});

test('human pin/unpin: refused → unchanged; approved → applied; unknown id → not-found without asking', async () => {
  const { engine } = makeEngine();
  const root = initRepo('human-pin');
  writeFileSync(join(root, 'a'), 'a\n');
  const id = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row.id;
  const r1 = await humanPin(engine, id, { reason: 'user', task: null }, no);
  assert.equal(!r1.ok && r1.error, 'not-approved'); assert.deepEqual(engine.catalog.get(id)!.pins, []);
  assert.deepEqual(must(await humanPin(engine, id, { reason: 'user', task: null }, yes)).pins.map((p) => p.reason), ['user']);
  const r2 = await humanUnpin(engine, id, 'user', null, no);
  assert.equal(!r2.ok && r2.error, 'not-approved'); assert.equal(engine.catalog.get(id)!.pins.length, 1);
  assert.deepEqual(must(await humanUnpin(engine, id, 'user', null, yes)).pins, []);
  let asked = false;
  const r3 = await humanPin(engine, 'NOPE', { reason: 'user', task: null }, () => { asked = true; return yes('', ''); });
  assert.equal(!r3.ok && r3.error, 'not-found'); assert.equal(asked, false);
});

test('store lock: a second holder waits; a held lock times a deadline-bound capture out; the CLI engine shares the catalog', async () => {
  const { engine, hub } = makeEngine();
  const root = initRepo('human-lock');
  writeFileSync(join(root, 'a'), 'a\n');
  const first = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const lockFile = `${engine.storeDir(first.repoId)}.lock`;
  const held = await acquireStoreLock(lockFile);                                  // e.g. the CLI mid-restore
  await assert.rejects(acquireStoreLock(lockFile, { timeoutMs: 100 }), LockTimeoutError);
  writeFileSync(join(root, 'a'), 'b\n');
  const r = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: 200 });
  assert.equal(!r.ok && r.error, 'timeout');
  held.release();
  must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  const cli = engineForCli(hub, { migrations: M6_MIGRATIONS, gitEnv: testGitEnv(), validatePolicy: allowAll, diskMode: () => 'normal' });
  assert.equal(cli.engine.list().length, 2, 'CLI engine sees the daemon catalog');
  assert.equal(cli.engine.pendingRestore(first.worktree, 'a'), null);
});

test('engineForCli: never creates or migrates the database; refuses a schema version other than its own', async () => {
  const { makeTempRoot } = await import('../../../fixtures/src/tree.ts');
  const { openDb, userVersion } = await import('../../src/db.ts');
  const { PRE_M6_MIGRATIONS: MIGRATIONS } = await import('./helpers.ts');
  const { CliDatabaseError } = await import('../../src/snapshots/human.ts');
  const { existsSync } = await import('node:fs');
  const empty = makeTempRoot('cli-none');
  const opts = { validatePolicy: allowAll, diskMode: () => 'normal' as const };
  assert.throws(() => engineForCli(empty, { migrations: M6_MIGRATIONS, ...opts }), CliDatabaseError);
  assert.equal(existsSync(join(empty, 'db', 'aihub.sqlite')), false, 'not created');
  const older = makeTempRoot('cli-old');                       // an installed aihubd that has not migrated yet
  openDb(join(older, 'db', 'aihub.sqlite'), MIGRATIONS).close();
  assert.throws(() => engineForCli(older, { migrations: M6_MIGRATIONS, ...opts }), /restart or reinstall aihubd/);
  const check = openDb(join(older, 'db', 'aihub.sqlite'), MIGRATIONS);
  assert.equal(userVersion(check), MIGRATIONS.length, 'still the old version: the CLI did not migrate');
  check.close();
  const newer = makeTempRoot('cli-new');                       // aihubd newer than this CLI
  openDb(join(newer, 'db', 'aihub.sqlite'), M6_MIGRATIONS).close();
  assert.throws(() => engineForCli(newer, { migrations: MIGRATIONS, ...opts }), /update it/);
  const { db } = engineForCli(newer, { migrations: M6_MIGRATIONS, ...opts });
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1, "M3's pragmas");
  db.close();
});

test('cliDiskMode: the daemon\'s mode when it answers; read-only below minFreeBytes when it does not (review M11)', async () => {
  const { cliDiskMode } = await import('../../src/snapshots/human.ts');
  assert.equal(cliDiskMode('pinned-only', 1e12), 'pinned-only');
  assert.equal(cliDiskMode(null, 100 * 1024 * 1024), 'read-only');
  assert.equal(cliDiskMode(null, 50 * 1024 ** 3), 'normal');
});

test('human pin runs under the store lock (review I1): it waits for a holder instead of racing thinning', async () => {
  const { engine } = makeEngine();
  const root = initRepo('human-pinlock');
  writeFileSync(join(root, 'a'), 'a\n');
  const row = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const held = await acquireStoreLock(`${engine.storeDir(row.repoId)}.lock`);
  let done = false;
  const p = humanPin(engine, row.id, { reason: 'user', task: null }, yes).then((r) => { done = true; return r; });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(done, false, 'pin waits while the lock is held');
  held.release();
  assert.deepEqual(must(await p).pins.map((x) => x.reason), ['user']);
});
