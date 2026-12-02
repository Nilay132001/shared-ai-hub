// packages/core/test/contracts/takeover.contract.test.ts — Task 9.0: the M9 contract module (contracts/m9-takeover.md
// draft v2) pins its invariants at runtime: no `fresh` with gaps, health overall = f(required checks), and no
// `complete` takeover without ok health, freshness, lease, snapshot and audit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEGRADED_PREFIX, FRESHNESS_CHECKS, HEALTH_CHECK_IDS, TAKEOVER_CONTRACT, validateFreshness, validateHealth, validateRecovery, validateTakeoverResult,
  type FreshnessResultV1, type HealthReportV1, type TakeoverResultV1,
} from '../../src/contracts/takeover.ts';

const fresh: FreshnessResultV1 = { v: 1, status: 'fresh', checkedAt: 1, against: { head: 'a', branch: 'b', snapshot: 's', ledgerAt: 0 },
  current: { head: 'a', branch: 'b', dirty: false }, changes: [], conflicts: [], checksRun: [...FRESHNESS_CHECKS], checksNotRun: [] };
const health: HealthReportV1 = { v: 1, app: 'codex', worktreeId: 'w', overall: 'ok', failed: [], checkedAt: 1,
  checks: HEALTH_CHECK_IDS.map((id) => ({ id, required: id !== 'isolation-layers', status: id === 'mcp-connectivity' ? 'not-applicable' as const : 'ok' as const,
    evidence: 'e', reason: null })) };
const complete: TakeoverResultV1 = { v: 1, status: 'complete', handoff: 'complete', refusedBecause: null, health, freshness: fresh,
  recovery: { v: 1, task: 'T', sessions: [], halfDone: [], items: [], counts: { done: 0, 'probably-done': 0, uncertain: 0, remaining: 0 }, unresolvedUncertain: [] },
  briefing: { text: 'AI Hub: Take Over briefing', bytes: 26, sections: [], refs: [], truncated: false },
  lease: { granted: true, worktreeId: 'w', holder: { app: 'codex', sessionId: 's', acquiredAt: 1, heartbeatAt: 1, expiresAt: 2 }, previous: null, via: 'missing' },
  snapshot: { pinned: 'S', error: null }, editGate: { enforcement: 'off', verifiedWritten: true, blockedBy: [] }, isolation: 'not-restricted',
  handoffId: 'H', auditId: 'A' };

test('contract id and the six freshness checks / five health checks are fixed', () => {
  assert.deepEqual(TAKEOVER_CONTRACT, { name: 'takeover', version: 1 });
  assert.equal(FRESHNESS_CHECKS.length, 6);
  assert.deepEqual(HEALTH_CHECK_IDS, ['hook-availability', 'daemon-socket', 'mcp-connectivity', 'context-freshness', 'isolation-layers']);
});

test('valid goldens validate; unknown extra fields are ignored (non-security contract)', () => {
  assert.ok(validateFreshness(fresh).ok);
  assert.ok(validateHealth(health).ok);
  assert.ok(validateTakeoverResult(complete).ok);
  assert.ok(validateTakeoverResult({ ...complete, extra: 1 }).ok);
  assert.ok(validateRecovery(complete.recovery).ok);
});

test('invariants: no complete without ok health / freshness / lease / snapshot / audit; degraded text must lead with AI Hub', () => {
  const failedHealth = { ...health, overall: 'degraded' as const, failed: ['daemon-socket' as const],
    checks: health.checks.map((c) => (c.id === 'daemon-socket' ? { ...c, status: 'failed' as const, reason: 'socket-down' as const } : c)) };
  for (const bad of [{ ...complete, health: failedHealth }, { ...complete, freshness: null }, { ...complete, snapshot: { pinned: null, error: 'x' } },
    { ...complete, auditId: null }, { ...complete, lease: null }, { ...complete, handoff: 'incomplete' as const }]) {
    assert.equal(validateTakeoverResult(bad).ok, false);
  }
  const degraded = { ...complete, status: 'degraded' as const, handoff: 'incomplete' as const };
  assert.equal(validateTakeoverResult(degraded).ok, false);                                    // does not lead with DEGRADED_PREFIX
  const text = (t: string) => ({ ...complete.briefing!, text: t, bytes: Buffer.byteLength(t) });
  assert.equal(validateTakeoverResult({ ...degraded, briefing: text(`${DEGRADED_PREFIX} - failed: x; handoff complete`) }).ok, false);
  assert.ok(validateTakeoverResult({ ...degraded, briefing: text(`${DEGRADED_PREFIX} - failed: daemon-socket`) }).ok);
  assert.equal(validateTakeoverResult({ ...complete, status: 'refused', handoff: 'incomplete', refusedBecause: null }).ok, false);
});

test('review I1 (P1–P3): self-declared `required`, a not-applicable required check, or unverified freshness cannot pass as complete', () => {
  const optOut = { ...complete, health: { ...health, checks: health.checks.map((c) => (c.id === 'daemon-socket'
    ? { ...c, required: false, status: 'failed' as const, reason: 'socket-down' as const } : c)) } };
  assert.equal(validateTakeoverResult(optOut).ok, false);                                        // P1
  const naHook = { ...complete, health: { ...health, checks: health.checks.map((c) => (c.id === 'hook-availability' ? { ...c, status: 'not-applicable' as const } : c)) } };
  assert.equal(validateTakeoverResult(naHook).ok, false);                                        // P2
  const conflicting = { ...complete, freshness: { ...fresh, status: 'conflicting' as const, checksRun: [], conflicts: [{ kind: 'ledger-vs-tree' as const, detail: 'x' }],
    checksNotRun: FRESHNESS_CHECKS.map((check) => ({ check, reason: 'source-unavailable' as const })) } };
  assert.equal(validateTakeoverResult(conflicting).ok, false);                                   // P3
  const incomplete = { ...complete, freshness: { ...fresh, status: 'changed' as const, checksRun: [...FRESHNESS_CHECKS].slice(1),
    checksNotRun: [{ check: 'head' as const, reason: 'git-failed' as const }] } };
  assert.equal(validateTakeoverResult(incomplete).ok, false);
});

test('validator errors carry the field name only', () => {
  const r = validateHealth({ ...health, app: 'vscode' });
  assert.deepEqual(r.ok ? null : [r.error, r.detail], ['invalid', 'invalid field: health.app']);
});
