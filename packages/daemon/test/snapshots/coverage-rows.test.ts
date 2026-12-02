// packages/daemon/test/snapshots/coverage-rows.test.ts — one test per spec §5.1 row (master plan 6.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GIT_STILL_HAS_IT, STANDING_NOTES } from '../../../core/src/contracts/snapshot.ts';
import type { CoverageEntry } from '../../../core/src/contracts/snapshot.ts';
import { addAcl, git, initRepo, mkfifo, setXattr, sparseFile } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { treeMap } from '../../src/snapshots/capture.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import type { SnapshotEngine } from '../../src/snapshots/engine.ts';
import { makeEngine, must, trig } from './helpers.ts';

async function snap(engine: SnapshotEngine, root: string, extra: { clonedPaths?: string[] } = {}) {
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null, ...extra }));
  const report = (await engine.report(r.row.id))!;
  const tree = treeMap(engine.storeDir(r.row.repoId), r.row.commit);
  const entry = (p: string): CoverageEntry | undefined => report.entries.find((e) => e.path === p);
  return { r, report, tree, entry, store: engine.storeDir(r.row.repoId) };
}

/** Restore-report side of a row (master plan 6.1 "reported in the restore report", review I12): the preview row carries
 *  the class and reasons of the coverage entry, the apply result lists the entry in `reported`. */
async function restoreRow(engine: SnapshotEngine, id: string, rel: string, action: string) {
  const report = (await engine.report(id))!;
  const entry = report.entries.find((e) => e.path === rel)!;
  const pv = must(await engine.preview({ snapshot: id, target: { kind: 'files', paths: [rel] } }));
  assert.deepEqual({ class: pv.files[0].class, reasons: pv.files[0].reasons, action: pv.files[0].action },
    { class: entry.class, reasons: entry.reasons, action }, `preview row of ${rel}`);
  const res = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(res.reported.map((e) => e.path), [rel], `restore report lists ${rel}`);
  return res;
}

async function restoreFiles(engine: SnapshotEngine, id: string, paths: string[]) {
  const pv = must(await engine.preview({ snapshot: id, target: { kind: 'files', paths } }));
  return { pv, res: must(await engine.restore({ previewToken: pv.token })) };
}

test('row protected: tracked file restored exactly with its exec bit', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-tracked');
  writeFileSync(join(root, 'run.sh'), '#!/bin/sh\necho hi\n'); chmodSync(join(root, 'run.sh'), 0o755);
  git(root, ['add', 'run.sh']); git(root, ['commit', '-q', '-m', 'c']);
  const s = await snap(engine, root);
  assert.equal(s.entry('run.sh'), undefined, 'protected files have no report entry');
  assert.match(s.tree.get('run.sh')!, /^100755 /);
  writeFileSync(join(root, 'run.sh'), 'broken\n'); chmodSync(join(root, 'run.sh'), 0o644);
  const { pv, res } = await restoreFiles(engine, s.r.row.id, ['run.sh']);
  assert.equal(pv.files[0].action, 'restore');
  assert.deepEqual(pv.files[0].diff, { added: 2, removed: 1 });   // line multiset delta
  assert.deepEqual(res.restored, ['run.sh']);
  assert.equal(readFileSync(join(root, 'run.sh'), 'utf8'), '#!/bin/sh\necho hi\n');
  assert.equal(lstatSync(join(root, 'run.sh')).mode & 0o777, 0o755);
});

test('row protected: untracked non-ignored file is stored', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-untracked');
  writeFileSync(join(root, 'notes.md'), 'draft\n');
  const s = await snap(engine, root);
  assert.ok(s.tree.has('notes.md'));
  assert.equal(s.r.row.counts.protected, 1);
});

test('row excluded: gitignored file and node_modules-style tree are reported, never stored', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-ignored');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n*.log\n');
  writeFileSync(join(root, 'debug.log'), 'IGNORED-CONTENT-1\n');
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'IGNORED-CONTENT-2\n');
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('debug.log')?.reasons, ['gitignored']);
  assert.equal(s.entry('debug.log')?.size, 18);
  assert.deepEqual(s.entry('node_modules/')?.reasons, ['gitignored']);
  assert.deepEqual([...s.tree.keys()], ['.gitignore']);
  const all = storeGit(s.store, ['cat-file', '--batch-all-objects', '--batch']);
  assert.equal(all.includes('IGNORED-CONTENT'), false);
});

test('row excluded: untracked .env, x.pem, id.key — size only, no hash, no content in the store', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-secret');
  const secret = (n: number) => `LAB_CANARY_6_${n}`;
  writeFileSync(join(root, '.env'), `TOKEN=${secret(1)}\n`);
  writeFileSync(join(root, 'x.pem'), `${secret(2)}\n`);
  writeFileSync(join(root, 'id.key'), `${secret(3)}\n`);
  const s = await snap(engine, root);
  for (const p of ['.env', 'x.pem', 'id.key']) {
    const e = s.entry(p)!;
    assert.equal(e.class, 'excluded'); assert.deepEqual(e.reasons, ['secret-pattern']);
    assert.equal(e.sha256, null); assert.equal(e.stored, false); assert.equal(e.size, readFileSync(join(root, p)).length);
  }
  const all = storeGit(s.store, ['cat-file', '--batch-all-objects', '--batch']);
  for (let n = 1; n <= 3; n++) assert.equal(all.includes(secret(n)), false);
});

test('row excluded-but-tracked: a tracked .env.example is not stored and is listed with "git still has this file"', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-ebt');
  writeFileSync(join(root, '.env.example'), 'KEY=placeholder\n');
  git(root, ['add', '.env.example']); git(root, ['commit', '-q', '-m', 'c']);
  const s = await snap(engine, root);
  const e = s.entry('.env.example')!;
  assert.equal(e.class, 'excluded-but-tracked'); assert.equal(e.note, GIT_STILL_HAS_IT); assert.equal(e.stored, false);
  assert.equal(s.tree.has('.env.example'), false);
  const pv = must(await engine.preview({ snapshot: s.r.row.id, target: { kind: 'files', paths: ['.env.example'] } }));
  assert.equal(pv.files[0].action, 'report-only');
});

test('row excluded: .git internals never captured; standing notes in every report', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-gitint');
  writeFileSync(join(root, 'a'), 'a\n');
  git(root, ['add', 'a']); git(root, ['commit', '-q', '-m', 'c']); git(root, ['stash', 'list']);
  const s = await snap(engine, root);
  assert.equal([...s.tree.keys()].some((p) => p === '.git' || p.startsWith('.git/')), false);
  assert.deepEqual(s.report.notes, [...STANDING_NOTES]);
});

test('row excluded: other worktrees and nested repos; files outside the worktree never captured', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-wt');
  writeFileSync(join(root, 'a'), 'a\n');
  git(root, ['add', 'a']); git(root, ['commit', '-q', '-m', 'c']);
  const outside = join(makeTempRoot('row-wt-out'), 'linked');
  git(root, ['worktree', 'add', '-q', outside]);
  writeFileSync(join(outside, 'only-in-linked.txt'), 'x\n');
  git(root, ['worktree', 'add', '-q', join(root, 'inner-wt')]);
  mkdirSync(join(root, 'nested')); git(join(root, 'nested'), ['init', '-q']);
  writeFileSync(join(root, 'nested', 'n.txt'), 'n\n');
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('inner-wt/')?.reasons, ['other-worktree']);
  assert.deepEqual(s.entry('nested/')?.reasons, ['nested-repo']);
  assert.deepEqual([...s.tree.keys()].sort(), ['a']);
  const s2 = await snap(engine, outside);           // the linked worktree gets its own snapshots in the same store
  assert.equal(s2.r.row.repoId, s.r.row.repoId);
  assert.notEqual(s2.r.row.worktree, s.r.row.worktree);
  assert.deepEqual([...s2.tree.keys()].sort(), ['a', 'only-in-linked.txt']);
});

test('row excluded: FIFO (git never lists special files) is not stored; standing note covers it', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-fifo');
  mkfifo(join(root, 'pipe'));
  writeFileSync(join(root, 'f'), 'f\n');
  const s = await snap(engine, root);
  assert.deepEqual([...s.tree.keys()], ['f']);
  assert.ok(s.report.notes.some((n) => n.startsWith('special-files')));
});

test('row partial: > 50 MiB file — hash + size only, "not restorable"', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-large');
  const size = 50 * 1024 * 1024 + 1;
  sparseFile(join(root, 'big.bin'), size);
  const h = createHash('sha256'); const z = Buffer.alloc(1 << 20);
  let left = size; while (left > 0) { const n = Math.min(left, z.length); h.update(z.subarray(0, n)); left -= n; }
  const s = await snap(engine, root);
  const e = s.entry('big.bin')!;
  assert.deepEqual(e.reasons, ['too-large']); assert.equal(e.stored, false); assert.equal(e.size, size);
  assert.equal(e.sha256, h.digest('hex'));
  await restoreRow(engine, s.r.row.id, 'big.bin', 'not-restorable');
});

test('row partial: a file changing during capture is re-captured once, then marked unstable (stored)', async () => {
  const root = initRepo('row-unstable');
  writeFileSync(join(root, 'grow.txt'), 'start\n');
  writeFileSync(join(root, 'once.txt'), 'start\n');
  let onceDone = false;
  let racing = true;
  const { engine } = makeEngine({ afterRead: (rel) => {
    if (rel === 'grow.txt' && racing) appendFileSync(join(root, 'grow.txt'), 'more\n');     // changes on every read
    if (rel === 'once.txt' && !onceDone) { onceDone = true; appendFileSync(join(root, 'once.txt'), 'late\n'); }
  } });
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('grow.txt')?.reasons, ['unstable']);
  assert.equal(s.entry('grow.txt')?.stored, true);
  assert.equal(s.entry('once.txt'), undefined, 're-captured once, then stable');
  assert.ok(s.tree.has('once.txt'));
  const storedContent = storeGit(s.store, ['cat-file', 'blob', s.tree.get('grow.txt')!.split(' ')[1]]);
  racing = false;                                              // the writer stops; restore the stored version
  writeFileSync(join(root, 'grow.txt'), 'replaced\n');
  await restoreRow(engine, s.r.row.id, 'grow.txt', 'restore');
  assert.ok(readFileSync(join(root, 'grow.txt')).equals(storedContent), 'the stored (last read) content comes back');
});

test('row partial: symlink stored as link text and restored as a link', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-link');
  symlinkSync('../somewhere/else', join(root, 'ln'));
  const s = await snap(engine, root);
  assert.equal(s.entry('ln')?.linkText, '../somewhere/else');
  writeFileSync(join(root, 'ln.tmp'), 'x'); renameSync(join(root, 'ln.tmp'), join(root, 'ln'));   // replace link by a file
  await restoreFiles(engine, s.r.row.id, ['ln']);
  assert.equal(readlinkSync(join(root, 'ln')), '../somewhere/else');
});

test('row partial: mode other than 644/755 reported; exec bit only kept', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-mode');
  writeFileSync(join(root, 'secretish.txt'), 'x\n'); chmodSync(join(root, 'secretish.txt'), 0o640);
  writeFileSync(join(root, 'tool'), 'x\n'); chmodSync(join(root, 'tool'), 0o750);
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('secretish.txt')?.reasons, ['mode-not-exec']); assert.equal(s.entry('secretish.txt')?.mode, '640');
  assert.match(s.tree.get('secretish.txt')!, /^100644 /);
  assert.match(s.tree.get('tool')!, /^100755 /);
  writeFileSync(join(root, 'secretish.txt'), 'changed\n');
  await restoreRow(engine, s.r.row.id, 'secretish.txt', 'restore');
  assert.equal(readFileSync(join(root, 'secretish.txt'), 'utf8'), 'x\n');
  assert.equal(lstatSync(join(root, 'secretish.txt')).mode & 0o777, 0o644, 'exec bit only: 640 comes back as 644 (reported)');
});

test('row partial: empty directory reported, not stored', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-empty');
  mkdirSync(join(root, 'e1', 'e2'), { recursive: true });
  writeFileSync(join(root, 'f'), 'f\n');
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('e1/')?.reasons, ['empty-dir']);
  assert.deepEqual([...s.tree.keys()], ['f']);
  await restoreRow(engine, s.r.row.id, 'e1/', 'report-only');
});

test('row partial: xattr, resource fork and ACL reported; content stored; com.apple.provenance ignored', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-xattr');
  for (const f of ['x.txt', 'rf.txt', 'acl.txt', 'plain.txt']) writeFileSync(join(root, f), `${f}\n`);
  setXattr(join(root, 'x.txt'), 'com.example.fake', 'v');
  setXattr(join(root, 'rf.txt'), 'com.apple.ResourceFork', 'fork');
  addAcl(join(root, 'acl.txt'));
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('x.txt')?.reasons, ['xattr']);
  assert.deepEqual(s.entry('rf.txt')?.reasons, ['resource-fork']);
  assert.deepEqual(s.entry('acl.txt')?.reasons, ['acl']);
  assert.equal(s.entry('plain.txt'), undefined);
  for (const f of ['x.txt', 'rf.txt', 'acl.txt']) assert.ok(s.tree.has(f));
  writeFileSync(join(root, 'x.txt'), 'changed\n');
  await restoreRow(engine, s.r.row.id, 'x.txt', 'restore');
  assert.equal(readFileSync(join(root, 'x.txt'), 'utf8'), 'x.txt\n', 'content restored; the attribute is reported, not restored');
});

test('row partial: case-only rename between captures is reported', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-case');
  writeFileSync(join(root, 'readme.txt'), 'r\n');
  await snap(engine, root);
  renameSync(join(root, 'readme.txt'), join(root, 'tmp-name')); renameSync(join(root, 'tmp-name'), join(root, 'README.txt'));
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('README.txt')?.reasons, ['case-only-rename']);
  await restoreRow(engine, s.r.row.id, 'README.txt', 'unchanged');
});

test('row partial: submodule stored as gitlink only', async () => {
  const { engine } = makeEngine();
  const sub = initRepo('row-sub-src');
  writeFileSync(join(sub, 's.txt'), 's\n'); git(sub, ['add', 's.txt']); git(sub, ['commit', '-q', '-m', 's']);
  const root = initRepo('row-sub');
  git(root, ['submodule', 'add', '-q', sub, 'mod']);
  git(root, ['commit', '-q', '-m', 'add sub']);
  const s = await snap(engine, root);
  const head = git(sub, ['rev-parse', 'HEAD']).trim();
  assert.equal(s.tree.get('mod'), `160000 ${head}`);
  assert.deepEqual(s.entry('mod')?.reasons, ['submodule']);
  assert.equal([...s.tree.keys()].some((p) => p.startsWith('mod/')), false);
  await restoreRow(engine, s.r.row.id, 'mod', 'report-only');
});

test('row partial: Git LFS pointer stored as the pointer', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-lfs');
  writeFileSync(join(root, 'asset.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 123\n`);
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('asset.bin')?.reasons, ['lfs-pointer']);
  assert.ok(s.tree.has('asset.bin'));
  writeFileSync(join(root, 'asset.bin'), Buffer.alloc(64, 1));         // the real object replaced the pointer
  await restoreRow(engine, s.r.row.id, 'asset.bin', 'restore');
  assert.match(readFileSync(join(root, 'asset.bin'), 'utf8'), /^version https:\/\/git-lfs/, 'pointer only (reported)');
});

test('row partial: a change made and undone between captures is lost (documented)', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-between');
  writeFileSync(join(root, 'a'), 'v1\n');
  const s1 = await snap(engine, root);
  writeFileSync(join(root, 'a'), 'v2-never-captured\n');
  writeFileSync(join(root, 'a'), 'v1\n');
  const r2 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(r2.unchanged, true);
  assert.equal(r2.row.id, s1.r.row.id);
  assert.ok(s1.report.notes.some((n) => n.startsWith('between-captures')));
});

test('row partial: a change with no pre-edit clone is "as of this capture only"', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-noclone');
  writeFileSync(join(root, 'agent.ts'), 'a1\n'); writeFileSync(join(root, 'shell.ts'), 's1\n'); writeFileSync(join(root, 'same.ts'), 'x\n');
  await snap(engine, root, { clonedPaths: [] });
  writeFileSync(join(root, 'agent.ts'), 'a2\n'); writeFileSync(join(root, 'shell.ts'), 's2\n');
  const s = await snap(engine, root, { clonedPaths: [join(root, 'agent.ts')] });
  assert.deepEqual(s.entry('shell.ts')?.reasons, ['no-pre-edit-clone']);
  assert.equal(s.entry('agent.ts'), undefined);
  assert.equal(s.entry('same.ts'), undefined);
});
