// scripts/gen-contract-goldens-m8.ts — writes testdata/contracts/ledger/v1/{valid,invalid}.json (M8 Task 8.0).
// Fake data only (ticket LAB-123, /Users/fake paths). Re-run only when the contract version changes.
import { mkdirSync, writeFileSync } from 'node:fs';
import { source } from '../packages/core/src/contracts/ledger.ts';

const T = '01JC0000000000000000000T01', E = 'e'.repeat(64), H = 'abc1234';
const id = (n: number) => `01JC00000000000000000000${String(n).padStart(2, '0')}`;
const rec = (n: number, app: 'claude' | 'codex' | 'cursor' = 'claude') => source('record', { app, sessionId: app === 'claude' ? 's-1' : 'c-1', recordId: `r${n}`, at: 1_700_000_000_000 + n });
const item = (n: number, kind: string, provenance: string, sources: object[], body: object, extra: object = {}) =>
  ({ v: 1, id: id(n), task: T, kind, provenance, sources, createdAt: 1_700_000_000_000 + n, supersedes: null, verifiedAgainst: null,
     taint: { tainted: false, fromRecords: [] }, body: { kind, ...body }, ...extra });
const ev = { anyRecord: true, toolResult: 'success', filesMatchIntended: 'yes', filesEvidence: 'exact', commandExitCode: 'n/a', testExitCode: null,
  commitContainsChange: false, risky: false, riskyEffectKnown: false, declaredComplete: false };
const valid = [
  ['user-request', item(1, 'user-request', 'recorded', [rec(1)], { text: 'Fix the login test in LAB-123.' }, { verifiedAgainst: { commit: H, at: 1_700_000_000_100 } })],
  ['user-request-tainted', item(2, 'user-request', 'recorded', [rec(2)], { text: null }, { taint: { tainted: true, fromRecords: ['r2'] } })],
  ['plan', item(3, 'plan', 'recorded', [rec(3)], { format: 'codex-update_plan', path: null, steps: 2 })],
  ['plan-step-declared', item(4, 'plan-step', 'declared', [rec(3), source('declaration', { app: 'claude', sessionId: 's-1', at: 1_700_000_000_003 })], { text: 'Add retry', planId: id(3), index: 0, status: 'completed' })],
  ['decision-declared', item(5, 'decision', 'declared', [source('declaration', { app: 'codex', sessionId: 'c-1', at: 1_700_000_000_005 })], { text: 'Use exponential backoff', by: { app: 'codex', sessionId: 'c-1', transcriptPath: null } })],
  ['decision-confirmed', item(6, 'decision', 'recorded', [source('declaration', { app: 'codex', sessionId: 'c-1', at: 1_700_000_000_005 }), source('user-confirmation', { at: 1_700_000_000_006 })], { text: 'Use exponential backoff', by: 'user' }, { supersedes: id(5) })],
  ['commit', item(7, 'commit', 'recorded', [source('commit', { commit: H, at: 1_700_000_000_007 })], { sha: H, subject: 'LAB-123: retry login' })],
  ['test-run', item(8, 'test-run', 'recorded', [rec(8), rec(9)], { command: 'npm test', exitCode: 1, summaryLine: '1 failing' })],
  ['diff-inferred', item(9, 'diff', 'inferred', [source('attribution', { attribution: id(50) })], { paths: ['src/app.ts'], attributions: [id(50)] })],
  ['work-item-inferred', item(10, 'work-item', 'inferred', [rec(10), source('attribution', { attribution: id(51) })], { title: 'Edit src/app.ts', state: 'probably-done', because: ['files-match', 'not-verified'], evidence: ev, resolution: null })],
  ['open-question', item(11, 'open-question', 'inferred', [rec(11)], { text: 'Which retry limit?' })],
  ['work-item-confirmed', item(12, 'work-item', 'recorded', [rec(10), source('user-confirmation', { at: 1_700_000_000_012 })], { title: 'Edit src/app.ts', state: 'probably-done', because: ['files-match', 'not-verified'], evidence: ev, resolution: null }, { supersedes: id(10) })],
  ['decision-withheld', item(13, 'decision', 'declared', [source('declaration', { app: 'codex', sessionId: 'c-1', at: null })], { text: null, by: { app: 'codex', sessionId: 'c-1', transcriptPath: null } }, { taint: { tainted: true, fromRecords: [] } })],
];
const invalid = [
  ['no-source', 'no-source', { sources: [] }],
  ['recorded-from-attribution-only', 'unsupported-provenance', { sources: [source('attribution', { attribution: id(50) })] }],
  ['recorded-from-snapshot-only', 'unsupported-provenance', { sources: [source('snapshot', { snapshot: id(40) })] }],
  ['recorded-from-declaration-only', 'unsupported-provenance', { sources: [source('declaration', { app: 'codex', sessionId: 'c-1', at: 1 })] }],
  ['declared-without-declaration', 'unsupported-provenance', { provenance: 'declared' }],
  ['unknown-provenance', 'provenance', { provenance: 'verified' }],
  ['source-without-target', 'source', { sources: [{ ...source('record'), app: 'claude' }] }],
  ['body-kind-mismatch', 'body-kind', { kind: 'decision' }],
  ['tainted-text-kept', 'body', { taint: { tainted: true, fromRecords: ['r1'] } }],
  ['supersedes-self', 'supersedes', { supersedes: id(1) }],
  ['v2', 'not-v1', { v: 2 }],
  ['bad-id', 'id', { id: 'item-1' }],
  ['work-item-recorded-unconfirmed', 'needs-user-confirmation', { kind: 'work-item', body: { kind: 'work-item', title: 'x', state: 'done', because: [], evidence: ev, resolution: null } }],
  ['open-question-recorded-unconfirmed', 'needs-user-confirmation', { kind: 'open-question', body: { kind: 'open-question', text: 'q' } }],
  ['plan-step-recorded', 'plan-step-not-declared', { kind: 'plan-step', body: { kind: 'plan-step', text: 's', planId: id(3), index: 0, status: 'completed' } }],
  ['plan-step-inferred', 'plan-step-not-declared', { kind: 'plan-step', provenance: 'inferred', body: { kind: 'plan-step', text: 's', planId: id(3), index: 0, status: null } }],
  ['confirmation-without-supersedes', 'confirmation-without-supersedes', { sources: [rec(1), source('user-confirmation', { at: 5 })] }],
  ['tainted-decision-text', 'body', { kind: 'decision', provenance: 'declared', sources: [source('declaration', { app: 'codex', sessionId: 'c-1', at: 1 })], taint: { tainted: true, fromRecords: [] }, body: { kind: 'decision', text: 'leak', by: 'user' } }],
];
const dir = new URL('../testdata/contracts/ledger/v1/', import.meta.url);
mkdirSync(dir, { recursive: true });
const j = (rows: object[]) => '[\n' + rows.map((r) => ' ' + JSON.stringify(r)).join(',\n') + '\n]\n';
writeFileSync(new URL('valid.json', dir), j(valid.map(([name, value]) => ({ name, value }))));
writeFileSync(new URL('invalid.json', dir), j(invalid.map(([name, error, patch]) => ({ name, error, patch }))));
console.log(`wrote ${valid.length} valid, ${invalid.length} invalid`);
