// packages/daemon/test/snapshots/restore.test.ts — master plan 6.6: preview with coverage classes, fresh-token rule,
// pre-restore snapshot, target checks, new-branch restore.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, initRepo } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { makeEngine, must, trig } from './helpers.ts';

async function setup() {
  const { engine, hub } = makeEngine();
  const root = initRepo('restore');
  writeFileSync(join(root, 'a.txt'), 'a1\n');
  writeFileSync(join(root, '.env.example'), 'K=v\n');
  git(root, ['add', '.']); git(root, ['commit', '-q', '-m', 'c1']);
  writeFileSync(join(root, 'b.txt'), 'b1\n');
  writeFileSync(join(root, '.env'), 'SECRET=x\n');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  return { engine, hub, root, snap };
}

test('restore files: preview lists actions and classes; restore needs the fresh token and takes a pinned pre-restore snapshot', async () => {
  const { engine, root, snap } = await setup();
  writeFileSync(join(root, 'a.txt'), 'a2\n');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt', 'b.txt', '.env', '.env.example'] } }));
  const by = Object.fromEntries(pv.files.map((f) => [f.path, f]));
  assert.equal(by['a.txt'].action, 'restore'); assert.equal(by['a.txt'].class, 'protected');
  assert.equal(by['b.txt'].action, 'unchanged');
  assert.equal(by['.env'].action, 'report-only'); assert.equal(by['.env'].class, 'excluded');
  assert.equal(by['.env.example'].action, 'report-only'); assert.equal(by['.env.example'].class, 'excluded-but-tracked');
  const bad = await engine.restore({ previewToken: '0'.repeat(64) });
  assert.equal(!bad.ok && bad.error, 'preview-stale');
  const res = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(res.restored, ['a.txt']);
  assert.deepEqual(res.reported.map((e) => e.path).sort(), ['.env', '.env.example']);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'a1\n');
  const pre = engine.catalog.get(res.preRestoreSnapshot!)!;
  assert.equal(pre.trigger, 'pre-restore');
  assert.deepEqual(pre.pins.map((p) => p.reason), ['pre-restore']);
  const again = await engine.restore({ previewToken: pv.token });
  assert.equal(!again.ok && again.error, 'preview-stale', 'a token is single-use');
});

test('restore files: a change after the preview makes the token stale', async () => {
  const { engine, root, snap } = await setup();
  writeFileSync(join(root, 'a.txt'), 'a2\n');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt'] } }));
  writeFileSync(join(root, 'a.txt'), 'a3\n');
  const r = await engine.restore({ previewToken: pv.token });
  assert.equal(!r.ok && r.error, 'preview-stale');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'a3\n', 'nothing written');
});

test('restore files: paths outside the worktree are refused; unknown paths are not-found', async () => {
  const { engine, snap } = await setup();
  for (const p of ['../x', '/etc/hosts', '.git/config', 'a/../../x']) {
    const r = await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: [p] } });
    assert.equal(!r.ok && r.error, 'target-outside-allowed', p);
  }
  const r = await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['nope.txt'] } });
  assert.equal(!r.ok && r.error, 'not-found');
});

test('restore new directory: must not exist, parent must exist, not inside the worktree or hub home', async () => {
  const { engine, hub, root, snap } = await setup();
  const exists = makeTempRoot('exists');
  const cases: [string, string][] = [[exists, 'target-exists'], [join(root, 'inside'), 'target-outside-allowed'],
    [join(hub, 'inside'), 'target-outside-allowed'], ['/nonexistent-parent-aihub/x', 'target-outside-allowed'], ['rel/path', 'target-outside-allowed']];
  for (const [path, code] of cases) {
    const r = await engine.preview({ snapshot: snap.id, target: { kind: 'new-worktree', path } });
    assert.equal(!r.ok && r.error, code, path);
  }
  const out = join(makeTempRoot('nd'), 'restored');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'new-worktree', path: out } }));
  const res = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(res.restored.sort(), ['a.txt', 'b.txt']);
  assert.equal(existsSync(join(out, '.env')), false);
  assert.equal(readFileSync(join(out, 'b.txt'), 'utf8'), 'b1\n');
});

test('restore new branch: parent = HEAD, snapshot content, head version kept for excluded-but-tracked', async () => {
  const { engine, root, snap } = await setup();
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(root, '.env.example'), 'K=changed-later\n');
  git(root, ['commit', '-q', '-am', 'c2']);
  const existing = await engine.preview({ snapshot: snap.id, target: { kind: 'new-branch', name: 'main' } });
  assert.equal(!existing.ok && existing.error, 'target-exists');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'new-branch', name: 'aihub/restore-1' } }));
  const res = must(await engine.restore({ previewToken: pv.token }));
  assert.equal(res.branch, 'aihub/restore-1');
  assert.equal(git(root, ['rev-parse', 'aihub/restore-1^']).trim(), head, 'parent is the snapshot head');
  assert.equal(git(root, ['show', 'aihub/restore-1:b.txt']), 'b1\n');
  assert.equal(git(root, ['show', 'aihub/restore-1:.env.example']), 'K=v\n', 'head (at snapshot time) version kept');
  assert.throws(() => git(root, ['show', 'aihub/restore-1:.env']), 'secret never committed');
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '', 'index and worktree untouched');
});

test('restore: a directory where a file should go is `blocked` in the preview, never written, and listed', async () => {
  const { engine, root, snap } = await setup();
  renameSync(join(root, 'b.txt'), join(root, 'b.moved'));
  mkdirSync(join(root, 'b.txt')); writeFileSync(join(root, 'b.txt', 'inner'), 'x\n');
  writeFileSync(join(root, 'a.txt'), 'a-changed\n');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt', 'b.txt'] } }));
  assert.deepEqual(pv.files.map((f) => [f.path, f.action]), [['a.txt', 'restore'], ['b.txt', 'blocked']]);
  const r = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(r.restored, ['a.txt']); assert.deepEqual(r.blocked, ['b.txt']);
  assert.equal(readFileSync(join(root, 'b.txt', 'inner'), 'utf8'), 'x\n');
});

test('M7 hooks: blobsOf lists one path across snapshots (oldest first); pendingRestore marks paths a restore is writing', async () => {
  const { engine, root, snap } = await setup();
  writeFileSync(join(root, 'a.txt'), 'a2\n');
  const s2 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const blobs = engine.blobsOf(snap.worktree, 'a.txt');
  assert.deepEqual(blobs.map((b) => b.snapshot), [snap.id, s2.id]);
  assert.equal(blobs[0].blob, git(root, ['hash-object', '--stdin'], 'a1\n').trim());
  assert.equal(blobs[1].blob, git(root, ['hash-object', '--stdin'], 'a2\n').trim());
  assert.deepEqual(engine.blobsOf(snap.worktree, '.env').map((b) => b.blob), [null, null], 'secret never stored');
  assert.equal(engine.pendingRestore(snap.worktree, 'a.txt'), null);
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt'] } }));
  must(await engine.restore({ previewToken: pv.token }));
  assert.equal(engine.pendingRestore(snap.worktree, 'a.txt'), snap.id, 'still marked right after the write');
  assert.equal(engine.pendingRestore(snap.worktree, 'b.txt'), null);
});

test('restore files: a symlinked parent is blocked and nothing is created outside the worktree (review I10)', async () => {
  const { engine, root } = await setup();
  mkdirSync(join(root, 'd', 'sub'), { recursive: true });
  writeFileSync(join(root, 'd', 'sub', 'f.txt'), 'inside\n');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const outside = makeTempRoot('outside');
  renameSync(join(root, 'd'), join(root, 'd-moved'));
  symlinkSync(outside, join(root, 'd'));                       // d is now a link to a directory outside the worktree
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['d/sub/f.txt'] } }));
  assert.equal(pv.files[0].action, 'blocked');
  const r = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(r.restored, []); assert.deepEqual(r.blocked, ['d/sub/f.txt']);
  assert.deepEqual(readdirSync(outside), [], 'no sub/ created outside');
});

test('restore files: a failure part-way names the paths already written (review I10)', async () => {
  const { engine, root } = await setup();
  mkdirSync(join(root, 'ro'));
  writeFileSync(join(root, 'ro', 'z.txt'), 'z1\n');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  writeFileSync(join(root, 'a.txt'), 'a-changed\n');
  writeFileSync(join(root, 'ro', 'z.txt'), 'z-changed\n');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt', 'ro/z.txt'] } }));
  chmodSync(join(root, 'ro'), 0o555);                         // the second write cannot create its temp file
  const r = await engine.restore({ previewToken: pv.token });
  chmodSync(join(root, 'ro'), 0o755);
  assert.equal(!r.ok && r.error, 'io-error');
  assert.match(!r.ok ? r.detail : '', /failed at ro\/z\.txt.*already written: \["a\.txt"\]/);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'a1\n');
});

test('restore files: current content the pre-restore snapshot did not store (too large, now secret) is blocked and kept (review I1)', async () => {
  const patterns: string[] = [];
  const { engine } = makeEngine({ maxStoredBytes: 64, secretPatterns: () => patterns });
  const root = initRepo('restore-i1');
  writeFileSync(join(root, 'big.txt'), 'small\n');
  writeFileSync(join(root, 'tok.txt'), 't1\n');
  writeFileSync(join(root, 'a.txt'), 'a1\n');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const big = 'x'.repeat(200);
  writeFileSync(join(root, 'big.txt'), big);
  writeFileSync(join(root, 'tok.txt'), 't2\n');
  writeFileSync(join(root, 'a.txt'), 'a2\n');
  patterns.push('tok.txt');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt', 'big.txt', 'tok.txt'] } }));
  const by = Object.fromEntries(pv.files.map((f) => [f.path, f]));
  assert.equal(by['big.txt'].class, 'protected');
  assert.equal(by['big.txt'].current?.class, 'partial'); assert.ok(by['big.txt'].current?.reasons.includes('too-large'));
  assert.equal(by['tok.txt'].current?.class, 'excluded'); assert.ok(by['tok.txt'].current?.reasons.includes('secret-pattern'));
  assert.equal(by['a.txt'].current, undefined, 'no current class when it matches');
  const res = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(res.restored, ['a.txt']);
  assert.deepEqual(res.blocked.sort(), ['big.txt', 'tok.txt']);
  assert.equal(readFileSync(join(root, 'big.txt'), 'utf8'), big);
  assert.equal(readFileSync(join(root, 'tok.txt'), 'utf8'), 't2\n');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'a1\n');
});
