// packages/daemon/src/worktree/lease.ts — M11's LeaseService, built on M9's lease module (m9-takeover.md v4 §5, merged
// (merged, main @bc1ca50) — re-synced in fix round 2, R-M11-I1; originally against v2 §5:
// `packages/daemon/src/takeover/lease-file.ts` is the ONLY writer of `state/leases/<worktreeId>.json`; fix round 1,
// M11-I2). Every read, verdict and write here goes through that module; results use M9's `LeaseResult`
// (reasons `held-by-active | no-session | io-error`, `via`). M9 owns `takeover_task`'s transfer; M11 adds:
// - acquire on SessionStart and on `request_lease`;
// - acquire-on-edit (M11-I1): an edit event from a session that does not hold the lease takes it when the lease is
//   missing / expired / idle / invalid or its holder ended / was interrupted, so a second agent cannot keep editing a
//   worktree whose lease nobody holds; an edit by the holder refreshes the heartbeat;
// - heartbeat, release (writes an expired lease; never deletes the file), expire (lists expired ids).
// Transfer rules are M9 v4's: the holder's LIFECYCLE wins over the file's clock — an `active` holder is never displaced
// (even with an idle heartbeat or an expired lease); `interrupted` by `idle-timeout` only via an expired lease; `ended` /
// other `interrupted` → transfer; no lifecycle evidence → the M2 verdict (idle/expired transfer, held refused).
// Heartbeats go through M9's `refreshHeartbeat` (holder's own session only, ≤ 1/min).
import { hubPaths, leaseFile } from '../../../core/src/paths.ts';
import type { App } from '../../../core/src/types.ts';
import type { InterruptReason, Lifecycle, LeaseResult } from '../../../core/src/contracts/takeover.ts';
import {
  DEFAULT_LEASE_TTL_MS, leaseVerdict, readLeaseFile, refreshHeartbeat, SEPARATE_WORKTREE_SUGGESTION, transferLeaseForTakeover,
  writeLeaseFile, type LeaseRead, type LeaseV1,
} from '../takeover/lease-file.ts';
import { readdirSync } from 'node:fs';

export interface SessionRef { app: App; sessionId: string }

/** The M2 hook's deny line (m2-formats §5, Swift `Lease.denyMessage`). */
export const denyMessage = (holder: App): string => `AI Hub: this worktree is in use by ${holder}; continue in a separate worktree.`;

export interface LeaseDeps {
  hubHome: string; idleMs: number; ttlMs?: number; now: () => number;
  /** M9.2 session verdict of a session (lifecycle + interrupt reason); null = no lifecycle evidence. */
  holderState(ref: SessionRef): { lifecycle: Lifecycle; interrupt: InterruptReason | null } | null;
  suggest(worktreeId: string, requester: App): string | null; // 11.2 native-command text (parallel.ts)
  mirror?(worktreeId: string, lease: LeaseV1): void;         // M3 `leases` row, written after the rename
}

export class LeaseService {
  private readonly d: LeaseDeps;
  constructor(d: LeaseDeps) { this.d = d; }

  file(w: string): string { return leaseFile(hubPaths(this.d.hubHome), w); }
  read(w: string): LeaseRead { return readLeaseFile(this.file(w), w); }
  private ttl(): number { return this.d.ttlMs ?? DEFAULT_LEASE_TTL_MS; }

  private afterWrite(w: string): void {
    const r = this.read(w);
    if (r.kind === 'ok') this.d.mirror?.(w, r.lease);
  }

  /** Grants unless held by an active session. `worktree` is the canonical root (callers resolve it; unknown → not-found). */
  acquire(w: string, worktree: string, s: SessionRef, _why: 'session-start' | 'request_lease' | 'edit'): LeaseResult {
    const cur = this.read(w);
    const st = cur.kind === 'ok' ? this.d.holderState({ app: cur.lease.app, sessionId: cur.lease.sessionId }) : null;
    // Coordinator ruling (impl-review I1): a holder that is alive (M9.2 `active` or `idle`, i.e. no SessionEnd and no
    // interruption evidence) is never displaced, even when its lease file is idle or past TTL. Only positive evidence
    // the holder is gone (`ended`, `interrupted`) lets the lease move.
    const lifecycle = st?.lifecycle === 'idle' ? 'active' : st?.lifecycle ?? null;
    const r = transferLeaseForTakeover({ file: this.file(w), worktree, worktreeId: w, to: s, now: this.d.now(),
      idleMs: this.d.idleMs, ttlMs: this.ttl(), holderLifecycle: lifecycle, holderInterrupt: st?.interrupt ?? null });
    if (r.granted) { this.afterWrite(w); return r; }
    if (r.reason === 'held-by-active') {
      const native = this.d.suggest(w, s.app);
      return { ...r, suggestion: native === null ? SEPARATE_WORKTREE_SUGGESTION : `${SEPARATE_WORKTREE_SUGGESTION}: ${native}` };
    }
    return r;
  }

  /** M11-I1: called for every ingested edit event (and PreToolUse of an edit tool) of session `s`. */
  onEdit(w: string, worktree: string, s: SessionRef): LeaseResult {
    const cur = this.read(w);
    // own and not expired → heartbeat; an expired own lease is re-acquired (M9 never revives it, review C1)
    if (leaseVerdict(cur, s, this.d.now(), this.d.idleMs) === 'own' && cur.kind === 'ok' && this.d.now() < cur.lease.expiresAt) {
      this.heartbeat(w, s);
      const l = (this.read(w) as { kind: 'ok'; lease: LeaseV1 }).lease;
      const holder = { app: l.app, sessionId: l.sessionId, acquiredAt: l.acquiredAt, heartbeatAt: l.heartbeatAt, expiresAt: l.expiresAt };
      return { granted: true, worktreeId: w, holder, previous: null, via: 'own' };
    }
    return this.acquire(w, worktree, s, 'edit');
  }

  /** Holder heartbeat through M9's `refreshHeartbeat` (holder's own session only, at most once per minute). */
  heartbeat(w: string, s: SessionRef, eventAt: number = this.d.now()): 'refreshed' | 'not-holder' | 'too-soon' | 'io-error' {
    const r = refreshHeartbeat(this.file(w), w, s, eventAt, this.d.now(), this.ttl());
    if (r === 'refreshed') this.afterWrite(w);
    return r;
  }

  /** Releases the caller's own lease by writing it expired (the file stays). The release marker is
   *  `expiresAt <= heartbeatAt` (both = now), which `refreshHeartbeat` never revives (impl-review I1). */
  release(w: string, s: SessionRef, _why: 'session-end' | 'interrupted' | 'user'): void {
    const r = this.read(w);
    if (r.kind !== 'ok' || r.lease.app !== s.app || r.lease.sessionId !== s.sessionId) return;
    const now = this.d.now();
    if (writeLeaseFile(this.file(w), { ...r.lease, heartbeatAt: now, expiresAt: now }).ok) this.afterWrite(w);
  }

  private lastKeepAlive = -Infinity;

  /** Coordinator ruling (impl-review I1): keeps the lease FILE fresh (heartbeat + TTL) for every holder that is still
   *  alive (M9.2 `active`/`idle`) even with no hook events, so the M2 hook's file-clock verdict stays `held`. Released
   *  leases (`expiresAt <= heartbeatAt`) and holders that ended or were interrupted are left to lapse. Runs at most
   *  every `everyMs`; each lease is refreshed at most once a minute (`refreshHeartbeat`). Returns refreshed ids. */
  keepAlive(everyMs = 30_000): string[] {
    const now = this.d.now();
    if (now - this.lastKeepAlive < everyMs) return [];
    this.lastKeepAlive = now;
    let names: string[];
    try { names = readdirSync(hubPaths(this.d.hubHome).leases); } catch { return []; }
    const out: string[] = [];
    for (const n of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(n)) continue;
      const w = n.slice(0, 64);
      const r = this.read(w);
      if (r.kind !== 'ok' || r.lease.expiresAt <= r.lease.heartbeatAt) continue;
      const s = { app: r.lease.app, sessionId: r.lease.sessionId };
      const st = this.d.holderState(s);
      if (st === null || (st.lifecycle !== 'active' && st.lifecycle !== 'idle')) continue;
      if (this.heartbeat(w, s, now) === 'refreshed') out.push(w);
    }
    return out;
  }

  /** Worktree ids whose lease is expired at `now` (interfaces §8 `expire`); writes nothing. */
  expire(now: number): string[] {
    let names: string[];
    try { names = readdirSync(hubPaths(this.d.hubHome).leases); } catch { return []; }
    return names.filter((n) => /^[0-9a-f]{64}\.json$/.test(n)).map((n) => n.slice(0, 64))
      .filter((w) => { const r = this.read(w); return r.kind === 'ok' && now >= r.lease.expiresAt; }).sort();
  }
}
