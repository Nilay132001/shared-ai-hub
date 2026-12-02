// packages/core/test/contracts/attribution.contract.test.ts — M7 Task 7.0: AttributionV1 goldens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAttribution, sourceKey, SOURCE_KINDS } from '../../src/contracts/attribution.ts';

const load = (f: string) => JSON.parse(readFileSync(new URL(`../../../../testdata/contracts/attribution/v1/${f}`, import.meta.url), 'utf8'));
const valid = load('valid.json') as { name: string; value: Record<string, unknown> }[];
const invalid = load('invalid.json') as { name: string; error: string; patch: Record<string, unknown> }[];

test('every valid golden parses unchanged', () => {
  for (const g of valid) assert.deepEqual(parseAttribution(g.value), { ok: true, value: g.value }, g.name);
});

test('one golden per source kind except the BLOCKED cursor-tab', () => {
  const kinds = new Set(valid.map((g) => (g.value.source as { kind: string }).kind));
  for (const k of SOURCE_KINDS) if (k !== 'cursor-tab') assert.ok(kinds.has(k), k);
});

test('every invalid golden fails with its named error', () => {
  const base = valid[0].value;
  for (const g of invalid) assert.deepEqual(parseAttribution({ ...base, ...g.patch }), { ok: false, error: g.error }, g.name);
});

test('sourceKey: agents by app+session, all unknowns are one source', () => {
  const e = 'a'.repeat(64);
  assert.equal(sourceKey({ kind: 'agent-edit-tool', app: 'claude', sessionId: 's', spoolEventId: e as never, tool: 'Edit' }),
    sourceKey({ kind: 'agent-shell-window', app: 'claude', sessionId: 's', spoolEventId: e as never, tool: 'Bash' }));
  assert.equal(sourceKey({ kind: 'unknown' }), 'unknown');
});
