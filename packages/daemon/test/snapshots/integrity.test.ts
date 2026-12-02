// packages/daemon/test/snapshots/integrity.test.ts — master plan 6.5: verify on write, fsck, random restore-compare,
// a corrupted object is detected and the snapshot is refused for restore.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { restoreCompare } from '../../src/snapshots/integrity.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { makeEngine, must, trig } from './helpers.ts';

test('integrity: a fresh snapshot verifies, fscks and restore-compares', async () => {
  const { engine } = makeEngine();
  const root = initRepo('integ-ok');
  writeFileSync(join(root, 'a.txt'), 'hello\n');
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(r.row.integrity, 'ok');
  assert.equal(await engine.verify(r.row.id), 'ok');
  assert.deepEqual(await engine.fsck(r.row.repoId), { ok: true, failed: [], orphans: [] });
  assert.ok(restoreCompare(engine.storeDir(r.row.repoId), r.row));
});

test('integrity: a corrupted loose object is detected; preview refuses the snapshot', async () => {
  const { engine } = makeEngine();
  const root = initRepo('integ-bad');
  writeFileSync(join(root, 'victim.txt'), 'precious content\n');
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  const store = engine.storeDir(r.row.repoId);
  const sha = storeGit(store, ['rev-parse', `${r.row.commit}:victim.txt`]).toString().trim();
  const obj = join(store, 'objects', sha.slice(0, 2), sha.slice(2));
  assert.ok(readdirSync(join(store, 'objects', sha.slice(0, 2))).includes(sha.slice(2)), 'small import → loose object');
  const buf = readFileSync(obj);
  buf[buf.length - 3] ^= 0xff;                                    // flip bits in the compressed body
  chmodSync(obj, 0o644); writeFileSync(obj, buf);
  assert.equal(await engine.verify(r.row.id), 'failed');
  const f = await engine.fsck(r.row.repoId);
  assert.equal(f.ok, false); assert.deepEqual(f.failed, [r.row.id]);
  assert.equal(restoreCompare(store, r.row), false);
  const pv = await engine.preview({ snapshot: r.row.id, target: { kind: 'files', paths: ['victim.txt'] } });
  assert.equal(!pv.ok && pv.error, 'integrity-failed');
});

test('integrity: a store with alternates is refused', async () => {
  const { engine } = makeEngine();
  const root = initRepo('integ-alt');
  writeFileSync(join(root, 'a'), 'a\n');
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  writeFileSync(join(engine.storeDir(r.row.repoId), 'objects', 'info', 'alternates'), join(root, '.git', 'objects') + '\n');
  writeFileSync(join(root, 'a'), 'b\n');
  const r2 = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!r2.ok && r2.error, 'store-refused');
  assert.equal(await engine.verify(r.row.id), 'failed');
});

test('integrity: a corrupt latest snapshot never stops later captures; it is marked failed and skipped (review I2)', async () => {
  const { engine } = makeEngine();
  const root = initRepo('integ-latest');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  const r1 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  writeFileSync(join(root, 'a.txt'), 'two\n');
  const r2 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  const store = engine.storeDir(r2.row.repoId);
  const tree = r2.row.tree;
  const obj = join(store, 'objects', tree.slice(0, 2), tree.slice(2));        // corrupt the latest snapshot's tree object
  const buf = readFileSync(obj); buf[buf.length - 3] ^= 0xff; chmodSync(obj, 0o644); writeFileSync(obj, buf);
  writeFileSync(join(root, 'a.txt'), 'three\n');
  const r3 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(r3.unchanged, false);
  assert.equal(engine.catalog.get(r2.row.id)!.integrity, 'failed');
  assert.equal(engine.catalog.get(r1.row.id)!.integrity, 'ok');
  assert.ok(restoreCompare(store, r3.row));
});
