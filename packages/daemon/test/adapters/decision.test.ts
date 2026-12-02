// Task 4.1 — the adapter building blocks: offset codec, kind projection, the per-session access decision (and its
// agreement with M3's isLabCwd), store kind, the JSONL line reader, shapes and markdown plan steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeSyntheticMarker } from '../../../fixtures/src/marker.ts';
import { makeTempRoot, writeInside } from '../../../fixtures/src/tree.ts';
import { agreesWithM3, decideSessionAccess, decodeExistingDirs, encodeProjectDir, isLabCandidateDir, isLabProjectDir, storeKindOf } from '../../src/adapters/access.ts';
import { AdapterError } from '../../src/adapters/record.ts';
import { lstatStoreFile, openStoreFile, readStoreText } from '../../src/adapters/store-fs.ts';
import { readLines } from '../../src/adapters/jsonl.ts';
import { decodeOffset, encodeOffset, HUB_RECORD_KINDS, planStepsFromMarkdown, TO_M3_KIND, toAdapterRecord } from '../../src/adapters/record.ts';
import type { NormalisedRecord } from '../../src/adapters/record.ts';
import { shapeOf } from '../../src/adapters/shape.ts';

test('offset codec: > 0, strictly increasing, inverse of decode', () => {
  assert.equal(encodeOffset(0, 0), 1);
  assert.ok(encodeOffset(10, 0) > encodeOffset(9, 255));
  assert.deepEqual(decodeOffset(encodeOffset(1234, 7)), { lineStart: 1234, itemsDone: 8 });
  assert.deepEqual(decodeOffset(0), { lineStart: 0, itemsDone: 0 });
  assert.throws(() => encodeOffset(0, 256));
  assert.throws(() => decodeOffset(-1));
});

test('every HubRecordKind projects to an M3 RecordKind; toAdapterRecord keeps a recorded time, else uses the fallback', () => {
  const m3 = new Set(['user', 'assistant', 'tool_use', 'tool_result', 'plan', 'meta', 'unknown']);
  for (const k of HUB_RECORD_KINDS) assert.ok(m3.has(TO_M3_KIND[k]), k);
  const r = { resumeOffset: 5, at: null, kind: 'file_edit', text: null, source: { file: 'f', offset: 0, line: 1, sourceKey: 'k' } } as unknown as NormalisedRecord;
  assert.deepEqual(toAdapterRecord(r, 77), { recordId: 'k', offset: 5, at: 77, kind: 'tool_use', text: null });
  assert.equal(toAdapterRecord({ ...r, at: 9 }, 77).at, 9);
});

function world() {
  const home = makeTempRoot('fakehome');
  const lab = join(home, 'Developer', 'aihub-lab');
  const labRepo = join(lab, 'lab-repo');
  const outside = join(home, 'Developer', 'other-repo');
  mkdirSync(labRepo, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(home, 'Developer', 'aihub-lab-sibling'), { recursive: true });
  symlinkSync(labRepo, join(home, 'Developer', 'link-into-lab'));
  return { home, lab, labRepo, outside, link: join(home, 'Developer', 'link-into-lab') };
}

test('decideSessionAccess: every reason, and the verdict always agrees with M3 isLabCwd', () => {
  const w = world();
  const base = { storeKind: 'real' as 'real' | 'synthetic', gateOpen: false, labRoot: w.lab, neverIngested: false };
  const d = (cwd: string | null, o: Partial<typeof base> = {}) => decideSessionAccess({ ...base, ...o, recordedCwd: cwd });
  assert.deepEqual(d(w.labRepo), { allow: true, reason: 'lab-session' });
  assert.deepEqual(d(join(w.labRepo, 'not-yet-created')), { allow: true, reason: 'lab-session' });
  assert.deepEqual(d(w.outside), { allow: false, reason: 'cwd-outside-lab' });
  assert.deepEqual(d(w.link), { allow: false, reason: 'cwd-symlink-from-outside' });
  assert.deepEqual(d(null), { allow: false, reason: 'cwd-missing' });
  assert.deepEqual(d(''), { allow: false, reason: 'cwd-missing' });
  assert.deepEqual(d('relative/path'), { allow: false, reason: 'cwd-outside-lab' });
  assert.deepEqual(d(join(w.home, 'Developer', 'aihub-lab-sibling')), { allow: false, reason: 'cwd-outside-lab' });
  assert.deepEqual(d(w.outside, { gateOpen: true }), { allow: true, reason: 'gate-open' });
  assert.deepEqual(d(w.outside, { storeKind: 'synthetic' }), { allow: true, reason: 'synthetic-store' });
  assert.deepEqual(d(w.labRepo, { neverIngested: true, gateOpen: true }), { allow: false, reason: 'never-ingest' });
  const loop = join(w.lab, 'loop');
  symlinkSync(loop, loop);
  assert.deepEqual(d(join(loop, 'x')), { allow: false, reason: 'cwd-unresolvable' });
  for (const c of [w.labRepo, w.outside, w.link, null, '', 'rel', join(loop, 'x'), join(w.home, 'Developer', 'aihub-lab-sibling')]) assert.ok(agreesWithM3(c, w.lab), String(c));
});

test('store kind: marker required, and a marker inside a real-store path is ignored (never opened)', () => {
  const w = world();
  const synth = makeTempRoot('kind');
  assert.equal(storeKindOf(synth, w.home), 'real', 'no marker → real');
  writeSyntheticMarker(synth, { generator: 't', seed: 1 });
  assert.equal(storeKindOf(synth, w.home), 'synthetic');
  const bad = makeTempRoot('kind-bad');
  writeInside(bad, 'AIHUB_SYNTHETIC_STORE', '{"v":1,"generator":"t","seed":1,"x":1}');
  assert.equal(storeKindOf(bad, w.home), 'real', 'invalid marker → real');
  const fakeClaude = join(w.home, '.claude');
  mkdirSync(fakeClaude, { recursive: true });
  writeSyntheticMarker(fakeClaude, { generator: 't', seed: 1 });
  assert.equal(storeKindOf(fakeClaude, w.home), 'real', 'overlap with a real store wins over the marker');
  assert.equal(storeKindOf(join(homedir(), '.claude'), undefined), 'real', 'the real ~/.claude is classified lexically');
  assert.equal(storeKindOf(join(homedir(), '.codex', 'sessions'), undefined), 'real');
  assert.equal(storeKindOf(join(homedir(), '.claude'), w.home), 'real', 'an injected home never hides the real homes (review Minor 2)');
});

test('names-only decode: unique existing dir inside the lab, or refused (review C1/I1)', async () => {
  const w = world();
  mkdirSync(join(w.lab, 'foo'), { recursive: true });
  const enc = (p: string) => encodeProjectDir(p, true);
  assert.deepEqual(await decodeExistingDirs(enc(w.labRepo), true), [w.labRepo]);
  assert.equal(await isLabProjectDir(enc(w.labRepo), w.lab, true), true);
  assert.equal(await isLabProjectDir(enc(join(w.lab, 'foo')), w.lab, true), true, 'no collider yet');
  mkdirSync(join(w.home, 'Developer', 'aihub-lab-foo'));
  assert.equal((await decodeExistingDirs(enc(join(w.lab, 'foo')), true))?.length, 2, 'collision seen');
  assert.equal(await isLabProjectDir(enc(join(w.lab, 'foo')), w.lab, true), false, 'ambiguous → refused');
  assert.equal(await isLabProjectDir(enc(join(w.lab, 'gone')), w.lab, true), false, 'no existing dir → refused');
  assert.equal(await isLabProjectDir(enc(w.outside), w.lab, true), false);
  assert.equal(await isLabProjectDir(encodeProjectDir(w.labRepo, false), w.lab, false), true, 'Cursor-style name (no leading dash)');
  assert.equal(await decodeExistingDirs(enc(w.labRepo), true, 1), null, 'walk bound reached → null (treated as ambiguous)');
});

test('store-fs: inside the root only, no symlinked component, regular files, errors mapped to AdapterError', async () => {
  const root = makeTempRoot('storefs');
  const f = writeInside(root, 'a/b.txt', 'hello');
  const outside = makeTempRoot('storefs-out');
  writeInside(outside, 'x.txt', 'outside');
  symlinkSync(join(outside, 'x.txt'), join(root, 'a', 'link.txt'));
  symlinkSync(outside, join(root, 'dirlink'));
  assert.equal(await readStoreText(root, f, 100), 'hello');
  assert.equal((await lstatStoreFile(root, f))?.size, 5);
  const err = (code: string, reason: string | null) => (e: unknown) => e instanceof AdapterError && e.code === code && e.reason === reason;
  await assert.rejects(readStoreText(root, join(root, 'a', 'link.txt'), 100), err('io-error', 'symlink'));
  await assert.rejects(readStoreText(root, join(root, 'dirlink', 'x.txt'), 100), err('io-error', 'symlink'));
  await assert.rejects(readStoreText(root, join(outside, 'x.txt'), 100), err('io-error', 'path-escape'));
  await assert.rejects(readStoreText(root, join(root, 'a'), 100), err('io-error', 'not-a-file'));
  await assert.rejects(readStoreText(root, join(root, 'nope.txt'), 100), err('store-missing', null));
  await assert.rejects(readStoreText(root, f, 2), err('io-error', 'too-large'));
  assert.equal(await lstatStoreFile(root, join(root, 'a', 'link.txt')), null);
  const locked = writeInside(root, 'locked.txt', 'x');
  chmodSync(locked, 0o000);
  await assert.rejects(openStoreFile(root, locked), err('io-error', 'permission'));
});

test('project-dir pre-filter: lab root and its children only (names only)', () => {
  const lab = '/Users/fake/Developer/aihub-lab';
  assert.equal(encodeProjectDir('/Users/fake/dev/a.b', true), '-Users-fake-dev-a-b');
  assert.equal(encodeProjectDir('/Users/fake/dev/a.b', false), 'Users-fake-dev-a-b');
  assert.ok(isLabCandidateDir('-Users-fake-Developer-aihub-lab-repo', lab, true));
  assert.ok(isLabCandidateDir('-Users-fake-Developer-aihub-lab', lab, true));
  assert.ok(!isLabCandidateDir('-Users-fake-Developer-aihub-labx', lab, true));
  assert.ok(!isLabCandidateDir('-Users-fake-dev-repo', lab, true));
  assert.ok(isLabCandidateDir('Users-fake-Developer-aihub-lab-r', lab, false));
});

test('readLines: byte offsets, a last line without newline is held back, an over-long line is reported as null', async () => {
  const root = makeTempRoot('lines');
  const f = writeInside(root, 'a.jsonl', '{"a":1}\n\n{"b":"é"}\n{"c":');
  const got = [];
  for await (const l of readLines(f, 0)) got.push(l);
  assert.deepEqual(got.map((l) => [l.start, l.end, l.text]), [[0, 8, '{"a":1}'], [8, 9, ''], [9, 20, '{"b":"é"}']]);
  appendFileSync(f, '3}\n');
  const tail = [];
  for await (const l of readLines(f, 20)) tail.push(l.text);
  assert.deepEqual(tail, ['{"c":3}']);
  const g = writeInside(root, 'b.jsonl', `${'x'.repeat(100)}\nok\n`);
  const capped = [];
  for await (const l of readLines(g, 0, 50)) capped.push(l.text);
  assert.deepEqual(capped, [null, 'ok']);
});

test('shapeOf and plan steps', () => {
  assert.deepEqual(shapeOf({ a: [{ b: 1 }], c: null }), ['a:array', 'a[].b:number', 'a[]:object', 'c:null']);
  assert.deepEqual(planStepsFromMarkdown('# T\n- [ ] a\n- [x] b\n- [~] c\n* d\n1. e\ntext'), [
    { text: 'a', status: 'pending' }, { text: 'b', status: 'completed' }, { text: 'c', status: 'in_progress' },
    { text: 'd', status: null }, { text: 'e', status: null }]);
});
