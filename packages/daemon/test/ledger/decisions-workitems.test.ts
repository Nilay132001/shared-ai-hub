// packages/daemon/test/ledger/decisions-workitems.test.ts — M8 Tasks 8.4/8.5: declared decisions (stored through M5
// storage rules), human-approved confirmation, resolutions, tool-call work items (attribution must belong to the call)
// and seeded scenarios whose states must match the evidence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseAttribution } from '../../../core/src/contracts/attribution.ts';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { provenanceLabel } from '../../../core/src/contracts/ledger.ts';
import { eventId } from '../../../core/src/ids.ts';
import { confirmItem, recordDecision, resolveItem } from '../../src/ledger/decisions.ts';
import type { ConsumeHumanApproval, TextStorage } from '../../src/ledger/decisions.ts';
import { LedgerError } from '../../src/ledger/store.ts';
import { extractFromRecords } from '../../src/ledger/extract.ts';
import { attributionOfCall, planStepWorkItem, toolCallWorkItem } from '../../src/ledger/work-items.ts';
import type { ToolCallFacts } from '../../src/ledger/work-items.ts';
import type { TaskId } from '../../../core/src/types.ts';
import { claudeRecords, clock, codexRecords, ctx, db, R, W } from './fixtures.ts';

const T = 'TASKD' as TaskId;
const by = { app: 'codex' as const, sessionId: 'c-1', transcriptPath: null };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
// Stand-in for M5's approval module (m5-policy v7 §7.3): tokens are frozen, tracked in a private WeakSet, single use,
// bound to their action. Production binds M5's `consumeHumanApproval`.
const minted = new WeakMap<object, string>();
const mint = (action: string) => { const t = Object.freeze({ method: 'tty-phrase', action, at: 1 }); minted.set(t, action); return t; };
const consume: ConsumeHumanApproval = (token, action) => {
  if (typeof token !== 'object' || token === null || minted.get(token) !== action) return false;
  minted.delete(token); return true;
};
const keep: TextStorage = (text) => ({ text: text.replace(/LAB_FAKE_TOKEN_\w+/g, '[REDACTED]'), tainted: false });

test('record_decision is declared and stored through the M5 storage port; a tainted session keeps the item, not the text', () => {
  const t = db(); const c = clock();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const d = recordDecision(t.store, c, keep, { task: T, text: '  Use backoff, token LAB_FAKE_TOKEN_X1  ', by });
    assert.equal(provenanceLabel(d), 'declared');
    assert.equal((t.store.getItem(d.id)!.body as { text: string }).text, 'Use backoff, token [REDACTED]');
    assert.throws(() => recordDecision(t.store, c, keep, { task: T, text: ' ', by }), (e: LedgerError) => e.code === 'invalid-input');
    const tainted = recordDecision(t.store, c, () => ({ text: null, tainted: true }), { task: T, text: 'from a tainted session', by });
    assert.deepEqual([(t.store.getItem(tainted.id)!.body as { text: string | null }).text, tainted.taint.tainted], [null, true]);
  } finally { t.done(); }
});

test('confirm_item consumes a human-approval token (once, for confirm only); then a recorded copy supersedes', () => {
  const t = db(); const c = clock();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const d = recordDecision(t.store, c, keep, { task: T, text: 'Use exponential backoff', by });
    const d2 = recordDecision(t.store, c, keep, { task: T, text: 'Use linear backoff', by, supersedes: d.id });
    const plain = { method: 'tty-phrase', action: 'confirm', at: 1 };
    const real = mint('confirm');
    for (const refused of [plain, { ...real }, JSON.parse(JSON.stringify(real)), Object.create(real), mint('release'), null]) {
      assert.throws(() => confirmItem(t.store, c, consume, refused, d2.id), (e: LedgerError) => e.code === 'not-approved');
    }
    assert.equal(t.store.current(T).at(-1)?.id, d2.id);          // nothing written by a refused confirmation
    const conf = confirmItem(t.store, c, consume, real, d2.id);
    assert.equal(provenanceLabel(conf), 'recorded');
    assert.equal(conf.sources.at(-1)?.kind, 'user-confirmation');
    assert.throws(() => confirmItem(t.store, c, consume, mint('confirm'), conf.id), (e: LedgerError) => e.code === 'already-recorded');
    assert.throws(() => confirmItem(t.store, c, consume, real, d2.id), (e: LedgerError) => e.code === 'not-approved');   // spent token
    assert.throws(() => confirmItem(t.store, c, consume, mint('confirm'), d2.id), (e: LedgerError) => e.code === 'supersedes');
    assert.deepEqual(t.store.current(T).map((i) => i.id), [conf.id]);
  } finally { t.done(); }
});

// The Claude Edit call in the fixtures has tool_use_id 'tu1': its Pre spool event id is derived from it.
const pre = eventId('claude', 's-1', 'PreToolUse', { recordId: 'tu1' });
function attOf(over: Partial<AttributionV1> = {}): AttributionV1 {
  const a: AttributionV1 = { v: 1, id: '01JC0000000000000000000B01' as never, worktree: 'c'.repeat(64) as never, path: 'src/app.ts', at: 1, change: 'modified',
    contentSha256: sha('new'), blob: 'a'.repeat(40), confidence: 'exact', candidates: [], revertOf: null, conflict: null,
    source: { kind: 'agent-edit-tool', app: 'claude', sessionId: 's-1', spoolEventId: pre as never, tool: 'Edit' }, evidence: [pre as never, 'd'.repeat(64) as never], ...over };
  if (Object.keys(over).length === 0) assert.equal(parseAttribution(a).ok, true);   // the base fixture is a valid M7 row
  return a;
}
function facts(over: Partial<ToolCallFacts>, att: AttributionV1 | null = attOf()): ToolCallFacts {
  return { call: claudeRecords[2], result: claudeRecords[3], attribution: att, currentSha256: sha('new'), laterTestExitCode: null,
    commitContainsChange: false, risky: false, riskyEffectKnown: false, shell: false, ...over };
}
const res = (r: Partial<NonNullable<(typeof claudeRecords)[number]['result']>>) =>
  ({ ...claudeRecords[3], result: { toolUseId: 'tu1', exitCode: null, isError: false, interrupted: false, testSummary: null, ...r } });

test('an attribution confirms a call only if it is that call’s own exact match', () => {
  assert.notEqual(attributionOfCall(facts({})), null);
  const other = attOf({ source: { kind: 'agent-edit-tool', app: 'codex', sessionId: 'c-1', spoolEventId: pre as never, tool: 'apply_patch' } });
  assert.equal(attributionOfCall(facts({}, other)), null);                                         // another session
  assert.equal(attributionOfCall(facts({}, attOf({ source: { kind: 'agent-edit-tool', app: 'claude', sessionId: 's-1', spoolEventId: 'f'.repeat(64) as never, tool: 'Edit' }, evidence: ['f'.repeat(64) as never, 'd'.repeat(64) as never] }))), null);   // another call
  assert.equal(attributionOfCall(facts({}, attOf({ confidence: 'window', evidence: [pre as never] }))), null);   // edit needs exact
  assert.equal(attributionOfCall(facts({}, { ...attOf(), source: { kind: 'unknown' }, confidence: 'exact' } as AttributionV1)), null);   // invalid shape
});

test('seeded scenarios: work-item state matches the evidence (16/16)', () => {
  const cx = ctx(T);
  const scenarios: [string, ToolCallFacts, string][] = [
    ['edit, file as written, tests pass', facts({ laterTestExitCode: 0 }), 'done'],
    ['edit, file as written, committed', facts({ commitContainsChange: true }), 'done'],
    ['edit, file as written, nothing verified', facts({}), 'probably-done'],
    ['edit, file as written, tests fail', facts({ laterTestExitCode: 1 }), 'probably-done'],
    ['edit, file changed again since', facts({ currentSha256: sha('other') }), 'uncertain'],
    ['edit, file deleted since', facts({ currentSha256: 'missing' }), 'uncertain'],
    ['edit, no tool result', facts({ result: null }), 'uncertain'],
    ['edit, interrupted (result recorded, not an error)', facts({ result: res({ interrupted: true }), laterTestExitCode: 0 }), 'uncertain'],
    ['edit, tool error', facts({ result: res({ isError: true }) }), 'uncertain'],
    ['edit, no attribution (watcher gap)', facts({}, null), 'uncertain'],
    ['edit, another session’s attribution, tests pass', facts({ laterTestExitCode: 0 }, attOf({ source: { kind: 'agent-edit-tool', app: 'codex', sessionId: 'c-1', spoolEventId: pre as never, tool: 'apply_patch' } })), 'uncertain'],
    ['edit, window-only attribution, tests pass', facts({ laterTestExitCode: 0 }, attOf({ confidence: 'window', evidence: [pre as never] })), 'uncertain'],
    ['shell, no exit code recorded', facts({ shell: true, result: res({}) }), 'uncertain'],
    ['shell migration, effect unknown', facts({ shell: true, risky: true, result: res({ exitCode: 0 }) }), 'uncertain'],
    ['shell exit 0, its window attribution, tests pass', facts({ shell: true, laterTestExitCode: 0, result: res({ exitCode: 0 }) },
      attOf({ confidence: 'window', evidence: [pre as never], source: { kind: 'agent-shell-window', app: 'claude', sessionId: 's-1', spoolEventId: pre as never, tool: 'Bash' } })), 'probably-done'],
    ['shell exit 0, exact attribution, tests pass (window at most)', facts({ shell: true, laterTestExitCode: 0, result: res({ exitCode: 0 }) }), 'probably-done'],
  ];
  for (const [name, f, want] of scenarios) {
    const it = toolCallWorkItem(f, cx, 'src/app.ts');
    assert.equal((it.body as { state: string }).state, want, name);
    assert.equal(it.provenance, 'inferred', name);
  }
});

test('plan steps as work items: pending → remaining; in progress, completed and no status → uncertain (never "not started")', () => {
  const codexSteps = extractFromRecords(codexRecords, ctx(T)).filter((i) => i.kind === 'plan-step');
  assert.deepEqual(codexSteps.map((s) => (planStepWorkItem(s, ctx(T)).body as { state: string }).state), ['uncertain', 'uncertain', 'remaining']);
  assert.ok((planStepWorkItem(codexSteps[0], ctx(T)).body as { because: string[] }).because.includes('declared-complete'));
  const claudeStep = extractFromRecords(claudeRecords, ctx(T)).find((i) => i.kind === 'plan-step')!;
  const w = planStepWorkItem(claudeStep, ctx(T));
  assert.deepEqual([(w.body as { state: string }).state, (w.body as { because: string[] }).because[0]], ['uncertain', 'no-status']);
  assert.equal((w.body as { title: string }).title, 'plan step 1');      // never the step text (immutable row)
});

test('resolve_item writes a new item with the resolution; state and provenance unchanged', () => {
  const t = db(); const c = clock();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const w = t.store.insert(toolCallWorkItem(facts({ result: null }), ctx(T), 'src/app.ts'));
    const r = resolveItem(t.store, c, w.id, { kind: 'deferred', by, note: 'will re-run later' });
    assert.equal((r.body as { state: string }).state, 'uncertain');
    assert.equal(r.provenance, 'inferred');
    assert.equal((r.body as { resolution: { kind: string } }).resolution.kind, 'deferred');
    const q = recordDecision(t.store, c, keep, { task: T, text: 'x', by });
    assert.throws(() => resolveItem(t.store, c, q.id, { kind: 'resolved', by, note: null }), (e: LedgerError) => e.code === 'not-a-work-item');
  } finally { t.done(); }
});
