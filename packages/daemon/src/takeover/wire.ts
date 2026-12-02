// packages/daemon/src/takeover/wire.ts — Task 9.11: binds M9's `Upstream` to the real merged M3–M8 modules and wraps
// the `takeover` component as an M3 `DaemonComponent`. Every piece whose upstream is missing FAILS CLOSED (listed in
// `UPSTREAM_GAPS`, reported by `status()`): it either withholds content or makes the result `degraded`, never
// `complete`/`fresh` on evidence M9 did not get.
//
// M10: `takeover.healthCheck` is wrapped by `guardComponents` (hubComponents) and `toContext` (fn/bind-takeover.ts
// toM9Context) maps the derived caller; `takeover_task` / `verify_context` are reached only through `invoke`. With the
// default PeerInfo reader every caller is unknown-agent. Nothing here reads a caller-supplied identity.
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { loadProjectsConfig } from '../../../core/src/config.ts';
import { ulid, worktreeIdOfCanonical, worktreeRoot } from '../../../core/src/ids.ts';
import { appendAudit, type AuditRecordV1 } from '../../../core/src/security/audit.ts';
import { isolationLabel } from '../../../core/src/security/layers.ts';
import { loadNeverIngest, NEVER_INGEST_FILE, type NeverIngestList } from '../../../core/src/security/never-ingest.ts';
import { decideAccess, policyView, validateCompiledPolicy, type ContentKind as M5ContentKind, type PolicyView } from '../../../core/src/security/policy.ts';
import type { GateState } from '../../../core/src/security/gate-types.ts';
import { APPS, type App, type WorkItemState } from '../../../core/src/types.ts';
import type { ChangeSourceKind } from '../../../core/src/contracts/takeover.ts';
import type { LedgerItemV1 } from '../../../core/src/contracts/ledger.ts';
import { classifyWorkItem, type WorkItemEvidence } from '../../../core/src/contracts/work-item.ts';
import type { DaemonComponent } from '../daemon.ts';
import type { DaemonPaths } from '../daemon-paths.ts';
import { rpcCall } from '../client.ts';
import { RpcError, type RpcHandler } from '../rpc.ts';
import { readFileSync } from 'node:fs';
import { LedgerStore } from '../ledger/store.ts';
import { loadTaint, storeKindOf } from '../security/store.ts';
import { gitText, GitError, SOURCE_FLAGS, STORE_ENV } from '../snapshots/git.ts';
import type { SnapshotEngine } from '../snapshots/engine.ts';
import { createTakeoverComponent } from './component.ts';
import { createLivePorts, type LedgerEntryView, type LedgerView, type Subject, type Upstream, type WorkItemView } from './ports-live.ts';
import type { FnErrorCode, M9FnContext, WrappedCaller } from './rpc-handlers.ts';

/** Upstream pieces M9 needs that are not merged (or have no binding contract yet); each fails closed as described. */
export const UPSTREAM_GAPS: readonly { piece: string; failsClosedAs: string }[] = Object.freeze([
  { piece: 'M10 deriveIdentity / wrapComponentMethod / invoke (m10 v5 §1, §5a)', failsClosedAs: 'socket caller = unknown-agent (every worktree hidden); takeover_task / verify_context unreachable' },
  { piece: 'M10 mcp-connectivity ping (m10 §4.4)', failsClosedAs: 'mcpPing null (check not-applicable)' },
  { piece: 'M5 gate state for the daemon (readGate needs an ApprovalsStore not available in-process)', failsClosedAs: 'gate closed: real-store sessions are `none`' },
  { piece: 'M5 release log lookup in-process', failsClosedAs: 'no releases (never widens access)' },
  { piece: 'M5 per-project layers (ProjectLayersV1) loader', failsClosedAs: 'isolationLabel with no layers: restricted → hooks-only (not isolated)' },
  { piece: 'M5 audit items for M9 refs (AuditItem needs app/session/kind per ref)', failsClosedAs: 'audit record carries counts/bytes only, items []' },
  { piece: 'M6 changedSince(snapshot, root) (requested in m6 contract)', failsClosedAs: 'null → tree-vs-snapshot check not run → never fresh' },
  { piece: 'M4 readItems projections (tail / tools / newSince)', failsClosedAs: 'tail null, no tool calls, newSince null → never fresh' },
  { piece: 'M8 half-done resolutions store', failsClosedAs: 'none recorded → half-done stays unresolved (uncertain)' },
  { piece: 'M8 per-item filesDiffer (edit mismatch with path)', failsClosedAs: 'null (no mismatch claim)' },
  { piece: 'Consequence for the edit gate (M4 newSince, M6 changedSince missing)', failsClosedAs: 'once a ledger/packet baseline exists, freshness is always incomplete, so no verified record is written after the first takeover in a worktree: with the edit gate on, every agent would be denied after the first takeover' },
  { piece: 'M8 repo id / ticket inputs to resolveTask for a worktree', failsClosedAs: 'only the active-task lookup: 0 → none, 1 → resolved, >1 → ambiguous' },
]);

const CLOSED_GATE: GateState = Object.freeze({ state: 'closed', why: 'no-gate' }) as GateState;
const SAFE_PROJECT = { access: 'restricted' as const, known: false, providers: [] as App[], root: null };
const DEFAULT_PACKET_MAX = 16_384;
const DEFAULT_LEASE_IDLE = 15 * 60_000;

export class TakeoverFnError extends Error {
  readonly code: FnErrorCode;
  constructor(code: FnErrorCode, message: string) { super(message); this.code = code; }
}

/** M6's hardened git helper (no hooks, no fsmonitor, no user/system config). Any failure → null (unverified). */
export const realGit: Upstream<WorkItemEvidence>['git'] = {
  async head(root) { try { return gitText([...SOURCE_FLAGS, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: root, env: STORE_ENV, timeoutMs: 5_000 }).trim() || null; } catch { return null; } },
  async branch(root) { try { return gitText([...SOURCE_FLAGS, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: root, env: STORE_ENV, timeoutMs: 5_000 }).trim() || null; } catch { return null; } },
  async isAncestor(commit, root) {
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) return null;
    try { gitText([...SOURCE_FLAGS, 'merge-base', '--is-ancestor', commit, 'HEAD'], { cwd: root, env: STORE_ENV, timeoutMs: 5_000 }); return true; } catch (e) {
      return e instanceof GitError && e.code === 1 ? false : null;
    }
  },
  async dirty(root) { try { return gitText([...SOURCE_FLAGS, 'status', '--porcelain=v1', '-z', '--untracked-files=normal'], { cwd: root, env: STORE_ENV, timeoutMs: 10_000 }).length > 0; } catch { return null; } },
};

function readCompiledPolicy(file: string): { packetMaxBytes: number; leaseIdleMs: number; editGate: boolean } | null {
  try { const r = validateCompiledPolicy(JSON.parse(readFileSync(file, 'utf8'))); return r.ok ? r.value : null; } catch { return null; }
}

/** M8 ledger items → M9's LedgerView. Subjects come from the item's first session source; an item with none gets an
 *  empty session id (no session → M5 never shows its free text: not synthetic/gate-closed → `none`). */
export function ledgerViewOf(items: readonly LedgerItemV1[], openedAt: number, updatedAt: number | null,
  tainted: (app: App, sessionId: string) => boolean): LedgerView<WorkItemEvidence> {
  const subjectOf = (it: LedgerItemV1, kind: Subject['kind']): Subject => {
    const s = it.sources.find((x) => x.app !== null && x.sessionId !== null);
    const app = (s?.app ?? 'claude') as App;
    const sessionId = s?.sessionId ?? '';
    return { app, sessionId, kind, tainted: it.taint.tainted || (sessionId !== '' && tainted(app, sessionId)) };
  };
  const entry = (it: LedgerItemV1, text: string | null, kind: Subject['kind']): LedgerEntryView =>
    ({ id: it.id, text, provenance: it.provenance, subject: subjectOf(it, kind), verifiedAgainst: it.verifiedAgainst });
  const sorted = [...items].sort((a, b) => a.createdAt - b.createdAt);
  let request: LedgerEntryView | null = null;
  let lastTest: LedgerEntryView | null = null;
  const plan: LedgerEntryView[] = [], decisions: LedgerEntryView[] = [], questions: LedgerEntryView[] = [];
  const workItems: WorkItemView<WorkItemEvidence>[] = [];
  for (const it of sorted) {
    const b = it.body;
    if (b.kind === 'user-request') request = entry(it, b.text, 'prompt');
    else if (b.kind === 'plan-step') plan.push(entry(it, b.text, 'plan'));
    else if (b.kind === 'decision') decisions.push(entry(it, b.text, 'reply'));
    else if (b.kind === 'open-question') questions.push(entry(it, b.text, 'reply'));
    else if (b.kind === 'test-run') lastTest = entry(it, b.summaryLine, 'command');
    else if (b.kind === 'work-item') {
      const r = b.resolution as unknown as { kind?: unknown; at?: unknown } | null;
      workItems.push({ id: it.id, title: b.title, provenance: it.provenance, evidence: b.evidence, subject: subjectOf(it, 'plan'),
        sourceRefs: it.sources.flatMap((x) => (x.recordId ? [`record:${x.recordId}`] : [])), filesDiffer: null,
        verifiedAgainst: it.verifiedAgainst,
        resolution: r && (r.kind === 'resolved' || r.kind === 'deferred') && typeof r.at === 'number' ? { kind: r.kind, at: r.at } : null });
    }
  }
  return { updatedAt, openedAt, request, plan, workItems, decisions, lastTest, questions };
}

export interface TakeoverWiringOptions {
  db: DatabaseSync;
  paths: DaemonPaths;
  now: () => number;
  /** M6 engine from `hubComponents` (null when snapshots are off or invalid → capture fails, takeover degraded). */
  engine: SnapshotEngine | null;
  spoolBacklog?: () => boolean;
  pollMs?: number;
  /** Loads M5's release redactor (tests inject a failing loader). Default: dynamic import of core/src/redact.ts. */
  loadRedactor?: () => Promise<{ redactForRelease(t: string, ctx: { homeDir: string; extraHosts: readonly string[] }): { text: string } }>;
  /** M10: maps the wrapper's caller to M9FnContext (fn/bind-takeover.ts toM9Context). Absent → UNKNOWN (fail safe). */
  toContext?: (ctx: unknown, caller: WrappedCaller) => M9FnContext;
  /** M10 §4.4 aihub-mcp ping; null until M12 registers aihub-mcp (mcp-connectivity not-applicable). */
  mcpPing?: ((app: App) => Promise<boolean>) | null;
}

/** Until M5's release redactor is loaded, every text is withheld (fail closed). */
export const REDACTOR_UNAVAILABLE = '[REDACTED:redactor-unavailable]';

/** The returned `ready` loads M5's `redactForRelease` lazily: `core/src/redact.ts` re-exports the vendored Companion
 *  redactor, which the installed daemon copy does not carry (launchd.ts), so a static import would stop aihubd there.
 *  If it cannot load, every text stays withheld. */
export function createTakeoverUpstream(o: TakeoverWiringOptions): Upstream<WorkItemEvidence> & { ready(): Promise<boolean> } {
  const { db, paths } = o;
  const view = (): PolicyView => policyView(loadProjectsConfig(paths.projectsFile));
  const never = (): NeverIngestList | null => { const r = loadNeverIngest(join(paths.config, NEVER_INGEST_FILE)); return r.ok ? r.value : null; };
  const ledger = new LedgerStore(db, { releaseTaskPins: () => { /* M9 never closes tasks */ } });
  const tainted = (app: App, sessionId: string): boolean => { try { return loadTaint(db, app, sessionId)?.tainted ?? false; } catch { return true; } };
  const kindOf = (k: Subject['kind']): M5ContentKind => k;
  let releaseRedact: (t: string) => string = () => REDACTOR_UNAVAILABLE;
  const up = {
    db, paths, now: o.now, newId: () => ulid(o.now()),
    git: realGit,
    policy: {
      project(root) {
        try { const p = view().project(root); return { access: p.access, known: p.known, providers: p.providers, root: p.root }; } catch { return { ...SAFE_PROJECT }; }
      },
      packetMaxBytes: () => readCompiledPolicy(paths.policyCompiled)?.packetMaxBytes ?? DEFAULT_PACKET_MAX,
      leaseIdleMs: () => readCompiledPolicy(paths.policyCompiled)?.leaseIdleMs ?? DEFAULT_LEASE_IDLE,
      editGate: () => readCompiledPolicy(paths.policyCompiled)?.editGate ?? false,       // M9 never sets it
    },
    decideAccess(caller, subjectWorktree, s) {
      try {
        const d = decideAccess({ caller: { app: caller.app, proven: caller.proven === true, surface: caller.surface, projectRoot: caller.projectRoot, sessionId: null },
          subject: { app: s.app, sessionId: s.sessionId, projectRoot: subjectWorktree, kind: kindOf(s.kind),
            store: storeKindOf(db, s.app, s.sessionId), tainted: s.tainted, drift: false, importedFrom: null } },
        view(), never(), CLOSED_GATE, { active: () => null });
        return { allow: d.allow, reason: d.reason };
      } catch { return { allow: 'none', reason: 'policy-unavailable' }; }
    },
    sessionTainted: tainted,
    isolation(root) {
      const p = view().project(root);
      return isolationLabel({ v: 1, projectRoot: p.root ?? root, required: [], observed: [] }, p.access);
    },
    audit(a) {
      const id = ulid(o.now());
      const caller = a.caller === 'hub' ? { surface: 'daemon' as const, app: 'hub' as const, sessionId: null }
        : { surface: a.caller.surface === 'auto' ? 'briefing' as const : a.caller.surface, app: a.caller.app, sessionId: a.caller.sessionId };
      const rec: AuditRecordV1 = { v: 1, id, at: o.now(), kind: a.operation === 'build_packet' ? 'packet-built' : 'content-response', caller,
        operation: a.operation, items: [], bytes: a.bytes, note: a.note };
      const r = appendAudit(paths.audit, rec);
      return r.ok ? { ok: true, id } : { ok: false, error: r.error };
    },
    tasks: {
      async resolve(w) {
        const active = ledger.tasksOf(w.worktreeId).filter((t) => t.status === 'active');
        if (active.length === 0) return { kind: 'none' };
        if (active.length > 1) return { kind: 'ambiguous', candidates: active.length };
        const t = active[0];
        return { kind: 'resolved', task: { id: t.id, title: t.ticket?.key ?? t.key.branch ?? t.id, ticket: t.ticket?.key ?? null, branch: t.key.branch } };
      },
      async ledger(task) {
        const t = ledger.getTask(task);
        if (t === null) throw new Error('task-not-found');
        return ledgerViewOf(ledger.current(task), t.openedAt, ledger.lastUpdate(task), tainted);
      },
      classify: (e) => { const r = classifyWorkItem(e); return { state: r.state as WorkItemState, because: r.because }; },
      halfDoneResolutions: async () => ({}),
    },
    snapshots: {
      async lastHandoff(worktreeId) {
        const r = db.prepare(`SELECT s.id AS id FROM snapshots s JOIN snapshot_pins p ON p.snapshot_id = s.id
          WHERE s.worktree = ? AND p.reason = 'handoff' ORDER BY s.at DESC LIMIT 1`).get(worktreeId) as { id: string } | undefined;
        return r?.id ?? null;
      },
      changedSince: async () => null,
      async capturePinned(w, caller, task, deadlineMs) {
        if (o.engine === null) return { ok: false, error: 'snapshots-unavailable' };
        const r = await o.engine.capture({ trigger: { kind: 'takeover', at: o.now(), worktree: w.worktreeId, worktreePath: w.worktree,
          session: caller.sessionId ? { app: caller.app, sessionId: caller.sessionId } : null, spoolEventId: null, paths: [], cloneRef: null },
        pin: { reason: 'handoff', task }, deadlineMs });
        return r.ok ? { ok: true, id: r.value.row.id } : { ok: false, error: r.error };
      },
    },
    attributions: {
      async since(worktreeId, at) {
        const rows = db.prepare(`SELECT path, source_kind AS k, source_app AS a, source_session AS s FROM attributions
          WHERE worktree = ? AND at > ? ORDER BY at`).all(worktreeId, at) as { path: string; k: string; a: string | null; s: string | null }[];
        return rows.map((r) => ({ path: r.path, source: { kind: r.k as ChangeSourceKind,
          app: r.a !== null && (APPS as readonly string[]).includes(r.a) ? r.a as App : null, sessionId: r.s } }));
      },
    },
    records: { tail: async () => null, tools: async () => ({ calls: [], results: [] }), newSince: async () => null },
    socketPing: async () => { try { await rpcCall(paths.socket, 'ping', {}, 1_000); return true; } catch { return false; } },
    spoolBacklog: o.spoolBacklog,
    mcpPing: o.mcpPing ?? null,
    lookbackMs: 86_400_000,
  } as Omit<Upstream<WorkItemEvidence>, 'redact'> as Upstream<WorkItemEvidence> & { ready(): Promise<boolean> };
  up.redact = (t: string) => releaseRedact(t);                          // M5 §4 redactForRelease(...).text
  up.ready = async () => {
    try {
      const m = o.loadRedactor ? await o.loadRedactor() : await import('../../../core/src/redact.ts');
      releaseRedact = (t) => m.redactForRelease(t, { homeDir: homedir(), extraHosts: [] }).text;
      return true;
    } catch { return false; }
  };
  return up;
}

/** The `takeover` daemon component (opt-in from `hubComponents`). Its only socket method is `takeover.healthCheck`;
 *  without M10's wrapper there is no caller, so it answers for the UNKNOWN context (every worktree hidden). */
export function createWiredTakeoverComponent(o: TakeoverWiringOptions): DaemonComponent & { inner: ReturnType<typeof createTakeoverComponent<WorkItemEvidence>>; worktreeOf(id: string): { worktree: string; worktreeId: string } | null } {
  const up = createTakeoverUpstream(o);
  let redactorLoaded = false;
  const ports = createLivePorts(up, { leaseTtlMs: 3_600_000, maxBytes: up.policy.packetMaxBytes(), snapshotDeadlineMs: 1_500 });
  // Review M3: no packet build while the redactor is unavailable (it would overwrite the last good packet with a
  // fully withheld one that looks current).
  const worktreeOf = (id: string) => {
    if (!redactorLoaded) return null;
    const rows = o.db.prepare(`SELECT cwd FROM sessions WHERE worktree = ? AND cwd IS NOT NULL ORDER BY last_activity_at DESC LIMIT 5`)
      .all(id) as { cwd: string }[];
    for (const r of rows) {
      const root = worktreeRoot(r.cwd);
      if (root !== null && worktreeIdOfCanonical(root) === id) return { worktree: root, worktreeId: id };
    }
    return null;
  };
  const inner = createTakeoverComponent<WorkItemEvidence>({ db: o.db, ports, worktreeOf, pollMs: o.pollMs,
    makeError: (code, m) => new TakeoverFnError(code, m), toContext: o.toContext });
  return {
    name: inner.name, inner, worktreeOf,
    rpc: {
      'takeover.healthCheck': (async (params: Record<string, unknown>, ctx: unknown, caller?: unknown) => {
        try { return await inner.rpc.healthCheck(params, ctx, caller); } catch (e) {
          if (e instanceof TakeoverFnError) {
            throw e.code === 'worktree-unknown' ? new RpcError('not-found' as never, 'not found') : new RpcError('bad-request', `${e.code}: ${e.message}`);
          }
          throw e;
        }
      }) as RpcHandler,
    },
    async start() { redactorLoaded = await up.ready(); inner.start(); },
    stop: () => inner.stop(),
    status: () => ({ ...inner.status(), identity: 'M10 wrapper, default PeerInfo reader NONE (gated helper): every caller unknown-agent', gaps: UPSTREAM_GAPS.length, redactor: redactorLoaded }),
  };
}
