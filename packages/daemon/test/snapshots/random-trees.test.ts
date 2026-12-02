// packages/daemon/test/snapshots/random-trees.test.ts — master plan 6.1 + 6.6: for random trees, the captured tree equals
// the expected protected set (plus symlinks as link text), every excluded/partial path is in the report, no secret byte
// is in any store object, and a restore to a new directory is exact for protected files.
// Default 25 seeds; AIHUB_LONG=1 runs 500 seeds with files up to 2 MiB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomTree } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { treeMap } from '../../src/snapshots/capture.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { makeEngine, must, trig } from './helpers.ts';

const LONG = process.env.AIHUB_LONG === '1';
const SEEDS = LONG ? 500 : 25;
const MAX_BYTES = LONG ? 2 * 1024 * 1024 : 65536;

const coveredBy = (path: string, entries: { path: string }[]) =>
  entries.some((e) => e.path === path || (e.path.endsWith('/') && path.startsWith(e.path)));

test(`random trees: captured == protected set, report complete, no secret bytes stored, exact restore (${SEEDS} seeds)`, { timeout: 30 * 60_000 }, async () => {
  const { engine } = makeEngine();
  let restoredExact = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const exp = randomTree(seed, { maxBytes: MAX_BYTES });
    const r = must(await engine.capture({ trigger: trig(exp.root), pin: null, deadlineMs: null }));
    const store = engine.storeDir(r.row.repoId);
    const tree = treeMap(store, r.row.commit);
    const want = new Map<string, string>();
    for (const [p, f] of exp.protected) want.set(p, `${f.exec ? '100755' : '100644'} ${f.sha1}`);
    for (const [p] of exp.symlinks) want.set(p, tree.get(p) ?? 'missing-link');
    assert.deepEqual([...tree.keys()].sort(), [...want.keys()].sort(), `seed ${seed}: stored paths`);
    for (const [p, v] of want) assert.equal(tree.get(p), v, `seed ${seed}: ${p}`);
    const report = (await engine.report(r.row.id))!;
    for (const p of exp.ignored) assert.ok(coveredBy(p, report.entries.filter((e) => e.reasons.includes('gitignored'))), `seed ${seed}: ignored ${p} reported`);
    for (const [p, s] of exp.secrets) {
      const e = report.entries.find((x) => x.path === p);
      assert.ok(e, `seed ${seed}: secret ${p} reported`);
      assert.equal(e!.class, s.tracked ? 'excluded-but-tracked' : 'excluded');
      assert.equal(e!.sha256, null); assert.equal(e!.stored, false); assert.equal(e!.size, s.content.length);
    }
    for (const [p, t] of exp.symlinks) assert.equal(report.entries.find((e) => e.path === p)?.linkText, t, `seed ${seed}: link ${p}`);
    for (const d of exp.emptyDirs) assert.ok(report.entries.some((e) => e.path === d && e.reasons.includes('empty-dir')), `seed ${seed}: empty ${d}`);
    if (exp.secrets.size > 0) {
      const all = storeGit(store, ['cat-file', '--batch-all-objects', '--batch']);
      for (const [p, s] of exp.secrets) assert.equal(all.includes(s.content), false, `seed ${seed}: secret ${p} content in store`);
    }
    // exact restore of protected files into a new directory
    const target = join(makeTempRoot(`restore${seed}`), 'out');
    const pv = must(await engine.preview({ snapshot: r.row.id, target: { kind: 'new-worktree', path: target } }));
    must(await engine.restore({ previewToken: pv.token }));
    for (const [p, f] of exp.protected) {
      const abs = join(target, p);
      assert.ok(readFileSync(abs).equals(f.content), `seed ${seed}: restored ${p}`);
      assert.equal((lstatSync(abs).mode & 0o100) !== 0, f.exec, `seed ${seed}: exec bit ${p}`);
    }
    for (const [p, t] of exp.symlinks) assert.equal(readlinkSync(join(target, p)), t);
    restoredExact++;
  }
  assert.equal(restoredExact, SEEDS);
});
