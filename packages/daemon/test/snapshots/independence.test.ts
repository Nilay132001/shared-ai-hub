// packages/daemon/test/snapshots/independence.test.ts — master plan 6.8 (independence) and 6.7 (bundle backup).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, randomTree } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { pruneBundles, verifyBundle } from '../../src/snapshots/bundle.ts';
import { NO_PRE_RESTORE_NOTE } from '../../src/snapshots/restore.ts';
import { makeEngine, must, trig } from './helpers.ts';

test('independence (6.8): with the source repo gone (gc, objects moved away, repo moved away), every snapshot is RESTORED into a new directory, byte-exact with exec bits (review C1)', async () => {
  const { engine } = makeEngine();
  const cases: { id: string; exp: ReturnType<typeof randomTree> }[] = [];
  for (let seed = 900; seed < 905; seed++) {
    const exp = randomTree(seed, { maxFiles: 40 });
    const r = must(await engine.capture({ trigger: trig(exp.root), pin: null, deadlineMs: null }));
    cases.push({ id: r.row.id, exp });
    git(exp.root, ['gc', '-q', '--prune=now']);
    renameSync(join(exp.root, '.git', 'objects'), join(exp.root, '.git', 'objects-moved-away'));
    mkdirSync(join(exp.root, '.git', 'objects'));
    renameSync(exp.root, `${exp.root}-moved-away`);
  }
  let restored = 0;
  for (const { id, exp } of cases) {
    assert.equal(existsSync(exp.root), false);
    assert.equal(await engine.verify(id), 'ok');
    const out = join(makeTempRoot('indep'), 'out');
    const pv = must(await engine.preview({ snapshot: id, target: { kind: 'new-worktree', path: out } }));
    const res = must(await engine.restore({ previewToken: pv.token }));
    assert.equal(res.preRestoreSnapshot, null); assert.equal(res.note, NO_PRE_RESTORE_NOTE);
    for (const [p, f] of exp.protected) {
      assert.ok(readFileSync(join(out, p)).equals(f.content), `seed ${exp.seed}: ${p}`);
      assert.equal((lstatSync(join(out, p)).mode & 0o100) !== 0, f.exec, `seed ${exp.seed}: exec ${p}`);
    }
    for (const [p, t] of exp.symlinks) assert.equal(readlinkSync(join(out, p)), t);
    restored++;
  }
  assert.equal(restored, cases.length, '100 %');
});

test('bundle (6.7): a fresh hub home rebuilt from the bundle alone restores every snapshot byte-exact (review I7)', async () => {
  const { engine } = makeEngine();
  const exp = randomTree(77, { maxFiles: 30 });
  const r1 = must(await engine.capture({ trigger: trig(exp.root), pin: { reason: 'user', task: null }, deadlineMs: null }));
  writeFileSync(join(exp.root, 'later.txt'), 'later\n');
  const r2 = must(await engine.capture({ trigger: trig(exp.root), pin: null, deadlineMs: null }));
  const dest = makeTempRoot('bundles');
  const path = await engine.backup(r1.row.repoId, dest);
  verifyBundle(path);
  const { engine: fresh } = makeEngine();                     // hub home lost: new DB, no stores
  assert.equal(await fresh.importBundle(path, r1.row.repoId), 2);
  assert.deepEqual(fresh.catalog.get(r1.row.id)!.pins.map((p) => p.reason), ['user'], 'pins come back with the catalog');
  for (const [row, extra] of [[r1.row, null], [r2.row, 'later.txt']] as const) {
    assert.equal(await fresh.verify(row.id), 'ok');
    const out = join(makeTempRoot('from-bundle'), 'out');
    const pv = must(await fresh.preview({ snapshot: row.id, target: { kind: 'new-worktree', path: out } }));
    must(await fresh.restore({ previewToken: pv.token }));
    for (const [p, f] of exp.protected) assert.ok(readFileSync(join(out, p)).equals(f.content), p);
    if (extra) assert.equal(readFileSync(join(out, extra), 'utf8'), 'later\n');
  }
});

test('bundle: the last N bundles of a repo are kept; other files in the backup dir are never touched', () => {
  const dest = makeTempRoot('prune');
  const repo = 'a'.repeat(64);
  for (const d of ['20261101', '20261102', '20261103']) writeFileSync(join(dest, `${repo}-${d}.bundle`), 'x');
  writeFileSync(join(dest, `${'b'.repeat(64)}-20261101.bundle`), 'other repo');
  writeFileSync(join(dest, 'notes.txt'), 'user file');
  assert.deepEqual(pruneBundles(dest, repo, 2), [`${repo}-20261101.bundle`]);
  assert.deepEqual(readdirSync(dest).sort(), [`${repo}-20261102.bundle`, `${repo}-20261103.bundle`, `${'b'.repeat(64)}-20261101.bundle`, 'notes.txt'].sort());
});
