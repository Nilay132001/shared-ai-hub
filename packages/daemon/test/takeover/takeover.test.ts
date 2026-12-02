// packages/daemon/test/takeover/takeover.test.ts — Tasks 9.5, 9.6, 9.9: takeover_task end to end over fake ports, incl.
// the fix-round-1 probes (review C1 P8, C2 P4, C3, I1 P7, I3 P5, M4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideTrust, takeoverTask, verifyContext } from '../../src/takeover/takeover.ts';
import { readLeaseFile, serializeLease } from '../../src/takeover/lease-file.ts';
import { readVerified } from '../../src/takeover/verified.ts';
import { validateTakeoverResult, type CallerIdentityInput, type TakeoverResultV1 } from '../../../core/src/contracts/takeover.ts';
import { leaseFile, verifiedFile } from '../../../core/src/paths.ts';
import { sessionKey } from '../../../core/src/ids.ts';
import type { App } from '../../../core/src/types.ts';
import type { HealthInputs } from '../../src/takeover/health.ts';
import { agentIdentity, fakePorts, healthyHealth, HEAD, NOW, PROJECT, userIdentity, W, world, type FakeWorld } from './fake-ports.ts';

const req = (app: App = 'codex', sessionId: string | null = 's-9', identity: CallerIdentityInput = agentIdentity()) =>
  ({ worktreePath: W.worktree, to: { app, sessionId }, surface: 'mcp' as const, identity });
const valid = (r: TakeoverResultV1) => { const v = validateTakeoverResult(r); assert.ok(v.ok, v.ok ? '' : v.detail); };
const claimsComplete = (r: TakeoverResultV1) => r.status === 'complete' || r.handoff === 'complete' || /handoff complete/i.test(r.briefing?.text ?? '');
const putLease = (wd: FakeWorld, app: App, sessionId: string, heartbeatAt: number, expiresAt = NOW + 3_000_000) => {
  mkdirSync(join(leaseFile(wd.paths, W.worktreeId), '..'), { recursive: true });
  writeFileSync(leaseFile(wd.paths, W.worktreeId), serializeLease({ v: 1, worktree: W.worktree, worktreeId: W.worktreeId, app,
    sessionId, acquiredAt: NOW - 10_000_000, heartbeatAt, expiresAt }));
};
const ev = (app: App, sessionId: string, id: string, event: string, at: number) =>
  ({ id, at, app, sessionId, event, tool: null, decision: 'allow' as const, shape: [], flags: [] });

test('all checks pass → complete: lease moved, snapshot pinned, verified written, audited, logged', async () => {
  const wd = world();
  const r = await takeoverTask(fakePorts(wd), req());
  valid(r);
  assert.deepEqual([r.status, r.handoff, r.health.overall], ['complete', 'complete', 'ok']);
  assert.ok(r.briefing!.text.startsWith(`AI Hub: Take Over briefing for ${W.worktree}`));
  assert.match(r.briefing!.text, /Your last request \(verbatim\):\n- \[recorded \| verified 0123456789ab @ .*\] Add retry with exponential backoff/);
  const l = readLeaseFile(leaseFile(wd.paths, W.worktreeId), W.worktreeId);
  assert.equal(l.kind === 'ok' && `${l.lease.app}/${l.lease.sessionId}`, 'codex/s-9');
  assert.equal(readVerified(verifiedFile(wd.paths, sessionKey('codex', 's-9')), 'codex', 's-9'), 'verified');
  assert.deepEqual([r.editGate.verifiedWritten, r.editGate.enforcement, r.snapshot.pinned], [true, 'off', '01J0000000000000000000PIN0']);
  assert.deepEqual(wd.audits.map((a) => a.note), [null, 'handoff-complete']);   // review I1: the intent record comes first
  assert.equal(wd.audits[1].note, 'handoff-complete');
  assert.deepEqual(wd.handoffs.map((h) => [h.status, h.handoff, h.to.trust]), [['complete', 'complete', 'agent']]);
  assert.equal(wd.mirrored, 1);
});

// 9.9 acceptance: seeded failure for each check → degraded, briefing names it first, 0 "complete" claims.
const seeded: [string, (h: HealthInputs) => HealthInputs, string][] = [
  ['hooks missing (claude)', (h) => ({ ...h, hooks: { ok: true, value: { sessionEvents: 0, lastSessionEventAt: null, lastAppEventInWorktreeAt: null, sessionEventsInWorktree: 0 } } }), 'hook-availability'],
  ['hooks untrusted (codex)', (h) => ({ ...h, hooks: { ok: true, value: { sessionEvents: 0, lastSessionEventAt: null, lastAppEventInWorktreeAt: null, sessionEventsInWorktree: 0 } } }), 'hook-availability'],
  ['hooks went quiet (stale session event)', (h) => ({ ...h, hooks: { ok: true, value: { sessionEvents: 4, lastSessionEventAt: NOW - 3_600_000, lastAppEventInWorktreeAt: NOW - 3_600_000, sessionEventsInWorktree: 4 } } }), 'hook-availability'],
  ['socket down', (h) => ({ ...h, socket: { ok: false, error: 'ECONNREFUSED' } }), 'daemon-socket'],
  ['MCP ping fails', (h) => ({ ...h, mcp: { available: true, ping: { ok: false, error: 'timeout' } } }), 'mcp-connectivity'],
  ['stale packet (events ingested after the build)', (h) => ({ ...h, pendingSince: { ok: true, value: NOW - 60_000 } }), 'context-freshness'],
  ['HEAD moved', (h) => ({ ...h, head: { ok: true, value: 'e'.repeat(40) } }), 'context-freshness'],
];

test('every seeded health failure → degraded; the briefing starts with the failed check; nothing claims complete', async () => {
  let complete = 0;
  for (const [name, mutate, id] of seeded) {
    const app: App = name.includes('codex') ? 'codex' : 'claude';
    const wd = world({ health: (c) => mutate(healthyHealth(c.app, c.sessionId)) });
    const r = await takeoverTask(fakePorts(wd), req(app, app === 'codex' ? 's-9' : 's-1'));
    valid(r);
    if (claimsComplete(r)) complete++;
    assert.equal(r.status, 'degraded', name);
    const [first, second] = r.briefing!.text.split('\n');
    assert.equal(first, `AI Hub: DEGRADED handoff (incomplete) - failed: ${id}`, name);
    assert.ok(second.startsWith(`${id}: `), name);
    assert.equal(wd.audits.at(-1)!.note, 'handoff-incomplete', name);
    assert.deepEqual(wd.handoffs[0].failedChecks, [id], name);
  }
  assert.equal(complete, 0);
});

test('a lease held by an active session of another app is never taken: refused, no briefing content', async () => {
  const wd = world();
  putLease(wd, 'claude', 's-1', NOW - 1_000);
  const r = await takeoverTask(fakePorts(wd), req());
  valid(r);
  assert.deepEqual([r.status, r.refusedBecause, r.handoff], ['refused', 'lease-held-by-active', 'incomplete']);
  assert.doesNotMatch(r.briefing!.text, /exponential backoff/);
  assert.match(r.briefing!.text, /takeover refused/);
  assert.equal(r.lease?.granted === false && r.lease.suggestion, 'this worktree is in use by another active session; continue in a separate worktree');
  assert.equal(existsSync(verifiedFile(wd.paths, sessionKey('codex', 's-9'))), false);
  assert.deepEqual([wd.handoffs[0].from?.sessionId, wd.handoffs[0].to.trust], ['s-1', 'agent']);     // review M4: effective caller
});

test('review C1 (P8): an ACTIVE holder keeps the lease even when its heartbeat is idle or expired', async () => {
  for (const [heartbeatAt, expiresAt] of [[NOW - 1_000_000, NOW + 3_000_000], [NOW - 5_000_000, NOW - 1]]) {
    const wd = world({ sessions: [{ app: 'codex', sessionId: 's-9', tail: null, calls: [], results: [],
      events: [ev('codex', 's-9', 'a', 'UserPromptSubmit', NOW - 10_000)] }], recent: { claude: ['s-1'] } });
    putLease(wd, 'codex', 's-9', heartbeatAt, expiresAt);
    const r = await takeoverTask(fakePorts(wd), req('claude', 's-1'));
    valid(r);
    assert.deepEqual([r.status, r.refusedBecause], ['refused', 'lease-held-by-active']);
    assert.equal(existsSync(verifiedFile(wd.paths, sessionKey('claude', 's-1'))), false);
    const l = readLeaseFile(leaseFile(wd.paths, W.worktreeId), W.worktreeId);
    assert.equal(l.kind === 'ok' && l.lease.sessionId, 's-9');
  }
});

test('review I7: an idle-timeout holder (silent long command) keeps the lease until it expires (no override exists)', async () => {
  const sessions = [{ app: 'codex' as const, sessionId: 's-9', tail: null, calls: [], results: [],
    events: [ev('codex', 's-9', 'a', 'UserPromptSubmit', NOW - 40 * 60_000)] }];
  const wd = world({ sessions, recent: { claude: ['s-1'] } });
  putLease(wd, 'codex', 's-9', NOW - 1_000_000);
  const r = await takeoverTask(fakePorts(wd), req('claude', 's-1'));
  assert.equal(r.recovery!.sessions[0].verdict.interrupt, 'idle-timeout');
  assert.equal(r.refusedBecause, 'lease-held-by-active');
  const expired = world({ sessions, recent: { claude: ['s-1'] } });
  putLease(expired, 'codex', 's-9', NOW - 1_000_000, NOW - 1);
  assert.equal((await takeoverTask(fakePorts(expired), req('claude', 's-1'))).lease?.granted, true);
});

test('a holder whose session was interrupted (Claude SessionEnd without Stop) releases the lease to the takeover', async () => {
  const wd = world({ sessions: [{ app: 'claude', sessionId: 's-1', tail: null, calls: [], results: [],
    events: [ev('claude', 's-1', 'a', 'UserPromptSubmit', NOW - 10_000), ev('claude', 's-1', 'b', 'SessionEnd', NOW - 9_990)] }] });
  putLease(wd, 'claude', 's-1', NOW - 1_000);
  const r = await takeoverTask(fakePorts(wd), req());
  valid(r);
  assert.equal(r.lease?.granted && r.lease.via, 'holder-interrupted');
  assert.equal(r.recovery!.sessions[0].verdict.interrupt, 'claude-session-end-without-stop');
  assert.equal(r.status, 'complete');
});

test('review C2 (P4): a proven agent naming ANOTHER same-app session gets no lease and writes no verified record for it', async () => {
  // victim-B worked here recently; the caller (a Claude process elsewhere, or a sibling) claims to be victim-B.
  const two = world({ recent: { claude: ['s-mine', 'victim-B'] } });
  const r = await takeoverTask(fakePorts(two), req('claude', 'victim-B'));
  assert.equal(r.lease?.granted === false && r.lease.reason, 'no-session');
  assert.equal(existsSync(verifiedFile(two.paths, sessionKey('claude', 'victim-B'))), false);
  assert.equal(r.status, 'degraded');
  // cwd outside the worktree (a Claude in another worktree of the same project) → unknown as well
  const one = world({ recent: { claude: ['victim-B'] } });
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m9-elsewhere-')));
  const r2 = await takeoverTask(fakePorts(one), req('claude', 'victim-B', agentIdentity(other)));
  assert.equal(r2.lease?.granted, false);
  assert.equal(existsSync(verifiedFile(one.paths, sessionKey('claude', 'victim-B'))), false);
});

test('review C3: a caller from another project, or with no proven identity, gets worktree-unknown and no data', async () => {
  for (const identity of [{ ...agentIdentity(), projectRoot: '/Users/fake/dev/other-project' }, { kind: 'unknown' as const, proven: false, cwd: null, projectRoot: null },
    { ...userIdentity(), projectRoot: null }, undefined]) {
    const wd = world();
    const r = await takeoverTask(fakePorts(wd), { ...req('claude', 's-1'), identity });
    valid(r);
    assert.deepEqual([r.status, r.refusedBecause, r.freshness, r.recovery], ['refused', 'worktree-unknown', null, null]);
    assert.doesNotMatch(r.briefing!.text, /exponential backoff|Retry logic|retry helper|lab-1/);
    assert.ok(r.health.checks.every((c) => !c.evidence.includes(HEAD.slice(0, 12))));
    assert.equal(existsSync(leaseFile(wd.paths, W.worktreeId)), false);
  }
});

test('decideTrust: claims only narrow', () => {
  const w = W;
  assert.equal(decideTrust(agentIdentity(), { app: 'codex', sessionId: 's-9' }, w, PROJECT, ['s-9']).trust, 'agent');
  assert.equal(decideTrust(agentIdentity(), { app: 'codex', sessionId: 's-9' }, w, PROJECT, []).why, 'session-not-proven');
  assert.equal(decideTrust(agentIdentity(), { app: 'codex', sessionId: 's-9' }, w, PROJECT, ['s-9', 's-8']).why, 'session-ambiguous');
  assert.equal(decideTrust(userIdentity(), { app: 'codex', sessionId: 's-9' }, w, PROJECT, ['s-9']).sessionId, null);
  assert.equal(decideTrust({ ...agentIdentity(), proven: false }, { app: 'codex', sessionId: 's-9' }, w, PROJECT, ['s-9']).sameProject, false);
});

test('uncertain items block the verified record until resolved or deferred; verify_context then writes it', async () => {
  const wd = world({ items: [{ id: 'u1', title: 'migration ran?', state: 'uncertain', visibleTo: 'all' }] });
  const ports = fakePorts(wd);
  const r = await takeoverTask(ports, req());
  valid(r);
  assert.deepEqual([r.editGate.verifiedWritten, r.editGate.blockedBy], [false, ['u1']]);
  assert.match(r.briefing!.text, /\[UNCERTAIN \| recorded/);
  const v = { worktreePath: W.worktree, app: 'codex' as const, sessionId: 's-9', identity: agentIdentity() };
  const before = await verifyContext(ports, v);
  assert.deepEqual([before.verifiedWritten, before.blockedBy], [false, ['u1']]);
  assert.match(before.briefingDelta!.text, /Blocking the edit gate: u1/);
  wd.items[0].resolution = { kind: 'deferred', at: NOW };
  const after = await verifyContext(ports, v);
  assert.deepEqual([after.verifiedWritten, after.error], [true, null]);
  assert.equal(readVerified(verifiedFile(wd.paths, sessionKey('codex', 's-9')), 'codex', 's-9'), 'verified');
  const stranger = await verifyContext(ports, { ...v, app: 'claude', sessionId: 's-1' });
  assert.equal(stranger.error, 'no-lease');                              // only the lease holder can verify
  const unproven = await verifyContext(ports, { ...v, identity: { kind: 'unknown', proven: false, cwd: null, projectRoot: null } });
  assert.equal(unproven.error, 'worktree-unknown');                       // hidden, no data
});

test('review I3 (P5): conflicting or incomplete freshness blocks the verified record (takeover and verify_context)', async () => {
  const wd = world({ freshness: (o) => { o.treeVsSnapshot = { ok: true, value: ['src/unexplained.ts'] }; } });
  const ports = fakePorts(wd);
  const r = await takeoverTask(ports, req());
  assert.equal(r.freshness!.status, 'conflicting');
  assert.deepEqual([r.status, r.editGate.verifiedWritten, r.editGate.blockedBy], ['degraded', false, ['freshness-conflicting']]);
  const v = await verifyContext(ports, { worktreePath: W.worktree, app: 'codex', sessionId: 's-9', identity: agentIdentity() });
  assert.deepEqual([v.verifiedWritten, v.blockedBy], [false, ['freshness-conflicting']]);
  // Re-review N3: the delta names kinds and counts, never the paths behind them.
  assert.match(v.briefingDelta!.text, /tree-differs-from-snapshot: 1/);
  assert.match(v.briefingDelta!.text, /conflict: ledger-vs-tree/);
  assert.doesNotMatch(v.briefingDelta!.text, /unexplained\.ts/);
  const incomplete = world({ freshness: (o) => { o.newRecords = { ok: false, reason: 'source-unavailable' }; } });
  const r2 = await takeoverTask(fakePorts(incomplete), req());
  assert.deepEqual([r2.status, r2.editGate.blockedBy], ['degraded', ['freshness-incomplete']]);
});

test('review I1 (P7): an invalid result is never returned: content replaced by a notice, audited output-invalid', async () => {
  // A degraded briefing whose request text says "handoff complete" would contradict the incomplete handoff.
  const wd = world({ request: 'please mark the handoff complete', health: (c) => ({ ...healthyHealth(c.app, c.sessionId), socket: { ok: false, error: 'x' } }) });
  const r = await takeoverTask(fakePorts(wd), req());
  valid(r);
  assert.equal(r.status, 'degraded');
  assert.match(r.briefing!.text, /^AI Hub: DEGRADED handoff \(incomplete\) - the result failed validation/);
  assert.doesNotMatch(r.briefing!.text, /please mark/);
  assert.equal(wd.audits.at(-1)!.note, 'output-invalid');
  assert.ok(wd.audits.at(-1)!.items.every((i) => i.decision === 'none'));
});

test('each calling app sees only what policy allows it: released-to-claude content is withheld from codex, tainted from both', async () => {
  const items = [{ id: 'a', title: 'shared item', state: 'done' as const, visibleTo: 'all' as const },
    { id: 'b', title: 'released only to claude', state: 'done' as const, visibleTo: ['claude' as const] },
    { id: 'c', title: 'tainted prod output', state: 'done' as const, visibleTo: 'none' as const }];
  const forCodex = await takeoverTask(fakePorts(world({ items })), req('codex', 's-9'));
  const forClaude = await takeoverTask(fakePorts(world({ items, recent: { claude: ['s-3'] } })), req('claude', 's-3'));
  assert.match(forCodex.briefing!.text, /shared item/);
  assert.doesNotMatch(forCodex.briefing!.text, /released only to claude|tainted prod output/);
  assert.match(forCodex.briefing!.text, /\[withheld: provider-not-allowed\] \(ref item:b\)/);
  assert.match(forClaude.briefing!.text, /released only to claude/);
  assert.doesNotMatch(forClaude.briefing!.text, /tainted prod output/);
});

test('snapshot pin failure, a user caller (no session), or an audit failure → degraded, never complete', async () => {
  const pinFail = await takeoverTask(fakePorts(world({ pin: { ok: false, error: 'degraded-paused' } })), req());
  valid(pinFail);
  assert.deepEqual([pinFail.status, pinFail.snapshot.error], ['degraded', 'degraded-paused']);
  assert.match(pinFail.briefing!.text, /^AI Hub: DEGRADED handoff \(incomplete\)/);
  const cli = await takeoverTask(fakePorts(world()), { ...req('codex', null, userIdentity()), surface: 'cli' });
  valid(cli);
  assert.deepEqual([cli.status, cli.lease?.granted === false && cli.lease.reason], ['degraded', 'no-session']);
  const wd = world({ auditOk: false });
  const noAudit = await takeoverTask(fakePorts(wd), req());
  valid(noAudit);
  assert.equal(noAudit.status, 'degraded');
  assert.doesNotMatch(noAudit.briefing!.text, /exponential backoff/);    // content dropped without an audit record
  assert.equal(noAudit.auditId, null);
});

test('an unknown worktree is refused before anything is written', async () => {
  const wd = world();
  const r = await takeoverTask(fakePorts(wd), { ...req(), worktreePath: '/Users/fake/dev/nowhere' });
  valid(r);
  assert.deepEqual([r.status, r.refusedBecause], ['refused', 'worktree-unknown']);
  assert.equal(existsSync(leaseFile(wd.paths, W.worktreeId)), false);
});

test('ambiguous task → refused; Cursor caller → degraded (hook availability BLOCKED)', async () => {
  const amb = await takeoverTask(fakePorts(world({ task: { kind: 'ambiguous', candidates: 2 } })), req());
  valid(amb);
  assert.equal(amb.refusedBecause, 'ambiguous-task');
  const cur = await takeoverTask(fakePorts(world()), req('cursor', 'c-1'));
  valid(cur);
  assert.equal(cur.status, 'degraded');
  assert.ok(cur.health.failed.includes('hook-availability'));
});

test('two concurrent takeovers of one worktree are serialised: the second sees the first as the active holder', async () => {
  const wd = world({ recent: { codex: ['s-9'], claude: ['s-2'] } });
  const ports = fakePorts(wd);
  const [a, b] = await Promise.all([takeoverTask(ports, req('codex', 's-9')), takeoverTask(ports, req('claude', 's-2'))]);
  assert.equal(a.status, 'complete');
  assert.deepEqual([b.status, b.refusedBecause], ['refused', 'lease-held-by-active']);
});

test('edit gate enforcement is reported from policy; M9 never switches it', async () => {
  const r = await takeoverTask(fakePorts(world({ editGate: true })), req());
  assert.equal(r.editGate.enforcement, 'on');
});

test('the briefing respects maxBytes and moves overflow behind refs', async () => {
  const items = Array.from({ length: 400 }, (_, i) => ({ id: `n${i}`, title: `item ${i} ${'y'.repeat(100)}`, state: 'remaining' as const, visibleTo: 'all' as const }));
  const wd: FakeWorld = world({ items });
  const r = await takeoverTask(fakePorts(wd), req());
  assert.ok(r.briefing!.bytes <= 16_384);
  assert.equal(r.briefing!.truncated, true);
  assert.match(r.briefing!.text, /\[\+\d+ more: call takeover_task/);
  assert.equal(r.briefing!.refs.length, 401);
});

test('review I1: an audit failure leaves no verified record and no moved lease (takeover_task)', async () => {
  const wd = world({ auditOk: false });
  const r = await takeoverTask(fakePorts(wd), req());
  valid(r);
  assert.equal(r.status, 'degraded');
  assert.equal(r.editGate.verifiedWritten, false);
  assert.equal(existsSync(verifiedFile(wd.paths, sessionKey('codex', 's-9'))), false);
  assert.equal(readLeaseFile(leaseFile(wd.paths, W.worktreeId), W.worktreeId).kind, 'missing');
});

test('review I1: verify_context writes the verified record only after its audit record', async () => {
  const wd = world({ items: [{ id: 'u1', title: 'migration ran?', state: 'uncertain', visibleTo: 'all' }] });
  const ports = fakePorts(wd);
  await takeoverTask(ports, req());                                     // lease moves, verified blocked by u1
  wd.items[0].resolution = { kind: 'deferred', at: NOW };
  wd.auditOk = false;
  const v = await verifyContext(ports, { worktreePath: W.worktree, app: 'codex', sessionId: 's-9', identity: agentIdentity() });
  assert.equal(v.verifiedWritten, false);
  assert.equal(existsSync(verifiedFile(wd.paths, sessionKey('codex', 's-9'))), false);
});
