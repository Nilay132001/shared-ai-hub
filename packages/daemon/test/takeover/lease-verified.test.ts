// packages/daemon/test/takeover/lease-verified.test.ts — lease transfer through the M2 lease file (m2-formats §5) and the
// verified record the M2 edit gate reads (§7). Temp dirs under $TMPDIR/aihub-m9-*; nothing is deleted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  leaseVerdict, parseLease, readLeaseFile, refreshHeartbeat, serializeLease, transferLeaseForTakeover, type LeaseV1,
} from '../../src/takeover/lease-file.ts';
import { readVerified, serializeVerified, writeVerified } from '../../src/takeover/verified.ts';
import { hubPaths, leaseFile, verifiedFile } from '../../../core/src/paths.ts';
import { sessionKey } from '../../../core/src/ids.ts';

const W = 'a'.repeat(64);
const NOW = 1_700_000_000_000;
const IDLE = 900_000;
const home = () => mkdtempSync(join(tmpdir(), 'aihub-m9-'));
const lease = (o: Partial<LeaseV1> = {}): LeaseV1 => ({ v: 1, worktree: '/Users/fake/dev/lab-repo', worktreeId: W, app: 'claude',
  sessionId: 's-1', acquiredAt: NOW - 3_600_000, heartbeatAt: NOW - 60_000, expiresAt: NOW + 3_600_000, ...o });
const put = (file: string, text: string) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); };
const transfer = (file: string, over: Partial<Parameters<typeof transferLeaseForTakeover>[0]> = {}) =>
  transferLeaseForTakeover({ file, worktree: '/Users/fake/dev/lab-repo', worktreeId: W, to: { app: 'codex', sessionId: 's-9' },
    now: NOW, idleMs: IDLE, ttlMs: 3_600_000, holderLifecycle: null, ...over });

test('serialized lease has exactly the M2 keys in order and parses back', () => {
  const text = serializeLease(lease());
  assert.equal(text, '{"v":1,"worktree":"/Users/fake/dev/lab-repo","worktreeId":"' + W + '","app":"claude","sessionId":"s-1","acquiredAt":1699996400000,"heartbeatAt":1699999940000,"expiresAt":1700003600000}');
  assert.deepEqual(parseLease(text), lease());
  assert.equal(parseLease(text.replace('}', ',"extra":1}')), null);              // strict
  assert.equal(parseLease(text.replace('"v":1', '"v":2')), null);
});

test('verdicts mirror the M2 reader: missing, own, expired, idle, held, invalid', () => {
  const me = { app: 'codex' as const, sessionId: 's-9' };
  assert.equal(leaseVerdict({ kind: 'missing' }, me, NOW, IDLE), 'missing');
  assert.equal(leaseVerdict({ kind: 'ok', lease: lease({ app: 'codex', sessionId: 's-9' }) }, me, NOW, IDLE), 'own');
  assert.equal(leaseVerdict({ kind: 'ok', lease: lease({ expiresAt: NOW }) }, me, NOW, IDLE), 'expired');
  assert.equal(leaseVerdict({ kind: 'ok', lease: lease({ heartbeatAt: NOW - IDLE }) }, me, NOW, IDLE), 'idle');
  assert.equal(leaseVerdict({ kind: 'ok', lease: lease() }, me, NOW, IDLE), 'held');
  assert.equal(leaseVerdict({ kind: 'invalid', why: 'x' }, me, NOW, IDLE), 'invalid');
});

test('transfer from a missing, idle or expired lease writes a new 0600 lease for the caller', () => {
  for (const before of [null, lease({ heartbeatAt: NOW - IDLE }), lease({ expiresAt: NOW - 1 })]) {
    const p = hubPaths(home());
    const file = leaseFile(p, W);
    if (before) put(file, serializeLease(before));
    const r = transfer(file);
    assert.equal(r.granted, true);
    if (!r.granted) continue;
    assert.equal(r.via, before === null ? 'missing' : before.expiresAt < NOW ? 'expired' : 'idle');
    const now = readLeaseFile(file, W);
    assert.equal(now.kind, 'ok');
    if (now.kind === 'ok') assert.deepEqual([now.lease.app, now.lease.sessionId, now.lease.heartbeatAt, now.lease.expiresAt], ['codex', 's-9', NOW, NOW + 3_600_000]);
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(file, '..')).filter((n) => n.includes('.tmp-')), []);   // no temp left behind
  }
});

test('a lease held by an active session is never transferred; ended or interrupted holders release it', () => {
  const p = hubPaths(home());
  const file = leaseFile(p, W);
  put(file, serializeLease(lease()));
  const refused = transfer(file);
  assert.deepEqual(refused.granted ? null : [refused.reason, refused.holder?.app], ['held-by-active', 'claude']);
  assert.equal(readFileSync(file, 'utf8'), serializeLease(lease()));            // untouched
  for (const lc of ['ended', 'interrupted'] as const) {
    put(file, serializeLease(lease()));
    const r = transfer(file, { holderLifecycle: lc });
    assert.equal(r.granted && r.via, lc === 'ended' ? 'holder-ended' : 'holder-interrupted');
    assert.equal(r.granted && r.previous?.sessionId, 's-1');
  }
  put(file, serializeLease(lease()));
  assert.equal(transfer(file, { holderLifecycle: 'idle' }).granted, false);     // idle by lifecycle, but heartbeat is fresh
});

test('own lease keeps acquiredAt and refreshes heartbeat; invalid or foreign-worktree files are replaced', () => {
  const p = hubPaths(home());
  const file = leaseFile(p, W);
  put(file, serializeLease(lease({ app: 'codex', sessionId: 's-9', acquiredAt: NOW - 5 })));
  const own = transfer(file);
  assert.equal(own.granted && own.via, 'own');
  assert.equal(own.granted && own.holder.acquiredAt, NOW - 5);
  put(file, '{oops');
  assert.equal((transfer(file) as { via?: string }).via, 'invalid-replaced');
  put(file, serializeLease(lease({ worktreeId: 'b'.repeat(64) })));
  assert.equal((transfer(file) as { via?: string }).via, 'invalid-replaced');
});

test('no session id → the lease does not move; a symlinked lease file is invalid (never followed)', () => {
  const p = hubPaths(home());
  const file = leaseFile(p, W);
  const r = transfer(file, { to: { app: 'codex', sessionId: null } });
  assert.equal(!r.granted && r.reason, 'no-session');
  mkdirSync(join(file, '..'), { recursive: true });
  const target = join(p.home, 'elsewhere.json');
  writeFileSync(target, serializeLease(lease()));
  symlinkSync(target, file);
  assert.equal(readLeaseFile(file, W).kind, 'invalid');
});

test('verified record: exact M2 §7 bytes, written only for a session id, read back by the gate mirror', () => {
  const p = hubPaths(home());
  const file = verifiedFile(p, sessionKey('claude', 's-1'));
  assert.equal(readVerified(file, 'claude', 's-1'), 'unverified');
  assert.equal(writeVerified(file, { app: 'claude', sessionId: '', at: NOW, via: 'takeover_task' }).ok, false);
  assert.equal(writeVerified(file, { app: 'claude', sessionId: 's-1', at: NOW, via: 'takeover_task' }).ok, true);
  assert.equal(readFileSync(file, 'utf8'), '{"v":1,"app":"claude","sessionId":"s-1","at":1700000000000,"via":"takeover_task"}');
  assert.equal(serializeVerified({ app: 'codex', sessionId: 's', at: 1, via: 'verify_context' }), '{"v":1,"app":"codex","sessionId":"s","at":1,"via":"verify_context"}');
  assert.equal(readVerified(file, 'claude', 's-1'), 'verified');
  assert.equal(readVerified(file, 'codex', 's-1'), 'unverified');
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
});

test('review C1: the holder lifecycle wins — active holder refused on idle and expired leases; idle-timeout only via expiry', () => {
  const p = hubPaths(home());
  const file = leaseFile(p, W);
  for (const l of [lease({ heartbeatAt: NOW - IDLE }), lease({ expiresAt: NOW - 1 })]) {
    put(file, serializeLease(l));
    const r = transfer(file, { holderLifecycle: 'active' });
    assert.equal(!r.granted && r.reason, 'held-by-active');
  }
  put(file, serializeLease(lease({ heartbeatAt: NOW - IDLE })));
  assert.equal(transfer(file, { holderLifecycle: 'interrupted', holderInterrupt: 'idle-timeout' }).granted, false);
  put(file, serializeLease(lease({ expiresAt: NOW - 1 })));
  const ok = transfer(file, { holderLifecycle: 'interrupted', holderInterrupt: 'idle-timeout' });
  assert.equal(ok.granted && ok.via, 'expired');
  put(file, serializeLease(lease({ heartbeatAt: NOW - IDLE })));
  assert.equal((transfer(file, { holderLifecycle: null }) as { via?: string }).via, 'idle');   // no evidence of activity
});

test('review C1: the holder\'s own hook events refresh the heartbeat (≤ 1/min); other sessions never do', () => {
  const p = hubPaths(home());
  const file = leaseFile(p, W);
  put(file, serializeLease(lease({ heartbeatAt: NOW - 120_000, expiresAt: NOW + 1_000 })));
  assert.equal(refreshHeartbeat(file, W, { app: 'codex', sessionId: 's-9' }, NOW, NOW, 3_600_000), 'not-holder');
  assert.equal(refreshHeartbeat(file, W, { app: 'claude', sessionId: 's-1' }, NOW - 1_000, NOW, 3_600_000), 'refreshed');
  const r = readLeaseFile(file, W);
  assert.ok(r.kind === 'ok' && r.lease.heartbeatAt === NOW - 1_000 && r.lease.expiresAt === NOW - 1_000 + 3_600_000);
  assert.equal(refreshHeartbeat(file, W, { app: 'claude', sessionId: 's-1' }, NOW, NOW, 3_600_000), 'too-soon');
  assert.equal(leaseVerdict(readLeaseFile(file, W), { app: 'codex', sessionId: 's-9' }, NOW, IDLE), 'held');
});

test('review I1: active holder, lease past TTL, non-edit event → the heartbeat revives it; a released lease stays dead', () => {
  const p = hubPaths(home());
  const file = leaseFile(p, W);
  // plain TTL expiry: expiresAt > heartbeatAt, but now is past expiresAt (holder read for over an hour)
  put(file, serializeLease(lease({ heartbeatAt: NOW - 3_700_000, expiresAt: NOW - 100_000 })));
  assert.equal(refreshHeartbeat(file, W, { app: 'claude', sessionId: 's-1' }, NOW, NOW, 3_600_000), 'refreshed');
  const r = readLeaseFile(file, W);
  assert.ok(r.kind === 'ok' && r.lease.heartbeatAt === NOW && r.lease.expiresAt === NOW + 3_600_000);
  // released (release writes expiresAt = now >= heartbeatAt): never revived
  put(file, serializeLease(lease({ heartbeatAt: NOW - 120_000, expiresAt: NOW - 120_000 })));
  assert.equal(refreshHeartbeat(file, W, { app: 'claude', sessionId: 's-1' }, NOW, NOW, 3_600_000), 'not-holder');
  put(file, serializeLease(lease({ heartbeatAt: NOW - 120_000, expiresAt: NOW - 150_000 })));
  assert.equal(refreshHeartbeat(file, W, { app: 'claude', sessionId: 's-1' }, NOW, NOW, 3_600_000), 'not-holder');
});
