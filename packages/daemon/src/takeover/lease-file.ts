// packages/daemon/src/takeover/lease-file.ts — the only writer of `state/leases/<worktreeId>.json` (m2-formats.md §5,
// contracts/m9-takeover.md §5). M11 builds its LeaseService on this module and must not write lease files elsewhere.
// The hook (M2) only reads these files; its verdict rules are mirrored by `leaseVerdict`.
import { APPS, type App } from '../../../core/src/types.ts';
import type { InterruptReason, Lifecycle, LeaseHolder, LeaseResult, Result } from '../../../core/src/contracts/takeover.ts';
import { atomicWriteFile, readRegularFile } from './atomic.ts';

export interface LeaseV1 { v: 1; worktree: string; worktreeId: string; app: App; sessionId: string;
  acquiredAt: number; heartbeatAt: number; expiresAt: number }
export type LeaseRead = { kind: 'missing' } | { kind: 'invalid'; why: string } | { kind: 'ok'; lease: LeaseV1 };
export type LeaseVerdict = 'missing' | 'own' | 'expired' | 'idle' | 'held' | 'invalid';

export const LEASE_KEYS = ['v', 'worktree', 'worktreeId', 'app', 'sessionId', 'acquiredAt', 'heartbeatAt', 'expiresAt'] as const;
export const LEASE_MAX_BYTES = 64 * 1024;
export const DEFAULT_LEASE_TTL_MS = 3_600_000;
export const SEPARATE_WORKTREE_SUGGESTION = 'this worktree is in use by another active session; continue in a separate worktree';

export function parseLease(text: string): LeaseV1 | null {
  let x: unknown;
  try { x = JSON.parse(text); } catch { return null; }
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== LEASE_KEYS.length || !LEASE_KEYS.every((k) => keys.includes(k))) return null;   // strict
  const ints = ['acquiredAt', 'heartbeatAt', 'expiresAt'] as const;
  if (o.v !== 1 || typeof o.worktree !== 'string' || typeof o.worktreeId !== 'string' || !/^[0-9a-f]{64}$/.test(o.worktreeId)
    || typeof o.app !== 'string' || !(APPS as readonly string[]).includes(o.app) || typeof o.sessionId !== 'string'
    || o.sessionId === '' || !ints.every((k) => Number.isSafeInteger(o[k]))) return null;
  return o as unknown as LeaseV1;
}

export function serializeLease(l: LeaseV1): string {
  return JSON.stringify({ v: 1, worktree: l.worktree, worktreeId: l.worktreeId, app: l.app, sessionId: l.sessionId,
    acquiredAt: l.acquiredAt, heartbeatAt: l.heartbeatAt, expiresAt: l.expiresAt });
}

export function readLeaseFile(file: string, worktreeId: string): LeaseRead {
  const r = readRegularFile(file, LEASE_MAX_BYTES);
  if (r.kind === 'missing') return { kind: 'missing' };
  if (r.kind === 'error') return { kind: 'invalid', why: r.why };
  const lease = parseLease(r.text);
  if (lease === null) return { kind: 'invalid', why: 'not a valid lease v1' };
  if (lease.worktreeId !== worktreeId) return { kind: 'invalid', why: 'lease names another worktree' };
  return { kind: 'ok', lease };
}

/** Same rules as the M2 hook reader (m2-formats §5): missing → allow; own; expired; idle; else held. */
export function leaseVerdict(r: LeaseRead, who: { app: App; sessionId: string }, now: number, idleMs: number): LeaseVerdict {
  if (r.kind !== 'ok') return r.kind;
  const l = r.lease;
  if (l.app === who.app && l.sessionId === who.sessionId) return 'own';
  if (now >= l.expiresAt) return 'expired';
  if (now - l.heartbeatAt >= idleMs) return 'idle';
  return 'held';
}

export function writeLeaseFile(file: string, l: LeaseV1): Result<{ path: string }, 'io-error'> {
  try { atomicWriteFile(file, serializeLease(l)); return { ok: true, value: { path: file } }; } catch (e) {
    return { ok: false, error: 'io-error', detail: `lease write failed (${(e as NodeJS.ErrnoException).code ?? 'error'})` };
  }
}

const holderOf = (l: LeaseV1): LeaseHolder =>
  ({ app: l.app, sessionId: l.sessionId, acquiredAt: l.acquiredAt, heartbeatAt: l.heartbeatAt, expiresAt: l.expiresAt });

export interface TransferInput {
  file: string; worktree: string; worktreeId: string;
  to: { app: App; sessionId: string | null };
  now: number; idleMs: number; ttlMs: number;
  holderLifecycle: Lifecycle | null;      // M9.2 verdict for the current holder's session, when known
  holderInterrupt?: InterruptReason | null;
}

/** Transfer rules (contract §5, fix round 1 C1/I7): the holder's LIFECYCLE wins over the lease file's clock.
 *  - holder `active` (hook events within the idle window, M9.2) → refused, even if the heartbeat is idle or expired;
 *  - holder `interrupted` by `idle-timeout` (a silent long command looks the same as SIGKILL) → only via an `expired`
 *    lease (TTL after the last heartbeat); a `user` caller never moves a lease (no session), so there is no override;
 *  - holder `ended` / otherwise `interrupted` → transfer; holder `idle`/unknown → transfer only if the lease is idle,
 *    expired, missing or invalid (M2 verdicts). */
export function transferLeaseForTakeover(i: TransferInput): LeaseResult {
  const read = readLeaseFile(i.file, i.worktreeId);
  const previous = read.kind === 'ok' ? holderOf(read.lease) : null;
  if (i.to.sessionId === null || i.to.sessionId === '') {
    return { granted: false, reason: 'no-session', holder: previous, suggestion: 'call takeover_task from the agent session that will edit' };
  }
  const v = leaseVerdict(read, { app: i.to.app, sessionId: i.to.sessionId }, i.now, i.idleMs);
  const refuse = (): LeaseResult => ({ granted: false, reason: 'held-by-active', holder: previous, suggestion: SEPARATE_WORKTREE_SUGGESTION });
  let via: Extract<LeaseResult, { granted: true }>['via'];
  if (v === 'own' || v === 'missing' || v === 'invalid') via = v === 'invalid' ? 'invalid-replaced' : v;
  else if (i.holderLifecycle === 'active') return refuse();
  else if (i.holderLifecycle === 'interrupted' && i.holderInterrupt === 'idle-timeout') {
    if (v !== 'expired') return refuse();
    via = 'expired';
  } else if (i.holderLifecycle === 'ended') via = 'holder-ended';
  else if (i.holderLifecycle === 'interrupted') via = 'holder-interrupted';
  else if (v === 'held') return refuse();
  else via = v;                                          // 'idle' | 'expired' with no lifecycle evidence of activity
  const lease: LeaseV1 = { v: 1, worktree: i.worktree, worktreeId: i.worktreeId, app: i.to.app, sessionId: i.to.sessionId,
    acquiredAt: via === 'own' && read.kind === 'ok' ? read.lease.acquiredAt : i.now, heartbeatAt: i.now, expiresAt: i.now + i.ttlMs };
  const w = writeLeaseFile(i.file, lease);
  if (!w.ok) return { granted: false, reason: 'io-error', holder: previous, suggestion: null };
  return { granted: true, worktreeId: i.worktreeId, holder: holderOf(lease), previous, via };
}

/** Heartbeat writer (fix round 1 C1): the takeover component calls this when it ingests a hook event of the lease
 *  holder's own session, at most once per `minIntervalMs`; refreshes heartbeatAt and expiresAt (same single writer). */
export function refreshHeartbeat(file: string, worktreeId: string, who: { app: App; sessionId: string }, eventAt: number,
  now: number, ttlMs: number, minIntervalMs = 60_000): 'refreshed' | 'not-holder' | 'too-soon' | 'io-error' {
  const read = readLeaseFile(file, worktreeId);
  if (read.kind !== 'ok' || read.lease.app !== who.app || read.lease.sessionId !== who.sessionId) return 'not-holder';
  // M11 review C1 / impl-review I1: a RELEASED lease (release writes `expiresAt <= heartbeatAt`) is never revived by a
  // heartbeat, so a late event of an ended holder cannot block the next agent. Plain TTL expiry of a still-active holder
  // (no edit for over the TTL) IS revived by its next event, as before D15.
  if (read.lease.expiresAt <= read.lease.heartbeatAt) return 'not-holder';
  const at = Math.min(eventAt, now);
  if (at - read.lease.heartbeatAt < minIntervalMs) return 'too-soon';
  const w = writeLeaseFile(file, { ...read.lease, heartbeatAt: at, expiresAt: Math.max(read.lease.expiresAt, at + ttlMs) });
  return w.ok ? 'refreshed' : 'io-error';
}
