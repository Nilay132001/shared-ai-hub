// packages/daemon/src/takeover/ports-live.ts — Task 9.10: fills TakeoverPorts/PacketPorts from the real milestones.
// Everything upstream arrives through `Upstream` (M9's projection of each contract, signatures from m3 v5, m4 v1,
// m5 v3, m6 v4, m7 v4, m8 v3, m10 v3); `wire.ts` binds it to the real modules when they are merged. Content rules
// (fix round 1, C3/I5): every text goes through `up.redact`; EVERY entry — ledger items, M9's half-done items, change
// lines, session lines — gets its access from `up.decideAccess` with the caller's DERIVED project as
// `caller.projectRoot`. Takeover: for the calling app; packet and unproven callers: for EVERY provider, no release.
// Metadata entries (titles with tool/path, change paths, session lifecycles) are shown unless M5 says `none`.
import type { DatabaseSync } from 'node:sqlite';
import { worktreeIdOfCanonical, worktreeRoot, sessionKey } from '../../../core/src/ids.ts';
import { leaseFile, packetFile, verifiedFile, type HubPaths } from '../../../core/src/paths.ts';
import { APPS } from '../../../core/src/types.ts';
import type { AccessLevel, App, ProvenanceKind, WorkItemState } from '../../../core/src/types.ts';
import type { ChangeSource, FreshnessResultV1, IsolationLabel, RecoveryReportV1 } from '../../../core/src/contracts/takeover.ts';
import { readRegularFile } from './atomic.ts';
import type { BriefingModel, Entry } from './briefing.ts';
import type { FreshnessBaseline, FreshnessObserved, Probe } from './freshness.ts';
import type { HealthInputs } from './health.ts';
import type { TranscriptTail } from './interruption.ts';
import { readLeaseFile } from './lease-file.ts';
import { readPacket } from './packet-builder.ts';
import type { PacketPorts } from './packet-service.ts';
import type { AuditRequest, Caller, TakeoverPorts, TaskLookup, TaskRef, WorktreeRef } from './ports.ts';
import type { ToolCallView, ToolResultView } from './recovery.ts';
import {
  hookEvidence, insertHandoff, maxSeqOf, mirrorLease, pendingSince, recentSessionsOf, recordPacketBuild, sessionsOfWorktree, spoolEventsOf,
} from './store.ts';

/** M5 ContentKind subset M9 asks about. */
export type ContentKind = 'prompt' | 'plan' | 'command' | 'reply' | 'metadata';
export interface Subject { app: App; sessionId: string; kind: ContentKind; tainted: boolean }
export interface LedgerEntryView { id: string; text: string | null; provenance: ProvenanceKind; subject: Subject;
  verifiedAgainst: { commit: string | null; at: number } | null }
export interface WorkItemView<E> { id: string; title: string; provenance: ProvenanceKind; evidence: E; subject: Subject;
  sourceRefs: string[]; filesDiffer: { ref: string; path: string; tool: string | null } | null;
  verifiedAgainst: { commit: string | null; at: number } | null; resolution: { kind: 'resolved' | 'deferred'; at: number } | null }
export interface LedgerView<E> { updatedAt: number | null; request: LedgerEntryView | null; plan: LedgerEntryView[];
  workItems: WorkItemView<E>[]; decisions: LedgerEntryView[]; lastTest: LedgerEntryView | null; questions: LedgerEntryView[];
  openedAt: number }
export type AccessSurface = 'mcp' | 'cli' | 'app' | 'packet' | 'briefing';

export interface Upstream<E> {
  db: DatabaseSync;                                               // M3 (schema v1 + v5 rules + M9 migration)
  paths: HubPaths;
  now(): number; newId(): string;
  git: { head(root: string): Promise<string | null>; branch(root: string): Promise<string | null>;
    isAncestor(commit: string, root: string): Promise<boolean | null>; dirty(root: string): Promise<boolean | null> };
  policy: { project(root: string): { access: AccessLevel; known: boolean; providers: App[]; root: string | null };
    packetMaxBytes(): number; leaseIdleMs(): number; editGate(): boolean };            // M5 PolicyView + M2 compiled policy
  /** M5 v3 §1 decideAccess: `caller.projectRoot` is the caller's DERIVED project (null = no proven project → M5
   *  treats it as another project: cross-project-read-off). `subjectWorktree` locates the subject's project. */
  decideAccess(caller: { app: App; surface: AccessSurface; projectRoot: string | null; proven?: boolean }, subjectWorktree: string, s: Subject):
    { allow: 'content' | 'metadata-only' | 'none'; reason: string };
  sessionTainted(app: App, sessionId: string): boolean;                                  // M5 session_taint
  redact(text: string): string;                                                          // M5 §4 redactForRelease(...).text
  isolation(root: string): IsolationLabel;                                               // M5 §8 isolationLabel
  audit(a: AuditRequest): { ok: true; id: string } | { ok: false; error: string };       // M5 §5 appendAudit (fsync)
  tasks: { resolve(w: WorktreeRef): Promise<TaskLookup>; ledger(task: string): Promise<LedgerView<E>>;
    classify(e: E): { state: WorkItemState; because: string[] };                        // M8 §1, §2, §3
    halfDoneResolutions(task: string): Promise<Record<string, { kind: 'resolved' | 'deferred'; at: number }>> };
  snapshots: { lastHandoff(worktreeId: string): Promise<string | null>;                  // M6 v4 list (pin 'handoff')
    changedSince(snapshot: string, root: string): Promise<string[] | null>;              // request to M6 (null = unavailable)
    capturePinned(w: WorktreeRef, caller: Caller, task: string | null, deadlineMs: number): Promise<{ ok: true; id: string } | { ok: false; error: string }> };
  attributions: { since(worktreeId: string, at: number): Promise<{ path: string; source: ChangeSource }[] | null> };   // M7
  records: { tail(app: App, sessionId: string): Promise<TranscriptTail | null>;          // M4 readItems projections
    tools(app: App, sessionId: string): Promise<{ calls: ToolCallView[]; results: ToolResultView[] }>;
    newSince(worktreeId: string, at: number): Promise<{ app: App; sessionId: string; count: number; lastAt: number }[] | null> };
  socketPing(): Promise<boolean>;                                                        // M3 rpcCall('ping')
  spoolBacklog?(): boolean;                                                              // M3 status ingest.backlog
  mcpPing: ((app: App) => Promise<boolean>) | null;                                      // M10 §4.4; null before M10
  lookbackMs: number;                                                                    // sessions considered for recovery
}

const probe = async <T>(f: () => Promise<T | null>, reason: 'source-unavailable' | 'git-failed' = 'source-unavailable'): Promise<Probe<T>> => {
  try { const v = await f(); return v === null ? { ok: false, reason } : { ok: true, value: v }; } catch { return { ok: false, reason }; }
};
const got = async <T>(f: () => Promise<T> | T) => { try { return { ok: true as const, value: await f() }; } catch (e) { return { ok: false as const, error: (e as Error).message || 'error' }; } };

function lastHandoffRow(db: DatabaseSync, worktreeId: string): { at: number; to_app: App; to_session: string | null } | null {
  const r = db.prepare(`SELECT at, to_app, to_session FROM handoffs WHERE worktree = ? AND status <> 'refused' ORDER BY at DESC LIMIT 1`)
    .get(worktreeId) as { at: number; to_app: App; to_session: string | null } | undefined;
  return r ? { ...r } : null;
}

type Viewer = { kind: 'packet' } | { kind: 'caller'; caller: Caller };
type Access = Entry['access'] | [Entry['access'], string];

export function createLivePorts<E>(up: Upstream<E>, config: { leaseTtlMs: number; maxBytes: number; snapshotDeadlineMs: number; hookFreshMs?: number }):
  TakeoverPorts<E> & PacketPorts<E> {
  /** One access rule for every entry. `subject: null` = metadata of the worktree itself with no session (change paths
   *  by an unknown source): same-project only, which the caller check already guarantees (contract §4a). */
  function accessFor(v: Viewer, w: WorktreeRef, s: Subject | null): Access {
    // Review I3: a change with no session source is decided at project level (never a constant `content`): shown
    // only for a known, non-restricted project with providers; otherwise withheld (packet) or metadata (caller).
    if (s === null) {
      const p = up.policy.project(w.worktree);
      if (p.known && p.access !== 'restricted' && p.providers.length > 0) return 'content';
      return v.kind === 'packet' ? 'none' : ['metadata', 'restricted-project'];
    }
    // Review I3: the shared packet takes metadata text (half-done titles, session lines) only where M5 would release
    // that session's CONTENT to every provider (so taint, restriction and provider limits apply to metadata too).
    const all = (projectRoot: string | null): boolean => {
      const providers = up.policy.project(w.worktree).providers;
      const probe: Subject = s.kind === 'metadata' ? { ...s, kind: 'reply' } : s;
      return providers.length > 0 && providers.every((app) => {
        const d = up.decideAccess({ app, surface: 'packet', projectRoot, proven: true }, w.worktree, probe);
        return d.allow === 'content' && (d.reason === 'open-project' || d.reason === 'internal-project');
      });
    };
    if (v.kind === 'packet') return all(up.policy.project(w.worktree).root ?? w.worktree) ? 'content' : 'none';
    const c = v.caller;
    if (c.trust !== 'agent' && c.trust !== 'user') return all(c.projectRoot ?? null) ? 'content' : ['metadata', 'identity-unproven'];
    const surface = c.surface === 'auto' ? 'briefing' : c.surface;
    const decideAs = (app: App) => up.decideAccess({ app, surface, projectRoot: c.projectRoot ?? null, proven: true }, w.worktree, s);
    // M9 impl review M1 (m10-functions v6 §1): a user's view is the intersection over every provider of the project AND
    // the `to` target (most restrictive decision wins), so `to` can only narrow, never pick the most permissive app.
    const RANK = { none: 0, 'metadata-only': 1, content: 2 } as const;
    const providers = up.policy.project(w.worktree).providers;
    const d = c.trust === 'user'
      ? [...new Set([...(providers.length > 0 ? providers : APPS), c.app])]
        .map(decideAs).reduce((a, b) => (RANK[b.allow] < RANK[a.allow] ? b : a))
      : decideAs(c.app);
    if (s.kind === 'metadata') return d.allow === 'none' ? 'none' : 'content';
    return d.allow === 'content' ? 'content' : d.allow === 'metadata-only' ? ['metadata', d.reason] : 'none';
  }
  const meta = (app: App, sessionId: string): Subject => ({ app, sessionId, kind: 'metadata', tainted: up.sessionTainted(app, sessionId) });
  const split = (a: Access): [Entry['access'], string | undefined] => (Array.isArray(a) ? a : [a, undefined]);
  const entry = (e: LedgerEntryView, ref: string, access: (s: Subject | null) => Access, state?: WorkItemState): Entry => {
    const [acc, why] = split(access(e.subject));
    return { ref, text: e.text === null ? '(text withheld)' : up.redact(e.text), provenance: e.provenance, state, verified: e.verifiedAgainst,
      access: e.text === null && acc === 'content' ? 'metadata' : acc, withheldBecause: why ?? (e.text === null ? 'withheld-by-ledger' : undefined) };
  };
  async function model(w: WorktreeRef, task: TaskRef | null, recovery: RecoveryReportV1, freshness: FreshnessResultV1,
    access: (s: Subject | null) => Access): Promise<BriefingModel> {
    const head = await up.git.head(w.worktree).catch(() => null);
    const branch = await up.git.branch(w.worktree).catch(() => null);
    // Review I5: the task title and ticket are redacted (they are metadata of this worktree; project already checked).
    const safeTask = task && { ...task, title: up.redact(task.title), ticket: task.ticket === null ? null : up.redact(task.ticket) };
    const empty: BriefingModel = { worktree: w.worktree, branch, head, task: safeTask, health: null, freshness, request: null, plan: [], items: [],
      decisions: [], changes: [], tests: null, questions: [], lease: null, isolation: null, sources: [] };
    if (task === null) return empty;
    const l = await up.tasks.ledger(task.id);
    const subjectOf = new Map(l.workItems.map((wi) => [wi.id, wi.subject] as const));
    const items: Entry[] = recovery.items.map((ri) => {
      const s = subjectOf.get(ri.item) ?? (ri.session ? meta(ri.session.app, ri.session.sessionId) : undefined);
      const [acc, why] = s === undefined ? ['none' as const, undefined] : split(access(s));   // no subject → never shown
      return { ref: `item:${ri.item}`, text: up.redact(ri.title), provenance: ri.provenance, state: ri.state, verified: ri.verifiedAgainst,
        access: acc, withheldBecause: why };
    });
    const changes: Entry[] = freshness.changes.filter((c) => c.kind === 'file-changed' && c.path !== null).map((c, i) => {
      const s = c.source?.app && c.source.sessionId ? meta(c.source.app, c.source.sessionId) : null;
      const [acc, why] = split(access(s));
      return { ref: `changes:${i + 1}`, text: up.redact(`${c.path} (${c.source ? `${c.source.kind}${c.source.app ? ` ${c.source.app}` : ''}` : 'unknown source'}, ${c.count}x)`),
        provenance: 'recorded' as const, verified: null, access: acc, withheldBecause: why };
    });
    return { ...empty,
      request: l.request && entry(l.request, `item:${l.request.id}`, access),
      plan: l.plan.map((p) => entry(p, `item:${p.id}`, access)),
      items, changes,
      decisions: l.decisions.map((d) => entry(d, `decision:${d.id}`, access)),
      tests: l.lastTest && entry(l.lastTest, 'test:last', access),
      questions: l.questions.map((q) => entry(q, `item:${q.id}`, access)),
      sources: recovery.sessions.map((s) => {
        const [acc, why] = split(access(meta(s.app, s.sessionId)));
        return { ref: `session:${s.app}:${sessionKey(s.app, s.sessionId).slice(0, 16)}`,
          text: `${s.app} session, ${s.verdict.lifecycle}${s.verdict.interrupt ? ` (${s.verdict.interrupt})` : ''}`, provenance: 'recorded' as const,
          verified: null, access: acc, withheldBecause: why };
      }),
    };
  }

  const ports: TakeoverPorts<E> & PacketPorts<E> = {
    now: up.now, newId: up.newId,
    resolveWorktree(path) {
      const root = worktreeRoot(path);
      return root === null ? null : { worktree: root, worktreeId: worktreeIdOfCanonical(root) };
    },
    project: (w) => up.policy.project(w.worktree),
    recentSessions: (w, app, since) => recentSessionsOf(up.db, w.worktreeId, app, since),
    async healthInputs(w, caller): Promise<HealthInputs> {
      const packet = readPacket(packetFile(up.paths, w.worktreeId), w.worktreeId);
      return {
        app: caller.app, worktreeId: w.worktreeId, sessionId: caller.sessionId,
        hooks: await got(() => hookEvidence(up.db, caller.app, caller.sessionId, w.worktreeId)),
        socket: await got(async () => ({ pong: await up.socketPing() })),
        mcp: up.mcpPing === null ? { available: false } : { available: true, ping: await got(() => up.mcpPing!(caller.app)) },
        packet: { ok: true, value: packet.kind === 'ok' ? { kind: 'ok', verifiedAt: packet.packet.verifiedAt, commit: packet.packet.commit } : packet },
        priorContext: await got(async () => packet.kind !== 'missing' || lastHandoffRow(up.db, w.worktreeId) !== null
          || (await up.tasks.resolve(w)).kind === 'resolved'),
        pendingSince: await got(() => pendingSince(up.db, w.worktreeId)),
        spoolBacklog: up.spoolBacklog?.() ?? false,
        head: await got(() => up.git.head(w.worktree)),
        freshness: null,
        isolation: await got(() => up.isolation(w.worktree)),
        options: { hookFreshMs: config.hookFreshMs },
      };
    },
    resolveTask: (w) => up.tasks.resolve(w),
    async freshnessInputs(w, task, caller) {
      const packet = readPacket(packetFile(up.paths, w.worktreeId), w.worktreeId);
      const ledger = task ? await up.tasks.ledger(task.id).catch(() => null) : null;
      const last = lastHandoffRow(up.db, w.worktreeId);
      let callerVerifiedAt: number | null = null;
      if (caller?.sessionId) {
        const v = readRegularFile(verifiedFile(up.paths, sessionKey(caller.app, caller.sessionId)), 64 * 1024);
        if (v.kind === 'ok') { try { callerVerifiedAt = (JSON.parse(v.text) as { at: number }).at; } catch { /* unverified */ } }
      }
      const snapshot = await up.snapshots.lastHandoff(w.worktreeId).catch(() => null);
      // Baseline = the last verified point: packet (commit, time), the task's branch (M8 TaskKey), the ledger's last
      // update, the last handoff snapshot (M6) and the lease holder named by the last handoff row.
      const baseline: FreshnessBaseline | null = packet.kind === 'ok' ? {
        head: packet.packet.commit, branch: task?.branch ?? null, branchKnown: task !== null && task.branch !== undefined,
        snapshot, ledgerAt: ledger?.updatedAt ?? null, callerVerifiedAt,
        lease: last && last.to_session ? { app: last.to_app, sessionId: last.to_session, heartbeatAt: last.at } : null,
      } : null;
      const branchNow = await probe(() => up.git.branch(w.worktree).then((b) => b ?? ''), 'git-failed');
      const since = baseline?.ledgerAt ?? 0;
      const lease = readLeaseFile(leaseFile(up.paths, w.worktreeId), w.worktreeId);
      const observed: FreshnessObserved = {
        caller: caller ? { app: caller.app, sessionId: caller.sessionId } : null,
        head: await probe(() => up.git.head(w.worktree), 'git-failed'),
        branch: branchNow.ok ? { ok: true, value: branchNow.value || null } : branchNow,
        dirty: await up.git.dirty(w.worktree).catch(() => null),
        headDescendsFromBaseline: baseline?.head ? await up.git.isAncestor(baseline.head, w.worktree).catch(() => null) : null,
        treeVsSnapshot: snapshot ? await probe(() => up.snapshots.changedSince(snapshot, w.worktree)) : { ok: false, reason: 'no-baseline' },
        filesSinceLedger: await probe(() => up.attributions.since(w.worktreeId, since)),
        newRecords: await probe(() => up.records.newSince(w.worktreeId, since)),
        lease: lease.kind === 'invalid' ? { ok: false, reason: 'source-unavailable' }
          : { ok: true, value: lease.kind === 'ok' ? { app: lease.lease.app, sessionId: lease.lease.sessionId, heartbeatAt: lease.lease.heartbeatAt } : null },
        leaseIdleMs: up.policy.leaseIdleMs(),
      };
      return { baseline, observed };
    },
    async recoveryInput(w, task) {
      const now = up.now();
      const ledger = task ? await up.tasks.ledger(task.id) : null;
      const since = Math.min(ledger?.openedAt ?? now, now - up.lookbackMs);
      const sessions = await Promise.all(sessionsOfWorktree(up.db, w.worktreeId, since).map(async (s) => {
        const tools = await up.records.tools(s.app, s.sessionId).catch(() => ({ calls: [], results: [] }));
        return { app: s.app, sessionId: s.sessionId, events: spoolEventsOf(up.db, s.app, s.sessionId),
          tail: await up.records.tail(s.app, s.sessionId).catch(() => null), calls: tools.calls, results: tools.results };
      }));
      return { task: task?.id ?? null, now, sessions,
        items: (ledger?.workItems ?? []).map((wi) => ({ id: wi.id, title: wi.title, provenance: wi.provenance, evidence: wi.evidence,
          sourceRefs: wi.sourceRefs, verifiedAgainst: wi.verifiedAgainst, resolution: wi.resolution })),
        editMismatches: (ledger?.workItems ?? []).flatMap((wi) => (wi.filesDiffer
          ? [{ ...wi.filesDiffer, session: { app: wi.subject.app, sessionId: wi.subject.sessionId } }] : [])),
        classify: up.tasks.classify,
        halfDoneResolutions: task ? await up.tasks.halfDoneResolutions(task.id).catch(() => ({})) : {} };
    },
    briefingModel: (w, task, recovery, freshness, caller) => model(w, task, recovery, freshness, (s) => accessFor({ kind: 'caller', caller }, w, s)),
    packetModel: (w, task, recovery, freshness) => model(w, task, recovery, freshness, (s) => accessFor({ kind: 'packet' }, w, s)),
    head: (w) => up.git.head(w.worktree),
    packetFile: (w) => packetFile(up.paths, w.worktreeId),
    maxBytes: () => up.policy.packetMaxBytes(),
    seqBefore: (w) => maxSeqOf(up.db, w.worktreeId),
    recordBuild: (w, seq, at) => recordPacketBuild(up.db, w.worktreeId, seq, at),
    leaseFile: (w) => leaseFile(up.paths, w.worktreeId),
    verifiedFile: (app, s) => verifiedFile(up.paths, sessionKey(app, s)),
    mirrorLease: (w, r) => mirrorLease(up.db, w.worktreeId, r),
    pinSnapshot: async (w, caller, deadlineMs) => {
      const t = await up.tasks.resolve(w).catch(() => ({ kind: 'none' as const }));
      return up.snapshots.capturePinned(w, caller, t.kind === 'resolved' ? t.task.id : null, deadlineMs);
    },
    isolation: (w) => up.isolation(w.worktree),
    editGateEnforced: () => up.policy.editGate(),
    audit: (a) => up.audit(a),
    logHandoff: (row) => insertHandoff(up.db, row),
    config: { leaseIdleMs: up.policy.leaseIdleMs(), leaseTtlMs: config.leaseTtlMs, maxBytes: config.maxBytes,
      snapshotDeadlineMs: config.snapshotDeadlineMs, hookFreshMs: config.hookFreshMs },
  };
  return ports;
}
