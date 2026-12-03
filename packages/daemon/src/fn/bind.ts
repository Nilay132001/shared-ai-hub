// packages/daemon/src/fn/bind.ts — production InvokeDeps (m10-functions v6). M5: appendAudit/readAudit, detectAgentContext,
// decideAccess (policy view, never-ingest list, CLOSED gate — the same in-process gap M9 lists — and the M5
// release logs, `loadReleases` re-read on every decision; invalid/missing/throw → NO_RELEASES),
// redactForRelease (lazy, fail closed). Caller project = M6/M8 RepoId (`repoInfo`), project root = M5 policyView. Handlers:
// history.ts, views.ts, M9 (when the takeover component is present), M11 (`worktree_status`, `request_lease`:
// bind-worktree.ts over worktree/live.ts). Gates: userEnabled false; PeerInfo reader NO_PEER_INFO unless one is passed (gated helper).
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { loadProjectsConfig } from '../../../core/src/config.ts';
import { ulid, worktreeIdOfCanonical, worktreeRoot } from '../../../core/src/ids.ts';
import { appendAudit, readAudit } from '../../../core/src/security/audit.ts';
import type { AuditRecordV1 } from '../../../core/src/security/audit.ts';
import { detectAgentContext } from '../../../core/src/security/approval.ts';
import type { GateState } from '../../../core/src/security/gate-types.ts';
import { isolationLabel } from '../../../core/src/security/layers.ts';
import { loadNeverIngest, NEVER_INGEST_FILE } from '../../../core/src/security/never-ingest.ts';
import { decideAccess, policyView } from '../../../core/src/security/policy.ts';
import type { PolicyView } from '../../../core/src/security/policy.ts';
import type { ApprovalsStore } from '../../../core/src/security/approvals.ts';
import { systemApprovalsStore } from '../../../core/src/security/approvals.ts';
import { loadReleases, NO_RELEASES } from '../../../core/src/security/release.ts';
import type { ReleaseLog } from '../../../core/src/security/release.ts';
import type { App } from '../../../core/src/types.ts';
import { AttributionStore } from '../attribution/store.ts';
import type { DaemonPaths } from '../daemon-paths.ts';
import type { TextStorage } from '../ledger/decisions.ts';
import { LedgerStore } from '../ledger/store.ts';
import { loadTaint, storeKindOf } from '../security/store.ts';
import { repoInfo } from '../snapshots/store.ts';
import { takeoverHandlers } from './bind-takeover.ts';
import type { TakeoverFns } from './bind-takeover.ts';
import { worktreeHandlers } from './bind-worktree.ts';
import { liveWorktree } from '../worktree/live.ts';
import { getSession, searchHistory } from './history.ts';
import type { HistoryDeps, SubjectInfo } from './history.ts';
import { TAKEOVER_INVARIANT } from './invoke.ts';
import type { AuditSink, InvokeDeps } from './invoke.ts';
import { NO_PEER_INFO } from './peer-info.ts';
import type { WrapDeps } from './socket-allowlist.ts';
import type { PeerInfoReader } from './peer-info.ts';
import { explainChange, getPlan, recordDecisionFn, resolveItemFn, taskStatus, timeline } from './views.ts';

export interface LiveFnOptions {
  db: DatabaseSync; paths: DaemonPaths; now: () => number; diskMode: () => string;
  peerInfo?: PeerInfoReader;                       // default NO_PEER_INFO (aihub-peercred gated)
  takeover?: TakeoverFns | null;                   // the takeover component's in-process functions, if started
  approvals?: ApprovalsStore;                      // default systemApprovalsStore() (tests pass their own)
}
const CLOSED_GATE: GateState = Object.freeze({ state: 'closed', why: 'no-gate' }) as GateState;
const REDACTOR_UNAVAILABLE = '[REDACTED:redactor-unavailable]';
const REPO_CACHE_MS = 60_000;

export function liveFnDeps(o: LiveFnOptions): InvokeDeps & Required<Pick<WrapDeps, 'sessionProjectOf'>> & { ready(): Promise<boolean> } {
  const view = (): PolicyView => policyView(loadProjectsConfig(o.paths.projectsFile));
  const never = () => { const r = loadNeverIngest(join(o.paths.config, NEVER_INGEST_FILE)); return r.ok ? r.value : null; };
  const approvals = o.approvals ?? systemApprovalsStore();
  // Fresh per decision (as view()/never()), so a grant or revoke takes effect on the next call. Fail closed: an invalid,
  // unreadable or missing-revocations log, or any throw → no releases (never a partial set).
  const releases = (): ReleaseLog => { try { const r = loadReleases(approvals, o.paths.config); return r.ok ? r.value : NO_RELEASES; } catch { return NO_RELEASES; } };
  const real = (p: string): string | null => { try { return realpathSync.native(p); } catch { return null; } };
  const repoCache = new Map<string, { id: string | null; at: number }>();
  const projectOf = (p: string): string | null => {
    const r = real(p);
    if (r === null) return null;
    const c = repoCache.get(r);
    if (c && o.now() - c.at < REPO_CACHE_MS) return c.id;
    let id: string | null;
    try { id = repoInfo(r).repoId; } catch { id = null; }
    repoCache.set(r, { id, at: o.now() });
    return id;
  };
  const rootOf = (p: string | null): string | null => { if (p === null) return null; try { return view().project(p).root; } catch { return null; } };
  const projectRootOf = (p: string): string | null => rootOf(real(p));

  let redactFn: ((t: string) => { text: string; count: number }) | null = null;
  // M5 redactForRelease (not M3's redactToolOutput): handed to the history/views ports as a method, like wire.ts
  // `up.redact`; the redact.test.ts source scan governs tool-output contexts, which must use redactToolOutput.
  const releaseRedact = (t: string) => (redactFn ? redactFn(t) : { text: REDACTOR_UNAVAILABLE, count: 1 });
  const subject = (app: App, sessionId: string): SubjectInfo | null => {
    const s = o.db.prepare('SELECT cwd FROM sessions WHERE app = ? AND session_id = ?').get(app, sessionId) as { cwd: string | null } | undefined;
    if (!s) return null;
    const root = rootOf(s.cwd);
    const p = view().project(root);
    return { projectRoot: root, store: storeKindOf(o.db, app, sessionId), drift: false,
      isolation: isolationLabel({ v: 1, projectRoot: p.root ?? root ?? '', required: [], observed: [] }, p.access),
      worktree: s.cwd ? worktreeRoot(s.cwd) : null, branch: null };
  };
  const decide: HistoryDeps['decide'] = (ctx, s) => {
    try {
      return decideAccess({ caller: { app: ctx.identity.app, proven: ctx.identity.proven, surface: ctx.identity.surface,
        projectRoot: ctx.callerProjectRoot, sessionId: ctx.identity.sessionId },
      subject: { app: s.app, sessionId: s.sessionId, projectRoot: s.info.projectRoot, kind: s.kind, store: s.info.store,
        tainted: s.tainted, drift: s.info.drift, importedFrom: null } }, view(), never(), CLOSED_GATE, releases());
    } catch { return { allow: 'none', reason: 'policy-unavailable' }; }
  };
  const storage: TextStorage = (text, from) => {
    let tainted = true;
    try { tainted = loadTaint(o.db, from.app, from.sessionId)?.tainted ?? false; } catch { /* unknown → tainted */ }
    const p = view().project(subject(from.app, from.sessionId)?.projectRoot ?? null);
    if (tainted || !p.known || p.access === 'restricted' || redactFn === null) return { text: null, tainted };
    return { text: redactFn(text).text, tainted: false };
  };
  const mine = new Map<string, AuditRecordV1>();
  const audit: AuditSink = {
    append(r) { const res = appendAudit(o.paths.audit, r); if (!res.ok) return { ok: false }; mine.set(r.id, r); return { ok: true }; },
    get(id) { return mine.get(id) ?? readAudit(o.paths.audit).records.find((r) => r.id === id) ?? null; },
  };
  // M10 impl review I1: no interim (time-window) binding — it could bind one agent to another same-app agent's session.
  // Until M2 records agentPid/agentStartMs on spool events, no session is bound: writes are refused (no-bound-session).
  const sessionOf: InvokeDeps['sessionOf'] = () => null;
  const history: HistoryDeps = { db: o.db, decide, redact(t: string) { return releaseRedact(t); }, subject };
  const views = { ledger: new LedgerStore(o.db, { releaseTaskPins: () => { /* M10 never closes tasks */ } }),
    attributions: new AttributionStore(o.db), clock: { now: o.now, newId: () => ulid(o.now()) }, storage, decide, redact(t: string) { return releaseRedact(t); }, subject,
    worktreeIdOf: (p: string) => { const r = worktreeRoot(p); return r === null ? null : worktreeIdOfCanonical(r); } };
  const handlers: InvokeDeps['handlers'] = {
    search_history: searchHistory(history), get_session: getSession(history),
    get_plan: getPlan(views), task_status: taskStatus(views), record_decision: recordDecisionFn(views), resolve_item: resolveItemFn(views),
    explain_change: explainChange(views), timeline: timeline(views),
    ...(o.takeover ? takeoverHandlers(o.takeover) : {}),
    ...worktreeHandlers(liveWorktree({ db: o.db, paths: o.paths, now: o.now })),   // M11
  };
  return {
    handlers, audit, diskMode: o.diskMode, now: o.now, newId: () => ulid(o.now()),
    identity: { detect: detectAgentContext, userEnabled: false },          // gated until M14
    projectOf, projectRootOf, sessionOf, resolvePeer: o.peerInfo ?? NO_PEER_INFO,
    sessionProjectOf: (app: string, sessionId: string) => {   // review I1 (drift.check scope)
      const r = o.db.prepare('SELECT cwd FROM sessions WHERE app = ? AND session_id = ?').get(app, sessionId) as { cwd: string | null } | undefined;
      return r?.cwd ? projectOf(r.cwd) : null;
    },
    invariants: { takeover_task: TAKEOVER_INVARIANT },
    async ready() {
      try {
        const m = await import('../../../core/src/redact.ts');   // lazy: the installed copy may lack the vendored redactor
        redactFn = (t) => { const r = m.redactForRelease(t, { homeDir: homedir(), extraHosts: [] }); return { text: r.text, count: r.count }; };
        return true;
      } catch { return false; }
    },
  };
}
