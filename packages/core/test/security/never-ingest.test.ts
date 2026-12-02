// packages/core/test/security/never-ingest.test.ts — Task 5.6: never-ingest / never-import list and Codex Import vetting.
// P1-shaped ids are fake (seeded PRNG UUIDs, fixtures-lib §1); the five real ids never appear in the repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPrng } from '../../../fixtures/src/prng.ts';
import { loadNeverIngest, parseNeverIngest, vetImportCandidates } from '../../src/security/never-ingest.ts';
import type { ImportCandidate } from '../../src/security/never-ingest.ts';
import { sha256 } from '../../src/security/common.ts';
import { LAB, SECRET, tmp, view } from './helpers.ts';

const prng = createPrng(5306);
const P1 = Array.from({ length: 5 }, () => prng.uuid());           // P1-shaped, fake
const IMPORT_SOURCES = Array.from({ length: 5 }, () => prng.uuid());
const listText = JSON.stringify({ v: 1, entries: [
  ...P1.map((id) => ({ app: 'codex', sessionId: id, reason: 'p1-imported-thread', neverImport: true, addedAt: 0 })),
  ...IMPORT_SOURCES.map((id) => ({ app: 'claude', sessionId: id, reason: 'p1-imported-thread', neverImport: true, addedAt: 0 })),
] });

test('listed ids match exactly, ASCII case-insensitively, per app; import sources match across apps', () => {
  const r = parseNeverIngest(listText);
  assert.ok(r.ok);
  const l = r.value;
  assert.equal(l.size, 10);
  assert.equal(l.sha256, sha256(listText));
  assert.ok(l.has('codex', P1[0]) && l.has('codex', P1[0].toUpperCase()));
  assert.ok(!l.has('claude', P1[0]), 'per app');
  assert.ok(!l.has('codex', P1[0].slice(0, -1)), 'exact, not prefix');
  assert.ok(l.hasImportSource(IMPORT_SOURCES[2].toUpperCase()));
  assert.ok(!l.hasImportSource(prng.uuid()));
});

test('strict file: every malformed variant is invalid; a missing file is missing', () => {
  const entry = { app: 'codex', sessionId: P1[0], reason: 'p1-imported-thread', neverImport: true, addedAt: 0 };
  const bad = [
    { v: 2, entries: [] }, { v: 1 }, { v: 1, entries: [], extra: 1 }, { v: 1, entries: [{ ...entry, app: 'vscode' }] },
    { v: 1, entries: [{ ...entry, sessionId: 'has space' }] }, { v: 1, entries: [{ ...entry, sessionId: '' }] },
    { v: 1, entries: [{ ...entry, reason: 'because' }] }, { v: 1, entries: [{ ...entry, note: 'x' }] },
    { v: 1, entries: [{ ...entry, addedAt: -1 }] },
  ];
  for (const b of bad) assert.equal(parseNeverIngest(JSON.stringify(b)).ok, false, JSON.stringify(b).slice(0, 80));
  assert.equal(parseNeverIngest('{').ok, false);
  const dir = tmp('never');
  const m = loadNeverIngest(join(dir, 'never-ingest.json'));
  assert.equal(m.ok ? 'ok' : m.error, 'missing');
  writeFileSync(join(dir, 'never-ingest.json'), listText);
  assert.ok(loadNeverIngest(join(dir, 'never-ingest.json')).ok);
});

test('vetted import offers only unlisted, untainted sessions of internal/open projects', () => {
  const l = (() => { const r = parseNeverIngest(listText); assert.ok(r.ok); return r.value; })();
  const fresh = () => prng.uuid();
  const cands: ImportCandidate[] = [
    { app: 'claude', sessionId: fresh(), importSourceId: null, projectRoot: LAB, tainted: false },
    { app: 'codex', sessionId: P1[1], importSourceId: null, projectRoot: LAB, tainted: false },
    { app: 'claude', sessionId: IMPORT_SOURCES[0], importSourceId: null, projectRoot: LAB, tainted: false },
    { app: 'codex', sessionId: fresh(), importSourceId: IMPORT_SOURCES[3], projectRoot: LAB, tainted: false },
    { app: 'claude', sessionId: fresh(), importSourceId: null, projectRoot: LAB, tainted: true },
    { app: 'claude', sessionId: fresh(), importSourceId: null, projectRoot: SECRET, tainted: false },
    { app: 'claude', sessionId: fresh(), importSourceId: null, projectRoot: null, tainted: false },
  ];
  const v = vetImportCandidates(cands, view(), l);
  assert.deepEqual(v.map((x) => (x.offer ? 'offer' : x.why)),
    ['offer', 'never-ingest', 'never-ingest', 'never-import-source', 'tainted', 'restricted-project', 'restricted-project']);
});
