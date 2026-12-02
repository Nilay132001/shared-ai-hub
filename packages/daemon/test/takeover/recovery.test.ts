// packages/daemon/test/takeover/recovery.test.ts — Task 9.3: seeded half-done operations.
// TEST STUB: `stubClassify` stands in for M8's classifyWorkItem (interfaces draft §5.2 rules); the real one is
// injected by ports-live.ts. M9 never re-implements M8's rules in production code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRecovery, HALFDONE_ID_PREFIX, halfDoneItemId, halfDoneOf, isHalfDoneItemId, type LedgerWorkItemView, type SessionInput,
} from '../../src/takeover/recovery.ts';
import { validateRecovery } from '../../../core/src/contracts/takeover.ts';
import type { WorkItemState } from '../../../core/src/types.ts';

interface Ev { anyRecord: boolean; toolResult: 'success' | 'error' | 'missing' | 'n/a'; filesMatchIntended: 'yes' | 'no' | 'unknown';
  commandExitCode: number | null | 'n/a'; testExitCode: number | null; commitContainsChange: boolean; risky: boolean; riskyEffectKnown: boolean }
function stubClassify(e: Ev): { state: WorkItemState; because: string[] } {   // STUB of M8 §5.2
  if (!e.anyRecord) return { state: 'remaining', because: ['no-record'] };
  if (e.toolResult === 'missing' || e.commandExitCode === null || e.filesMatchIntended === 'no' || (e.risky && !e.riskyEffectKnown)) {
    return { state: 'uncertain', because: ['evidence-gap'] };
  }
  if (e.toolResult === 'success' && e.filesMatchIntended === 'yes' && (e.testExitCode === 0 || e.commitContainsChange)) {
    return { state: 'done', because: ['verified'] };
  }
  if (e.filesMatchIntended === 'yes') return { state: 'probably-done', because: ['edit-present'] };
  return { state: 'uncertain', because: ['other'] };
}
const NOW = 1_700_000_000_000;
const good: Ev = { anyRecord: true, toolResult: 'success', filesMatchIntended: 'yes', commandExitCode: 'n/a', testExitCode: 0,
  commitContainsChange: false, risky: false, riskyEffectKnown: true };
const item = (id: string, evidence: Ev, sourceRefs: string[] = []): LedgerWorkItemView<Ev> =>
  ({ id, title: `item ${id}`, provenance: 'recorded', evidence, sourceRefs, verifiedAgainst: { commit: 'c'.repeat(40), at: NOW - 1 }, resolution: null });
const session = (over: Partial<SessionInput> = {}): SessionInput =>
  ({ app: 'claude', sessionId: 's-1', events: [], tail: null, calls: [], results: [], ...over });

test('a tool call without a result is half-done and forces its linked item to uncertain', () => {
  const s = session({ calls: [{ ref: 'record:claude:u1', toolUseId: 't1', tool: 'Edit', shell: false, path: 'src/a.ts' }] });
  const r = buildRecovery({ task: 'T1', now: NOW, sessions: [s], items: [item('i1', good, ['record:claude:u1'])], editMismatches: [], classify: stubClassify });
  assert.deepEqual(r.halfDone, [{ kind: 'tool-call-without-result', ref: 'record:claude:u1', path: 'src/a.ts', tool: 'Edit',
    session: { app: 'claude', sessionId: 's-1' } }]);
  assert.equal(r.items[0].state, 'uncertain');                 // M8 alone would say done
  assert.ok(r.items[0].because.includes('half-done:tool-call-without-result'));
  assert.deepEqual(r.unresolvedUncertain, ['i1']);
  assert.equal(validateRecovery(r).ok, true);
});

test('a shell command with a result but no exit code is half-done', () => {
  const s = session({ calls: [{ ref: 'record:codex:c1', toolUseId: 't2', tool: 'Bash', shell: true, path: null }],
    results: [{ toolUseId: 't2', exitCode: null }] });
  assert.deepEqual(halfDoneOf(s).map((h) => h.kind), ['command-without-exit-code']);
  const ok = session({ calls: [{ ref: 'record:codex:c1', toolUseId: 't2', tool: 'Bash', shell: true, path: null }],
    results: [{ toolUseId: 't2', exitCode: 0 }] });
  assert.deepEqual(halfDoneOf(ok), []);
});

test('a risky command allowed by policy with no PostToolUse is risky-unknown-effect (from spool flags)', () => {
  const ev = (id: string, event: string, dt: number, flags: string[] = []) =>
    ({ id, at: NOW + dt, app: 'codex' as const, sessionId: 's-2', event, tool: 'Bash', decision: 'allow' as const, shape: [], flags });
  const s = session({ app: 'codex', sessionId: 's-2', events: [ev('e1', 'PreToolUse', 0, ['risky:migration']), ev('e2', 'SessionEnd', 5)] });
  const r = buildRecovery({ task: null, now: NOW + 10, sessions: [s], items: [], editMismatches: [], classify: stubClassify });
  assert.deepEqual(r.halfDone.map((h) => [h.kind, h.ref]), [['risky-unknown-effect', 'event:e1']]);
  assert.equal(r.items.length, 1);                             // no linked item → M9 adds an uncertain one
  assert.deepEqual([r.items[0].item, r.items[0].state, r.items[0].provenance], [halfDoneItemId('event:e1'), 'uncertain', 'inferred']);
});

test('spool-only pairing is used when there is no transcript; paired calls are not half-done', () => {
  const ev = (id: string, event: string, dt: number, decision: 'allow' | 'deny' = 'allow') =>
    ({ id, at: NOW + dt, app: 'claude' as const, sessionId: 's-1', event, tool: 'Edit', decision, shape: [], flags: [] });
  const s = session({ events: [ev('a', 'PreToolUse', 0), ev('b', 'PostToolUse', 1), ev('c', 'PreToolUse', 2), ev('d', 'PreToolUse', 3, 'deny')] });
  assert.deepEqual(halfDoneOf(s).map((h) => h.ref), ['event:c']);   // denied calls never ran
  const withTranscript = session({ events: s.events, calls: [{ ref: 'record:claude:x', toolUseId: 'tx', tool: 'Edit', shell: false, path: null }],
    results: [{ toolUseId: 'tx', exitCode: null }] });
  assert.deepEqual(halfDoneOf(withTranscript), []);           // the transcript wins; an Edit has no exit code to miss
});

test('an edit that differs from the intended result is half-done (from M8 evidence) and linked by ref', () => {
  const r = buildRecovery({ task: 'T', now: NOW, sessions: [], items: [item('i2', { ...good, filesMatchIntended: 'no' }, ['record:claude:e9'])],
    editMismatches: [{ ref: 'record:claude:e9', path: 'src/b.ts', tool: 'Edit', session: { app: 'claude', sessionId: 's-1' } }], classify: stubClassify });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].state, 'uncertain');
  assert.equal(r.halfDone[0].kind, 'edit-differs-from-intended');
});

test('seeded half-done operations: every one yields an uncertain item and nothing linked is done', () => {
  const calls = Array.from({ length: 12 }, (_, i) => ({ ref: `record:claude:h${i}`, toolUseId: `h${i}`, tool: i % 2 ? 'Bash' : 'Write', shell: i % 2 === 1, path: null }));
  const results = calls.filter((_, i) => i % 3 === 0 && i % 2 === 1).map((c) => ({ toolUseId: c.toolUseId, exitCode: null }));
  const s = session({ calls, results });
  const items = calls.slice(0, 6).map((c, i) => item(`k${i}`, good, [c.ref]));
  const r = buildRecovery({ task: 'T', now: NOW, sessions: [s], items, editMismatches: [], classify: stubClassify });
  assert.equal(r.halfDone.length, 12);
  for (const h of r.halfDone) {
    const owners = r.items.filter((it) => it.sourceRefs.includes(h.ref));
    assert.ok(owners.length >= 1, h.ref);
    assert.ok(owners.every((o) => o.state === 'uncertain'), h.ref);
  }
  assert.equal(r.counts.done, 0);
  assert.equal(r.counts.uncertain, 12);
  assert.equal(validateRecovery(r).ok, true);
});

test('resolved or deferred items leave unresolvedUncertain; unlinked items keep M8 state', () => {
  const resolved = { ...item('r1', { ...good, toolResult: 'missing' }), resolution: { kind: 'deferred' as const, at: NOW } };
  const s = session({ calls: [{ ref: 'record:claude:z', toolUseId: null, tool: 'Edit', shell: false, path: null }] });
  const zid = halfDoneItemId('record:claude:z');
  const r = buildRecovery({ task: 'T', now: NOW, sessions: [s], items: [resolved, item('r2', good), item('r3', { ...good, anyRecord: false })],
    editMismatches: [], classify: stubClassify, halfDoneResolutions: { [zid]: { kind: 'resolved', at: NOW } } });
  assert.deepEqual(r.items.map((i) => [i.item, i.state]), [['r1', 'uncertain'], ['r2', 'done'], ['r3', 'remaining'], [zid, 'uncertain']]);
  assert.deepEqual(r.unresolvedUncertain, []);
  assert.deepEqual(r.counts, { done: 1, 'probably-done': 0, uncertain: 2, remaining: 1 });
});

test('session verdicts are included for every session', () => {
  const r = buildRecovery({ task: null, now: NOW, sessions: [session(), session({ app: 'codex', sessionId: 's-2' })], items: [], editMismatches: [], classify: stubClassify });
  assert.deepEqual(r.sessions.map((s) => [s.app, s.sessionId]), [['claude', 's-1'], ['codex', 's-2']]);
});

test('the validator rejects a report whose unresolvedUncertain list is wrong', () => {
  const s = session({ calls: [{ ref: 'record:claude:u1', toolUseId: 't1', tool: 'Edit', shell: false, path: null }] });
  const r = buildRecovery({ task: 'T', now: NOW, sessions: [s], items: [], editMismatches: [], classify: stubClassify });
  assert.equal(validateRecovery({ ...r, unresolvedUncertain: [] }).ok, false);
});

test('half-done item ids are stable and ULID-shaped (review I6b); M9 items carry their source session (I5)', () => {
  const id = halfDoneItemId('event:e1');
  assert.equal(id, halfDoneItemId('event:e1'));
  assert.notEqual(id, halfDoneItemId('event:e2'));
  assert.match(id, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);                          // a valid ULID shape
  assert.ok(id.startsWith(HALFDONE_ID_PREFIX) && isHalfDoneItemId(id));        // re-review N4: reserved prefix
  assert.equal(isHalfDoneItemId('01J0000000000000000000PIN0'), false);         // a clock-minted ULID is not one
  const s = session({ app: 'codex', sessionId: 's-2', calls: [{ ref: 'record:codex:x', toolUseId: 't', tool: 'Bash', shell: true, path: null }] });
  const r = buildRecovery({ task: null, now: NOW, sessions: [s], items: [], editMismatches: [], classify: stubClassify });
  assert.deepEqual(r.items[0].session, { app: 'codex', sessionId: 's-2' });
});

test('review M5: spool calls newer than the transcript\'s newest call still count as half-done', () => {
  const ev = (id: string, event: string, at: number) =>
    ({ id, at, app: 'claude' as const, sessionId: 's-1', event, tool: 'Edit', decision: 'allow' as const, shape: [], flags: [] });
  const s = session({ events: [ev('old', 'PreToolUse', NOW - 10_000), ev('new', 'PreToolUse', NOW)],
    calls: [{ ref: 'record:claude:c', toolUseId: 'tc', tool: 'Edit', shell: false, path: null, at: NOW - 10_000 }],
    results: [{ toolUseId: 'tc', exitCode: null }] });
  assert.deepEqual(halfDoneOf(s).map((h) => h.ref), ['event:new']);   // the old one is covered by the transcript
});
