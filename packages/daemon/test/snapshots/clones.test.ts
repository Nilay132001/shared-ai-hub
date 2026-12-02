// packages/daemon/test/snapshots/clones.test.ts — Nilay Q8: restore from an M2 pre-edit clone (human-only, same
// preview/approval path as snapshot restores) and retention of `clones/` (gap I8). Synthetic hub home, lab repo and
// hand-written clone manifests only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { ulidTimePrefix } from '../../../core/src/ids.ts';
import { humanRestoreClone } from '../../src/snapshots/human.ts';
import type { HumanApproval } from '../../src/snapshots/human.ts';
import { makeEngine, must, trig } from './helpers.ts';

const DAY = 86_400_000;
/** A ULID at exactly `t` (core's ulid() is monotonic and would clamp a past time). */
let seq = 0;
const ulid = (t: number) => ulidTimePrefix(t) + (seq++).toString(32).toUpperCase().replace(/[ILOU]/g, 'Z').padStart(16, '0');
const yes: HumanApproval = () => ({ ok: true, value: { method: 'tty-phrase' } });
const fakeSecret = () => `secret:${createHash('sha256').update(randomBytes(16)).digest('hex')}`;

function writeClone(hub: string, session: string, id: string, files: unknown[], blobs: Record<string, string>): string {
  const dir = join(hub, 'clones', session, id);
  mkdirSync(dir, { recursive: true });
  for (const [n, c] of Object.entries(blobs)) writeFileSync(join(dir, n), c);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ v: 1, files }));
  return `clones/${session}/${id}`;
}

async function setup(label: string, cloneAt = Date.now() - 60_000) {
  const { engine, hub } = makeEngine();
  const root = realpathSync.native(initRepo(label));
  writeFileSync(join(root, 'a.txt'), 'agent edit\n');
  chmodSync(join(root, 'a.txt'), 0o755);
  writeFileSync(join(root, 'new.ts'), 'created by agent\n');
  mkdirSync(join(root, 'real'));
  const outside = makeTempRoot('outside');
  symlinkSync(outside, join(root, 'linked'));
  const id = ulid(cloneAt);
  const ref = writeClone(hub, 'sess-1', id, [
    { path: join(root, 'a.txt'), clone: '0', size: 9, secret: false },
    { path: fakeSecret(), size: 12, secret: true },
    { path: join(root, 'new.ts'), secret: false, absent: true },
    { path: join(root, 'skipped.bin'), secret: false, skipped: 'EACCES' },
    { path: join(outside, 'x.txt'), clone: '1', size: 2, secret: false },
    { path: join(root, 'linked', 'y.txt'), clone: '2', size: 2, secret: false },
  ], { '0': 'original\n', '1': 'x\n', '2': 'y\n' });
  return { engine, hub, root, ref, outside, id };
}

test('clone preview: one row per manifest entry with its action; secrets never restorable', async () => {
  const { engine, root, ref } = await setup('clone-pv');
  const pv = must(await engine.previewClone({ cloneRef: ref, worktreePath: root }));
  const acts = pv.files.map((f) => f.action).sort();
  assert.deepEqual(acts, ['blocked', 'blocked', 'not-restorable', 'not-restorable', 'report-only', 'restore']);
  const by = Object.fromEntries(pv.files.map((f) => [f.path, f]));
  assert.equal(by[join(root, 'a.txt')].action, 'restore');
  assert.equal(by[join(root, 'new.ts')].action, 'report-only');
  assert.match(by[join(root, 'new.ts')].reason!, /did not exist/);
  assert.equal(by[join(root, 'skipped.bin')].action, 'not-restorable');
  assert.equal(by[join(root, 'linked', 'y.txt')].action, 'blocked');
  assert.ok(pv.files.some((f) => f.path.startsWith('secret:') && f.action === 'not-restorable'));
  assert.ok(pv.expiresAt > Date.now());
});

test('clone restore via humanRestoreClone: approval refused writes nothing; approved restores bytes, keeps exec bit, pins a pre-restore snapshot, never deletes absent files', async () => {
  const { engine, root, ref, outside } = await setup('clone-apply');
  const shown: string[] = [];
  const refused = await humanRestoreClone(engine, { cloneRef: ref, worktreePath: root },
    { approve: (a, s) => { shown.push(a, s); return { ok: false as const, error: 'agent-context', detail: 'agent ancestor' }; }, show: () => undefined });
  assert.equal(!refused.ok && refused.error, 'not-approved');
  assert.equal(shown[0], 'restore'); assert.match(shown[1], /1 restore/);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'agent edit\n');
  assert.equal(engine.list().length, 0, 'no pre-restore snapshot without approval');
  assert.equal(engine.clonePreviews.size, 0);
  const res = must(await humanRestoreClone(engine, { cloneRef: ref, worktreePath: root }, { approve: yes, show: () => undefined }));
  assert.deepEqual(res.restored, [join(root, 'a.txt')]);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'original\n');
  assert.equal(statSync(join(root, 'a.txt')).mode & 0o111, 0o111, 'exec bit kept');
  assert.equal(readFileSync(join(root, 'new.ts'), 'utf8'), 'created by agent\n', 'absent entry not deleted');
  assert.equal(existsSync(join(outside, 'x.txt')), false);
  assert.equal(res.blocked.length, 2);
  const pre = engine.catalog.get(res.preRestoreSnapshot!)!;
  assert.equal(pre.trigger, 'pre-restore');
  assert.deepEqual(pre.pins.map((p) => p.reason), ['pre-restore']);
});

test('clone restore: stale token after the clone file or target changes; tokens single-use', async () => {
  const { engine, hub, root, ref } = await setup('clone-stale');
  const pv = must(await engine.previewClone({ cloneRef: ref, worktreePath: root }));
  writeFileSync(join(hub, ref, '0'), 'tampered\n');
  const r = await engine.restoreClone({ previewToken: pv.token });
  assert.equal(!r.ok && r.error, 'preview-stale');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'agent edit\n');
  const pv2 = must(await engine.previewClone({ cloneRef: ref, worktreePath: root }));
  writeFileSync(join(root, 'a.txt'), 'later edit\n');
  const r2 = await engine.restoreClone({ previewToken: pv2.token });
  assert.equal(!r2.ok && r2.error, 'preview-stale');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'later edit\n');
  const bad = await engine.restoreClone({ previewToken: pv2.token });
  assert.equal(!bad.ok && bad.error, 'preview-stale');
});

test('clone preview: traversal, absolute and symlinked cloneRefs refused; invalid manifests refused', async () => {
  const { engine, hub, root, id } = await setup('clone-ref');
  for (const r of ['../x', '/etc', 'clones/../db', 'clones/sess-1/../sess-1/' + id, 'snapshots/x/y', 'clones/sess-1']) {
    const res = await engine.previewClone({ cloneRef: r, worktreePath: root });
    assert.equal(!res.ok && res.error, 'clone-ref-invalid', r);
  }
  const elsewhere = makeTempRoot('elsewhere');
  writeFileSync(join(elsewhere, 'manifest.json'), JSON.stringify({ v: 1, files: [] }));
  const id2 = ulid(Date.now() - 1000);
  symlinkSync(elsewhere, join(hub, 'clones', 'sess-1', id2));
  const s1 = await engine.previewClone({ cloneRef: `clones/sess-1/${id2}`, worktreePath: root });
  assert.equal(!s1.ok && s1.error, 'clone-ref-invalid');
  symlinkSync(join(hub, 'clones', 'sess-1'), join(hub, 'clones', 'sess-link'));
  const s2 = await engine.previewClone({ cloneRef: `clones/sess-link/${id}`, worktreePath: root });
  assert.equal(!s2.ok && s2.error, 'clone-ref-invalid');
  for (const bad of [{ v: 1, files: [], extra: 1 }, { v: 2, files: [] }, { v: 1, files: [{ path: 'rel', secret: false }] },
    { v: 1, files: [{ path: join(root, 'a'), secret: 'no' }] }, { v: 1, files: [{ path: join(root, 'a'), secret: false, bogus: 1 }] },
    { v: 1, files: [{ path: 'secret:abc', secret: true }] }, { v: 1, files: [{ path: join(root, 'a'), clone: '../x', secret: false }] }]) {
    const idb = ulid(Date.now() - 500);
    mkdirSync(join(hub, 'clones', 'sess-bad', idb), { recursive: true });
    writeFileSync(join(hub, 'clones', 'sess-bad', idb, 'manifest.json'), JSON.stringify(bad));
    const res = await engine.previewClone({ cloneRef: `clones/sess-bad/${idb}`, worktreePath: root });
    assert.equal(!res.ok && res.error, 'manifest-invalid', JSON.stringify(bad));
  }
});

test('clone preview: secret entry is never read (its would-be clone file is unreadable) and paths filter rows', async () => {
  const { engine, hub, root } = await setup('clone-secret');
  const id = ulid(Date.now() - 2000);
  const ref = writeClone(hub, 'sess-s', id, [{ path: fakeSecret(), clone: '9', size: 3, secret: true },
    { path: join(root, 'a.txt'), clone: '0', size: 3, secret: false }], { '9': 'zz\n', '0': 'aa\n' });
  chmodSync(join(hub, ref, '9'), 0o000);
  const pv = must(await engine.previewClone({ cloneRef: ref, worktreePath: root }));
  assert.deepEqual(pv.files.map((f) => f.action).sort(), ['not-restorable', 'restore']);
  const only = must(await engine.previewClone({ cloneRef: ref, worktreePath: root, paths: ['a.txt'] }));
  assert.deepEqual(only.files.map((f) => f.path), [join(root, 'a.txt')]);
  chmodSync(join(hub, ref, '9'), 0o600);
});

test('pruneClones: keeps without a verified later snapshot and before +7 d; removes after; never symlinked dirs or outside clones/', async () => {
  const { engine, hub, root, ref, id } = await setup('clone-prune');
  const outside = makeTempRoot('prune-out');
  writeFileSync(join(outside, 'manifest.json'), JSON.stringify({ v: 1, files: [{ path: join(root, 'a.txt'), clone: '0', secret: false }] }));
  writeFileSync(join(outside, '0'), 'keep me\n');
  const idL = ulid(Date.now() - 50_000);
  symlinkSync(outside, join(hub, 'clones', 'sess-1', idL));
  mkdirSync(join(hub, 'clones', 'real-sess'));
  symlinkSync(join(hub, 'clones', 'real-sess'), join(hub, 'clones', 'sess-l'));
  const unknownRef = writeClone(hub, 'sess-u', ulid(Date.now() - 40_000), [{ path: '/nonexistent/wt/a', clone: '0', secret: false }], { '0': 'u' });
  const r0 = await engine.pruneClones({ now: Date.now() + 30 * DAY });
  assert.deepEqual(r0.removed, []);
  assert.ok(r0.kept.some((k) => k.ref === ref));
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const r1 = await engine.pruneClones({ now: snap.capturedAt + 6 * DAY });
  assert.deepEqual(r1.removed, []);
  assert.ok(existsSync(join(hub, ref)));
  const r2 = await engine.pruneClones({ now: snap.capturedAt + 8 * DAY });
  // the setup clone also lists outside / symlinked paths, which belong to no worktree: kept
  assert.ok(r2.kept.some((k) => k.ref === ref));
  const id3 = ulid(snap.capturedAt - 1000);
  const ref3 = writeClone(hub, 'sess-3', id3, [{ path: join(root, 'a.txt'), clone: '0', secret: false }, { path: fakeSecret(), secret: true }], { '0': 'o' });
  const r3 = await engine.pruneClones({ now: snap.capturedAt + 8 * DAY });
  assert.deepEqual(r3.removed, [ref3], JSON.stringify(r3.kept));
  assert.equal(existsSync(join(hub, ref3)), false);
  assert.ok(r3.kept.some((k) => k.ref === unknownRef));
  assert.equal(readFileSync(join(outside, '0'), 'utf8'), 'keep me\n');
  assert.ok(existsSync(join(hub, 'clones', 'sess-1', idL)));
  assert.ok(existsSync(join(hub, 'clones', 'real-sess')));
  assert.ok(id < id3);
  const id4 = ulid(snap.capturedAt + 1000);                     // no snapshot after it: kept
  const ref4 = writeClone(hub, 'sess-4', id4, [{ path: join(root, 'a.txt'), clone: '0', secret: false }], { '0': 'o' });
  assert.ok((await engine.pruneClones({ now: snap.capturedAt + 30 * DAY })).kept.some((k) => k.ref === ref4));
});

test('thin runs pruneClones', async () => {
  const { engine, hub, root } = await setup('clone-thin');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const ref = writeClone(hub, 'sess-t', ulid(snap.capturedAt - 1000), [{ path: join(root, 'a.txt'), clone: '0', secret: false }], { '0': 'o' });
  await engine.thin(snap.capturedAt + 8 * DAY);
  assert.equal(existsSync(join(hub, ref)), false);
});

test('clone restore: current content the pre-restore snapshot did not store (too large, now secret) is blocked and kept (review I1)', async () => {
  const { engine, hub } = makeEngine({ maxStoredBytes: 64, secretPatterns: () => ['tok.txt'] });
  const root = realpathSync.native(initRepo('clone-i1'));
  const big = 'x'.repeat(200);
  writeFileSync(join(root, 'big.txt'), big);
  writeFileSync(join(root, 'tok.txt'), 'agent tok\n');
  writeFileSync(join(root, 'a.txt'), 'agent edit\n');
  const ref = writeClone(hub, 'sess-1', ulid(Date.now() - 60_000), [
    { path: join(root, 'big.txt'), clone: '0', size: 6, secret: false },
    { path: join(root, 'tok.txt'), clone: '1', size: 4, secret: false },
    { path: join(root, 'a.txt'), clone: '2', size: 9, secret: false },
  ], { '0': 'small\n', '1': 'tok\n', '2': 'original\n' });
  const pv = must(await engine.previewClone({ cloneRef: ref, worktreePath: root }));
  const by = Object.fromEntries(pv.files.map((f) => [f.path, f]));
  assert.match(by[join(root, 'big.txt')].reason ?? '', /too-large/);
  assert.match(by[join(root, 'tok.txt')].reason ?? '', /secret-pattern/);
  assert.equal(by[join(root, 'a.txt')].reason, null);
  const res = must(await humanRestoreClone(engine, { cloneRef: ref, worktreePath: root }, { approve: yes, show: () => undefined }));
  assert.deepEqual(res.restored, [join(root, 'a.txt')]);
  assert.deepEqual(res.blocked.sort(), [join(root, 'big.txt'), join(root, 'tok.txt')]);
  assert.equal(readFileSync(join(root, 'big.txt'), 'utf8'), big);
  assert.equal(readFileSync(join(root, 'tok.txt'), 'utf8'), 'agent tok\n');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'original\n');
});
