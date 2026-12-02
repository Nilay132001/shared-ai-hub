// packages/daemon/test/takeover/health.test.ts — Task 9.9: every seeded failure → degraded with the failed check named;
// all checks passing → ok. (The "briefing starts with the failed check / 0 complete claims" half is in takeover.test.ts.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateHealth, got, type HealthInputs } from '../../src/takeover/health.ts';
import { validateHealth, type HealthFailReason } from '../../../core/src/contracts/takeover.ts';

const NOW = 1_700_000_100_000;
const HEAD = 'f'.repeat(40);
const W = 'a'.repeat(64);
const healthyInputs = (over: Partial<HealthInputs> = {}): HealthInputs => ({
  app: 'claude', worktreeId: W, sessionId: 's-1',
  hooks: { ok: true, value: { sessionEvents: 3, lastSessionEventAt: NOW - 500, lastAppEventInWorktreeAt: NOW - 500, sessionEventsInWorktree: 3 } },
  socket: { ok: true, value: { pong: true } }, mcp: { available: false },
  packet: { ok: true, value: { kind: 'ok', verifiedAt: NOW - 2_000, commit: HEAD } }, priorContext: { ok: true, value: true },
  pendingSince: { ok: true, value: null }, head: { ok: true, value: HEAD }, freshness: null,
  isolation: { ok: true, value: 'not-restricted' }, ...over,
});

test('all checks passing → ok, five checks in order, MCP not-applicable before M10 (CLI fallback)', () => {
  const r = evaluateHealth(healthyInputs(), NOW);
  assert.equal(r.overall, 'ok');
  assert.deepEqual(r.checks.map((c) => [c.id, c.status]), [['hook-availability', 'ok'], ['daemon-socket', 'ok'],
    ['mcp-connectivity', 'not-applicable'], ['context-freshness', 'ok'], ['isolation-layers', 'ok']]);
  assert.match(r.checks[2].evidence, /cli-fallback/);
  assert.equal(validateHealth(r).ok, true);
});

test('events ingested within the 5 s lag window do not fail the packet check; older pending ones do (ingest order)', () => {
  assert.equal(evaluateHealth(healthyInputs({ pendingSince: { ok: true, value: NOW - 4_000 } }), NOW).overall, 'ok');
  const r = evaluateHealth(healthyInputs({ pendingSince: { ok: true, value: NOW - 6_000 } }), NOW);
  assert.equal(r.checks[3].reason, 'packet-behind-events');
});

const freshConflicting = { v: 1 as const, status: 'conflicting' as const, checkedAt: NOW, against: { head: HEAD, branch: 'b', snapshot: null, ledgerAt: null },
  current: { head: HEAD, branch: 'b', dirty: false }, changes: [], conflicts: [{ kind: 'ledger-vs-tree' as const, detail: 'x' }],
  checksRun: ['head' as const], checksNotRun: [] };
const freshIncomplete = { ...freshConflicting, status: 'changed' as const, conflicts: [], checksNotRun: [{ check: 'lease' as const, reason: 'source-unavailable' as const }] };

const seeds: [string, Partial<HealthInputs>, string, HealthFailReason][] = [
  ['claude hooks missing', { hooks: { ok: true, value: { sessionEvents: 0, lastSessionEventAt: null, lastAppEventInWorktreeAt: null } } }, 'hook-availability', 'no-hook-event'],
  ['session hooks went quiet (review M1)', { hooks: { ok: true, value: { sessionEvents: 9, lastSessionEventAt: NOW - 700_000, lastAppEventInWorktreeAt: NOW - 700_000 } } }, 'hook-availability', 'hook-event-stale'],
  ['codex hooks untrusted', { app: 'codex', hooks: { ok: true, value: { sessionEvents: 0, lastSessionEventAt: null, lastAppEventInWorktreeAt: NOW } } }, 'hook-availability', 'codex-hooks-untrusted-or-missing'],
  ['cursor (BLOCKED)', { app: 'cursor' }, 'hook-availability', 'cursor-blocked'],
  ['no session id, stale heartbeat', { sessionId: null, hooks: { ok: true, value: { sessionEvents: 0, lastSessionEventAt: null, lastAppEventInWorktreeAt: NOW - 700_000 } } }, 'hook-availability', 'hook-event-stale'],
  ['hook evidence query failed', { hooks: { ok: false, error: 'db locked' } }, 'hook-availability', 'probe-error'],
  ['socket down', { socket: { ok: false, error: 'ECONNREFUSED' } }, 'daemon-socket', 'socket-down'],
  ['socket odd reply', { socket: { ok: true, value: { pong: false } } }, 'daemon-socket', 'socket-unexpected-reply'],
  ['MCP ping fails (M10)', { mcp: { available: true, ping: { ok: false, error: 'timeout' } } }, 'mcp-connectivity', 'mcp-ping-failed'],
  ['stale packet (events ingested after the build)', { pendingSince: { ok: true, value: NOW - 60_000 } }, 'context-freshness', 'packet-behind-events'],
  ['HEAD moved', { head: { ok: true, value: 'e'.repeat(40) } }, 'context-freshness', 'packet-commit-not-head'],
  ['packet missing', { packet: { ok: true, value: { kind: 'missing' } } }, 'context-freshness', 'packet-missing'],
  ['first takeover, nothing to hand over', { packet: { ok: true, value: { kind: 'missing' } }, priorContext: { ok: true, value: false } }, 'context-freshness', 'no-prior-context'],
  ['packet invalid', { packet: { ok: true, value: { kind: 'invalid', why: 'larger than 65536 bytes' } } }, 'context-freshness', 'packet-invalid'],
  ['live freshness conflicting', { freshness: freshConflicting }, 'context-freshness', 'freshness-conflicting'],
  ['live freshness incomplete', { freshness: freshIncomplete }, 'context-freshness', 'freshness-incomplete'],
  ['HEAD unreadable', { head: { ok: false, error: 'git failed' } }, 'context-freshness', 'probe-error'],
  ['pending query failed', { pendingSince: { ok: false, error: 'db locked' } }, 'context-freshness', 'probe-error'],
];

test('every seeded failure of a required check → degraded, that check named in `failed`, reason set', () => {
  for (const [name, over, id, reason] of seeds) {
    const r = evaluateHealth(healthyInputs(over), NOW);
    assert.equal(r.overall, 'degraded', name);
    assert.ok(r.failed.includes(id as never), name);
    assert.equal(r.checks.find((c) => c.id === id)!.reason, reason, name);
    assert.equal(validateHealth(r).ok, true, name);
  }
});

test('the informational isolation check never degrades; hooks-only is reported as such', () => {
  const r = evaluateHealth(healthyInputs({ isolation: { ok: true, value: 'hooks-only (not isolated)' } }), NOW);
  assert.equal(r.overall, 'ok');
  assert.equal(r.checks[4].evidence, 'hooks-only (not isolated)');
  const broken = evaluateHealth(healthyInputs({ isolation: { ok: false, error: 'layers.json invalid' } }), NOW);
  assert.equal(broken.overall, 'ok');
  assert.equal(broken.checks[4].status, 'failed');
  assert.equal(validateHealth(broken).ok, true);
});

test('a throwing probe becomes a Got error, never an exception', async () => {
  assert.deepEqual(await got(() => { throw new Error('boom'); }), { ok: false, error: 'boom' });
  assert.deepEqual(await got(async () => 3), { ok: true, value: 3 });
});

test('review I1 (P1, P2): the validator pins `required` per check and allows not-applicable only for MCP', () => {
  const r = evaluateHealth(healthyInputs({ socket: { ok: false, error: 'x' } }), NOW);
  assert.equal(validateHealth({ ...r, overall: 'ok', failed: [] }).ok, false);
  const p1 = { ...r, overall: 'ok', failed: [], checks: r.checks.map((c) => (c.id === 'daemon-socket' ? { ...c, required: false } : c)) };
  assert.equal(validateHealth(p1).ok, false);                                     // a required check cannot opt out
  const ok = evaluateHealth(healthyInputs(), NOW);
  const p2 = { ...ok, checks: ok.checks.map((c) => (c.id === 'hook-availability' ? { ...c, status: 'not-applicable' as const } : c)) };
  assert.equal(validateHealth(p2).ok, false);
});
