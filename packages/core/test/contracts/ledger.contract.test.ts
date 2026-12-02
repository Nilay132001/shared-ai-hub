// packages/core/test/contracts/ledger.contract.test.ts — M8 Tasks 8.2/8.4: provenance rules P1–P7 and goldens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseLedgerItem, provenanceAllowed, provenanceLabel, source, toM1Provenance } from '../../src/contracts/ledger.ts';
import type { LedgerItemV1, SourceKind } from '../../src/contracts/ledger.ts';

const load = (f: string) => JSON.parse(readFileSync(new URL(`../../../../testdata/contracts/ledger/v1/${f}`, import.meta.url), 'utf8'));
const valid = load('valid.json') as { name: string; value: LedgerItemV1 }[];
const invalid = load('invalid.json') as { name: string; error: string; patch: Record<string, unknown> }[];

test('every valid golden parses unchanged; one golden per ledger kind; recorded hub-derived items carry a confirmation', () => {
  for (const g of valid) assert.deepEqual(parseLedgerItem(g.value), { ok: true, value: g.value }, g.name);
  assert.equal(new Set(valid.map((g) => g.value.kind)).size, 9);
  for (const g of valid) if ((g.value.kind === 'work-item' || g.value.kind === 'open-question') && g.value.provenance === 'recorded')
    assert.ok(g.value.sources.some((x) => x.kind === 'user-confirmation') && g.value.supersedes !== null, g.name);
});

test('every invalid golden fails with its named error', () => {
  const base = valid[0].value;
  for (const g of invalid) assert.deepEqual(parseLedgerItem({ ...base, ...g.patch }), { ok: false, error: g.error }, g.name);
});

test('P2/P3 over every single source kind', () => {
  const kinds: SourceKind[] = ['record', 'spool-event', 'commit', 'snapshot', 'attribution', 'declaration', 'user-confirmation'];
  const recordedOk = kinds.filter((k) => provenanceAllowed('recorded', [source(k)]));
  assert.deepEqual(recordedOk, ['record', 'spool-event', 'commit', 'user-confirmation']);
  assert.deepEqual(kinds.filter((k) => provenanceAllowed('declared', [source(k)])), ['declaration']);
  assert.ok(kinds.every((k) => provenanceAllowed('inferred', [source(k)])));
});

test('P4: provenanceLabel is the identity; inferred is never rendered as recorded', () => {
  for (const p of ['recorded', 'declared', 'inferred'] as const) assert.equal(provenanceLabel({ provenance: p }), p);
  const inferred = valid.filter((g) => g.value.provenance === 'inferred');
  assert.ok(inferred.length > 0);
  for (const g of inferred) assert.notEqual(provenanceLabel(g.value), 'recorded');
});

test('M1 projection: verified only for recorded items with verifiedAgainst', () => {
  for (const g of valid) {
    const p = toM1Provenance(g.value);
    if (p) assert.equal(p.verified, g.value.provenance === 'recorded' && g.value.verifiedAgainst !== null, g.name);
  }
});
