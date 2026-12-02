// packages/daemon/src/takeover/takeover.ts — Task 9.5 (+ 9.6 verified record): `takeover_task` and `verify_context`
// (spec §6; contracts/m9-takeover.md §4–§6, draft v3). Fixed order: caller check (project, trust) → health probes →
// task → freshness → recovery → health verdict → lease transfer → snapshot pin → verified record → briefing →
// validation → audit (before return) → handoff log.
// `complete` only if health is ok AND freshness ran fully AND the lease moved AND a snapshot was pinned AND the result
// validates AND the audit was written; anything else is `degraded` (or `refused`), and the briefing starts with it.
import { realpathSync } from 'node:fs';
import {
  DEGRADED_PREFIX, validateTakeoverResult, type CallerIdentityInput, type CallerTrust, type FreshnessResultV1, type HealthReportV1,
  type LeaseResult, type RecoveryReportV1, type RefusedBecause, type TakeoverRequest, type TakeoverResultV1, type TakeoverStatus,
  type VerifyResultV1,
} from '../../../core/src/contracts/takeover.ts';
import type { App } from '../../../core/src/types.ts';
import { composeBriefing, bytes, cutUtf8, type BriefingModel } from './briefing.ts';
import { checkFreshness, type FreshnessObserved } from './freshness.ts';
import { evaluateHealth, HEALTH_DEFAULTS, type HealthInputs } from './health.ts';
import { readLeaseFile, transferLeaseForTakeover } from './lease-file.ts';
import type { Caller, HandoffRow, TakeoverPorts, TaskRef, WorktreeRef } from './ports.ts';
import { buildRecovery } from './recovery.ts';
import { writeVerified } from './verified.ts';

const locks = new Map<string, Promise<unknown>>();
/** Takeovers of one worktree run one at a time (the daemon is the single lease writer). */
export function withWorktreeLock<T>(worktreeId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(worktreeId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => {});
  locks.set(worktreeId, settled);
  void settled.then(() => { if (locks.get(worktreeId) === settled) locks.delete(worktreeId); });
  return next;
}

const failAll = (error: string): HealthInputs['hooks'] => ({ ok: false, error });
function probeFailureInputs(w: WorktreeRef | null, caller: Caller, error: string): HealthInputs {
  const e = failAll(error) as never;
  return { app: caller.app, worktreeId: w?.worktreeId ?? '', sessionId: caller.sessionId, hooks: e, socket: e, mcp: { available: false },
    packet: e, priorContext: e, pendingSince: e, head: e, freshness: null, isolation: e };
}
const NOT_RUN = { ok: false as const, reason: 'source-unavailable' as const };
const unavailableObservation = (caller: Caller): FreshnessObserved => ({
  caller, head: NOT_RUN, branch: NOT_RUN, dirty: null, headDescendsFromBaseline: null, treeVsSnapshot: NOT_RUN,
  filesSinceLedger: NOT_RUN, newRecords: NOT_RUN, lease: NOT_RUN, leaseIdleMs: 0,
});

function inside(root: string, p: string | null): boolean {
  if (p === null) return false;
  let real = p;
  try { real = realpathSync.native(p); } catch { return false; }
  return real === root || real.startsWith(`${root}/`);
}

export interface TrustDecision { sameProject: boolean; trust: CallerTrust; sessionId: string | null; projectRoot: string | null; why: string }
/** Contract §4a (fix round 1, C2/C3). Nothing claimed widens access:
 *  - the caller's project is DERIVED (M10 v3 §1); it must be the worktree's project (or, for an unknown project, the
 *    derived cwd must be inside the worktree), else the worktree is hidden (`worktree-unknown`, no data);
 *  - `agent` needs a proven agent whose own process cwd is inside THIS worktree and whose claimed session is the ONLY
 *    non-ended session of that app with a hook event here within `hookFreshMs`; else `unknown` (no lease, no verified);
 *  - `user` needs a proven human; it never moves a lease (no session). */
export function decideTrust(id: CallerIdentityInput | undefined, to: { app: App; sessionId: string | null }, w: WorktreeRef,
  projectRoot: string | null, recent: string[]): TrustDecision {
  if (!id || !id.proven || id.kind === 'unknown') return { sameProject: false, trust: 'unknown', sessionId: null, projectRoot: null, why: 'identity-unproven' };
  const sameProject = (projectRoot !== null && id.projectRoot === projectRoot) || (projectRoot === null && inside(w.worktree, id.cwd));
  if (!sameProject) return { sameProject: false, trust: 'unknown', sessionId: null, projectRoot: id.projectRoot, why: 'other-project' };
  if (id.kind === 'user') return { sameProject, trust: 'user', sessionId: null, projectRoot: id.projectRoot, why: 'proven-user' };
  if (!inside(w.worktree, id.cwd)) return { sameProject, trust: 'unknown', sessionId: null, projectRoot: id.projectRoot, why: 'cwd-not-in-worktree' };
  if (to.sessionId === null || recent.length !== 1 || recent[0] !== to.sessionId) {
    return { sameProject, trust: 'unknown', sessionId: null, projectRoot: id.projectRoot,
      why: recent.length > 1 ? 'session-ambiguous' : 'session-not-proven' };
  }
  return { sameProject, trust: 'agent', sessionId: to.sessionId, projectRoot: id.projectRoot, why: 'proven-agent-session' };
}

/** Freshness that blocks the verified record (review I3): conflicting, or a check not run for any reason other than
 *  "no baseline" (a first takeover has nothing to verify against and must not deadlock the edit gate).
 *  Known limit (impl review M6): "no baseline" is also what a check reports when its baseline was lost later (e.g.
 *  the handoff snapshot row was pruned), so such a check does not block either; left as is until M6 says whether a
 *  pinned handoff snapshot can be pruned while its task is open. */
export function freshnessBlockers(f: FreshnessResultV1): string[] {
  if (f.status === 'conflicting') return ['freshness-conflicting'];
  return f.checksNotRun.some((c) => c.reason !== 'no-baseline') ? ['freshness-incomplete'] : [];
}

const hiddenWorktree = <E>(ports: TakeoverPorts<E>, caller: Caller) => finish(ports, null, caller, null, { status: 'refused',
  refusedBecause: 'worktree-unknown', health: evaluateHealth(probeFailureInputs(null, caller, 'worktree unknown'), ports.now()),
  freshness: null, recovery: null, lease: null, snapshot: { pinned: null, error: null }, model: null, verifiedWritten: false, blockedBy: [], fromHolder: null });

export async function takeoverTask<E>(ports: TakeoverPorts<E>, req: TakeoverRequest): Promise<TakeoverResultV1> {
  const claimed: Caller = { app: req.to.app, sessionId: null, surface: req.surface, trust: 'unknown', projectRoot: null };
  const w = ports.resolveWorktree(req.worktreePath);
  if (w === null) return hiddenWorktree(ports, claimed);
  const project = ports.project(w);
  const freshMs = ports.config.hookFreshMs ?? HEALTH_DEFAULTS.hookFreshMs;
  const t = decideTrust(req.identity, req.to, w, project.root, ports.recentSessions(w, req.to.app, ports.now() - freshMs));
  if (!t.sameProject) return hiddenWorktree(ports, claimed);   // same answer as a non-existent worktree: no oracle
  const eff: Caller = { app: req.to.app, sessionId: t.sessionId, surface: req.surface, trust: t.trust, projectRoot: t.projectRoot };
  return withWorktreeLock(w.worktreeId, async () => {
    const hi = await ports.healthInputs(w, eff).catch((e: Error) => probeFailureInputs(w, eff, e.message));
    const taskLookup = await ports.resolveTask(w).catch(() => ({ kind: 'none' as const }));
    const task: TaskRef | null = taskLookup.kind === 'resolved' ? taskLookup.task : null;
    const now = ports.now();
    const fin = await ports.freshnessInputs(w, task, eff).catch(() => ({ baseline: null, observed: unavailableObservation(eff) }));
    const freshness = checkFreshness(fin.baseline, fin.observed, now);
    const recovery = buildRecovery(await ports.recoveryInput(w, task));
    const health = evaluateHealth({ ...hi, freshness }, now);
    const blockers = [...recovery.unresolvedUncertain, ...freshnessBlockers(freshness)];
    const base = { health, freshness, recovery, snapshot: { pinned: null as string | null, error: null as string | null },
      verifiedWritten: false, blockedBy: blockers, model: null as BriefingModel | null, lease: null as LeaseResult | null,
      fromHolder: null as { app: App; sessionId: string } | null };
    if (taskLookup.kind === 'ambiguous') return finish(ports, w, eff, task, { ...base, status: 'refused', refusedBecause: 'ambiguous-task' });

    // Review I1: audit first. No audit record of the attempt → the lease does not move and nothing is verified.
    const intent = ports.audit({ operation: 'takeover_task', caller: eff, worktreeId: w.worktreeId, items: [], bytes: 0, note: null });
    if (!intent.ok) {
      return finish(ports, w, eff, task, { ...base, snapshot: { pinned: null, error: 'lease not transferred (audit unavailable)' },
        status: null, refusedBecause: null });
    }

    // Lease: the holder's lifecycle (M9.2) wins over the lease file's clock (fix round 1 C1, I7).
    const leaseFile = ports.leaseFile(w);
    const current = readLeaseFile(leaseFile, w.worktreeId);
    const holder = current.kind === 'ok' ? current.lease : null;
    const hv = holder === null ? null : recovery.sessions.find((s) => s.app === holder.app && s.sessionId === holder.sessionId)?.verdict ?? null;
    const lease = transferLeaseForTakeover({ file: leaseFile, worktree: w.worktree, worktreeId: w.worktreeId,
      to: { app: eff.app, sessionId: eff.sessionId }, now, idleMs: ports.config.leaseIdleMs, ttlMs: ports.config.leaseTtlMs,
      holderLifecycle: hv?.lifecycle ?? null, holderInterrupt: hv?.interrupt ?? null });
    const fromHolder = holder === null ? null : { app: holder.app, sessionId: holder.sessionId };
    if (!lease.granted && lease.reason === 'held-by-active') {
      return finish(ports, w, eff, task, { ...base, lease, fromHolder, status: 'refused', refusedBecause: 'lease-held-by-active' });
    }
    if (lease.granted) { try { ports.mirrorLease(w, lease); } catch { /* the file is authoritative */ } }

    // Snapshot pin (M6, reason 'handoff'), only once the lease moved.
    const snapshot = { pinned: null as string | null, error: null as string | null };
    if (lease.granted) {
      const s = await ports.pinSnapshot(w, eff, ports.config.snapshotDeadlineMs).catch((e: Error) => ({ ok: false as const, error: e.message }));
      if (s.ok) snapshot.pinned = s.id; else snapshot.error = s.error;
    } else snapshot.error = 'lease not transferred';

    // Verified record (edit gate): proven agent session, the lease, nothing unresolved, freshness not blocking.
    // Review I1: it is written by `finish` only after the final audit record succeeded.
    const sid = eff.sessionId;
    const writeV = lease.granted && eff.trust === 'agent' && sid && blockers.length === 0
      ? () => writeVerified(ports.verifiedFile(eff.app, sid), { app: eff.app, sessionId: sid, at: now, via: 'takeover_task' }).ok
      : undefined;
    const model = await ports.briefingModel(w, task, recovery, freshness, eff);
    return finish(ports, w, eff, task, { ...base, lease, fromHolder, snapshot, verifiedWritten: writeV !== undefined, writeVerified: writeV,
      model, status: null, refusedBecause: null });
  });
}

interface Outcome {
  status: TakeoverStatus | null; refusedBecause: RefusedBecause | null; health: HealthReportV1;
  freshness: FreshnessResultV1 | null; recovery: RecoveryReportV1 | null; lease: LeaseResult | null;
  snapshot: { pinned: string | null; error: string | null }; model: BriefingModel | null;
  verifiedWritten: boolean; blockedBy: string[]; fromHolder: { app: App; sessionId: string } | null;
  /** Writes the verified record; called only after the audit record succeeded (review I1). */
  writeVerified?: () => boolean;
}

function finish<E>(ports: TakeoverPorts<E>, w: WorktreeRef | null, caller: Caller, task: TaskRef | null, o: Outcome): TakeoverResultV1 {
  let status: TakeoverStatus = o.status ?? (o.health.overall === 'ok' && o.freshness !== null && o.freshness.status !== 'conflicting'
    && o.freshness.checksNotRun.length === 0 && o.lease?.granted === true && o.snapshot.pinned !== null ? 'complete' : 'degraded');
  const maxBytes = ports.config.maxBytes;
  const model: BriefingModel = o.model ?? { worktree: w?.worktree ?? '(unknown worktree)', branch: null, head: null, task: null,
    health: null, freshness: null, request: null, plan: [], items: [], decisions: [], changes: [], tests: null, questions: [],
    lease: null, isolation: null, sources: [] };
  const isolation = w === null ? 'hooks-only (not isolated)' : ports.isolation(w);
  let briefing = composeBriefing({ ...model, health: o.health, freshness: w === null ? null : o.freshness, lease: o.lease,
    isolation: model.isolation ?? isolation }, { maxBytes, status });
  let items = status === 'refused' ? [] : [model.request, ...model.plan, ...model.items, ...model.decisions, ...model.changes,
    model.tests, ...model.questions, ...model.sources].filter((e) => e !== null).map((e) => ({ ref: e!.ref,
    decision: e!.access === 'content' ? 'content' as const : e!.access === 'metadata' ? 'metadata-only' as const : 'none' as const }));
  const notice = (why: string) => {
    const text = cutUtf8(`${DEGRADED_PREFIX} - ${why}; no briefing content was released`, maxBytes);
    return { text, bytes: bytes(text), sections: ['health' as const], refs: [] as string[], truncated: false, overflow: [] };
  };
  const build = (auditId: string | null): TakeoverResultV1 => ({
    v: 1, status, handoff: status === 'complete' ? 'complete' : 'incomplete', refusedBecause: o.refusedBecause,
    health: o.health, freshness: o.freshness, recovery: o.recovery,
    briefing: { text: briefing.text, bytes: briefing.bytes, sections: briefing.sections, refs: briefing.refs, truncated: briefing.truncated },
    lease: o.lease, snapshot: o.snapshot,
    editGate: { enforcement: ports.editGateEnforced() ? 'on' : 'off', verifiedWritten: o.verifiedWritten, blockedBy: o.blockedBy },
    isolation, handoffId: '', auditId,
  });
  // Review I1: the validator runs on the production path. An invalid result is never returned as is.
  let note: 'handoff-complete' | 'handoff-incomplete' | 'output-invalid' = status === 'complete' ? 'handoff-complete' : 'handoff-incomplete';
  const pre = validateTakeoverResult(build('pending'));
  if (!pre.ok) {
    if (status === 'complete') status = 'degraded';
    briefing = notice(`the result failed validation (${pre.detail})`);
    items = items.map((i) => ({ ...i, decision: 'none' as const }));
    note = 'output-invalid';
  }
  const audit = ports.audit({ operation: 'takeover_task', caller, worktreeId: w?.worktreeId ?? '', items, bytes: briefing.bytes, note });
  let auditId: string | null = null;
  if (audit.ok) {
    auditId = audit.id;
    if (o.writeVerified && !o.writeVerified()) o = { ...o, verifiedWritten: false };
  } else {
    o = { ...o, verifiedWritten: false };
    // M5 rule: no audit record → no content leaves. Replace the briefing by a fixed, content-free notice.
    if (status === 'complete') status = 'degraded';
    briefing = notice(`the audit record could not be written (${audit.error})`);
  }
  const result = { ...build(auditId), handoffId: ports.newId() };
  const row: HandoffRow = { id: result.handoffId, at: ports.now(), worktreeId: w?.worktreeId ?? '', taskId: task?.id ?? null, to: caller,
    from: o.fromHolder, status: result.status, handoff: result.handoff, failedChecks: o.health.failed, auditId };
  if (w !== null) { try { ports.logHandoff(row); } catch { /* the audit record already holds the outcome */ } }
  return result;
}

/** verify_context (M10 row 2): re-runs health, freshness and recovery and writes the verified record only for a proven
 *  agent session that holds the lease, with nothing unresolved and freshness not blocking (review I3). It never
 *  satisfies a stale-file deny: the agent must re-read the file (interfaces Q16). */
export async function verifyContext<E>(ports: TakeoverPorts<E>,
  req: { worktreePath: string; app: App; sessionId: string | null; identity?: CallerIdentityInput }): Promise<VerifyResultV1> {
  const empty: VerifyResultV1 = { v: 1, freshness: null, health: null, verifiedWritten: false, blockedBy: [], briefingDelta: null, error: 'worktree-unknown' };
  const w = ports.resolveWorktree(req.worktreePath);
  if (w === null) return empty;
  const freshMs = ports.config.hookFreshMs ?? HEALTH_DEFAULTS.hookFreshMs;
  const t = decideTrust(req.identity, { app: req.app, sessionId: req.sessionId }, w, ports.project(w).root,
    ports.recentSessions(w, req.app, ports.now() - freshMs));
  if (!t.sameProject) return empty;
  const caller: Caller = { app: req.app, sessionId: t.sessionId, surface: 'mcp', trust: t.trust, projectRoot: t.projectRoot };
  return withWorktreeLock(w.worktreeId, () => verifyLocked(ports, w, req.app, caller));      // review M4
}

async function verifyLocked<E>(ports: TakeoverPorts<E>, w: WorktreeRef, app: App, caller: Caller): Promise<VerifyResultV1> {
  const req = { app };
  const hi = await ports.healthInputs(w, caller).catch((e: Error) => probeFailureInputs(w, caller, e.message));
  const taskLookup = await ports.resolveTask(w).catch(() => ({ kind: 'none' as const }));
  const task = taskLookup.kind === 'resolved' ? taskLookup.task : null;
  const now = ports.now();
  const fin = await ports.freshnessInputs(w, task, caller).catch(() => ({ baseline: null, observed: unavailableObservation(caller) }));
  const freshness = checkFreshness(fin.baseline, fin.observed, now);
  const health = evaluateHealth({ ...hi, freshness }, now);
  const recovery = buildRecovery(await ports.recoveryInput(w, task));
  const blockers = [...recovery.unresolvedUncertain, ...freshnessBlockers(freshness)];
  // Re-review N3: the delta carries counts, change KINDS, conflict kinds and item ids only — no paths, no titles, no
  // text — so it needs no per-entry access decision (M10 still audits the row as content).
  const delta = (): VerifyResultV1['briefingDelta'] => {
    const byKind = new Map<string, number>();
    for (const c of freshness.changes) byKind.set(c.kind, (byKind.get(c.kind) ?? 0) + c.count);
    const lines = [`Since the last verified point: freshness ${freshness.status}, ${freshness.changes.length} change group(s), ${freshness.conflicts.length} conflict(s).`,
      ...[...byKind].map(([k, n]) => `- ${k}: ${n}`),
      ...freshness.conflicts.map((c) => `- conflict: ${c.kind}`),
      ...(blockers.length ? [`Blocking the edit gate: ${blockers.join(', ')} (resolve or defer items, re-read changed files, then verify again).`] : [])];
    const text = cutUtf8(lines.join('\n'), 4096);
    return { text, bytes: bytes(text), refs: recovery.unresolvedUncertain.map((i) => `item:${i}`) };
  };
  const out = (verifiedWritten: boolean, error: VerifyResultV1['error']): VerifyResultV1 =>
    ({ v: 1, freshness, health, verifiedWritten, blockedBy: blockers, briefingDelta: error === 'identity-unproven' ? null : delta(), error });
  if (caller.trust !== 'agent' || caller.sessionId === null) return out(false, 'identity-unproven');
  const lease = readLeaseFile(ports.leaseFile(w), w.worktreeId);
  if (lease.kind !== 'ok' || lease.lease.app !== req.app || lease.lease.sessionId !== caller.sessionId) return out(false, 'no-lease');
  if (blockers.length > 0) return out(false, null);
  // Review I1: the audit record first; no record → no verified record.
  const audit = ports.audit({ operation: 'verify_context', caller, worktreeId: w.worktreeId, items: [], bytes: 0, note: null });
  if (!audit.ok) return out(false, null);
  const ok = writeVerified(ports.verifiedFile(req.app, caller.sessionId), { app: req.app, sessionId: caller.sessionId, at: now, via: 'verify_context' }).ok;
  return out(ok, null);
}
