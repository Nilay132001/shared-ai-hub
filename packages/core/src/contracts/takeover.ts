// packages/core/src/contracts/takeover.ts — M9 contract types and runtime validators (contracts/m9-takeover.md draft v1).
// Pure: no I/O. Non-security outputs: readers ignore unknown fields (interfaces §0.4 rule 3); validators check the
// fields M9 promises, nothing more.
import { APPS, WORK_ITEM_STATES, type App, type ProvenanceKind, type WorkItemState } from '../types.ts';

export const TAKEOVER_CONTRACT = { name: 'takeover', version: 1 } as const;

export type Result<T, E extends string> = { ok: true; value: T } | { ok: false; error: E; detail: string };

// ---- §1 Freshness ----------------------------------------------------------------------------------------------
export type FreshnessCheckId = 'head' | 'branch' | 'tree-vs-snapshot' | 'files-since-ledger' | 'new-records' | 'lease';
export const FRESHNESS_CHECKS: readonly FreshnessCheckId[] =
  Object.freeze(['head', 'branch', 'tree-vs-snapshot', 'files-since-ledger', 'new-records', 'lease']);
export type ChangeKind = 'head-moved' | 'branch-changed' | 'tree-differs-from-snapshot' | 'file-changed'
  | 'new-records' | 'lease-changed' | 'lease-stale';
export const CHANGE_KINDS: readonly ChangeKind[] = Object.freeze(['head-moved', 'branch-changed',
  'tree-differs-from-snapshot', 'file-changed', 'new-records', 'lease-changed', 'lease-stale']);
export type ChangeSourceKind = 'agent-edit-tool' | 'agent-shell-window' | 'agent-mcp' | 'cursor-tab' | 'hub-restore'
  | 'unknown';
export interface ChangeSource { kind: ChangeSourceKind; app: App | null; sessionId: string | null }
export type ConflictKind = 'ledger-vs-tree' | 'branch-mismatch' | 'two-sources-one-file' | 'records-after-verify';
export const CONFLICT_KINDS: readonly ConflictKind[] =
  Object.freeze(['ledger-vs-tree', 'branch-mismatch', 'two-sources-one-file', 'records-after-verify']);
export type NotRunReason = 'no-baseline' | 'source-unavailable' | 'git-failed' | 'degraded-read-only' | 'blocked';
export const NOT_RUN_REASONS: readonly NotRunReason[] =
  Object.freeze(['no-baseline', 'source-unavailable', 'git-failed', 'degraded-read-only', 'blocked']);
export interface FreshnessChange { kind: ChangeKind; path: string | null; source: ChangeSource | null; count: number }
export interface FreshnessConflict { kind: ConflictKind; detail: string }
export interface FreshnessResultV1 {
  v: 1; status: 'fresh' | 'changed' | 'conflicting'; checkedAt: number;
  against: { head: string | null; branch: string | null; snapshot: string | null; ledgerAt: number | null };
  current: { head: string | null; branch: string | null; dirty: boolean | null };
  changes: FreshnessChange[];
  conflicts: FreshnessConflict[];
  checksRun: FreshnessCheckId[];
  checksNotRun: { check: FreshnessCheckId; reason: NotRunReason }[];
}

// ---- §2 Interruption and recovery ------------------------------------------------------------------------------
export type Lifecycle = 'active' | 'idle' | 'interrupted' | 'ended';
export const LIFECYCLES: readonly Lifecycle[] = Object.freeze(['active', 'idle', 'interrupted', 'ended']);
export type InterruptReason = 'claude-session-end-without-stop' | 'claude-no-final-result'
  | 'codex-model-error-no-stop' | 'idle-timeout';
export const INTERRUPT_REASONS: readonly InterruptReason[] = Object.freeze(['claude-session-end-without-stop',
  'claude-no-final-result', 'codex-model-error-no-stop', 'idle-timeout']);
export interface SessionVerdict { lifecycle: Lifecycle; interrupt: InterruptReason | null; turnOpen: boolean;
  lastEventAt: number | null; evidence: string[] }
export type HalfDoneKind = 'tool-call-without-result' | 'command-without-exit-code' | 'edit-differs-from-intended'
  | 'risky-unknown-effect';
export const HALF_DONE_KINDS: readonly HalfDoneKind[] = Object.freeze(['tool-call-without-result',
  'command-without-exit-code', 'edit-differs-from-intended', 'risky-unknown-effect']);
export interface HalfDone { kind: HalfDoneKind; ref: string; path: string | null; tool: string | null;
  session: { app: App; sessionId: string } | null }       // the session it came from (access decisions, v3)
export interface RecoveryItem {
  item: string; title: string; state: WorkItemState; because: string[]; provenance: ProvenanceKind;
  session?: { app: App; sessionId: string } | null;         // set on M9's own half-done items (v3)
  sourceRefs: string[]; verifiedAgainst: { commit: string | null; at: number } | null;
  resolution: { kind: 'resolved' | 'deferred'; at: number } | null;
}
export interface RecoveryReportV1 {
  v: 1; task: string | null;
  sessions: { app: App; sessionId: string; verdict: SessionVerdict }[];
  halfDone: HalfDone[]; items: RecoveryItem[];
  counts: Record<WorkItemState, number>; unresolvedUncertain: string[];
}

// ---- §4 Health and takeover ------------------------------------------------------------------------------------
export type HealthCheckId = 'hook-availability' | 'daemon-socket' | 'mcp-connectivity' | 'context-freshness'
  | 'isolation-layers';
export const HEALTH_CHECK_IDS: readonly HealthCheckId[] = Object.freeze(['hook-availability', 'daemon-socket',
  'mcp-connectivity', 'context-freshness', 'isolation-layers']);
export type HealthFailReason = 'no-hook-event' | 'hook-event-stale' | 'codex-hooks-untrusted-or-missing'
  | 'cursor-blocked' | 'socket-down' | 'socket-unexpected-reply' | 'mcp-ping-failed' | 'packet-missing'
  | 'packet-invalid' | 'packet-behind-events' | 'packet-commit-not-head' | 'freshness-conflicting'
  | 'freshness-incomplete' | 'no-prior-context' | 'probe-error';
export const HEALTH_FAIL_REASONS: readonly HealthFailReason[] = Object.freeze(['no-hook-event', 'hook-event-stale',
  'codex-hooks-untrusted-or-missing', 'cursor-blocked', 'socket-down', 'socket-unexpected-reply', 'mcp-ping-failed',
  'packet-missing', 'packet-invalid', 'packet-behind-events', 'packet-commit-not-head', 'freshness-conflicting',
  'freshness-incomplete', 'no-prior-context', 'probe-error']);
export interface HealthCheck { id: HealthCheckId; required: boolean; status: 'ok' | 'failed' | 'not-applicable';
  evidence: string; reason: HealthFailReason | null }
export interface HealthReportV1 { v: 1; app: App; worktreeId: string; overall: 'ok' | 'degraded';
  checks: HealthCheck[]; failed: HealthCheckId[]; checkedAt: number }

export type IsolationLabel = 'not-restricted' | 'isolated' | 'hooks-only (not isolated)';
export type BriefingSection = 'health' | 'freshness' | 'request' | 'plan' | 'items' | 'decisions' | 'changes'
  | 'tests' | 'questions' | 'lease' | 'isolation' | 'sources';
export const BRIEFING_SECTIONS: readonly BriefingSection[] = Object.freeze(['health', 'freshness', 'request', 'plan',
  'items', 'decisions', 'changes', 'tests', 'questions', 'lease', 'isolation', 'sources']);

export interface LeaseHolder { app: App; sessionId: string; acquiredAt: number; heartbeatAt: number; expiresAt: number }
export type LeaseResult =
  | { granted: true; worktreeId: string; holder: LeaseHolder; previous: LeaseHolder | null;
      via: 'missing' | 'own' | 'expired' | 'idle' | 'holder-ended' | 'holder-interrupted' | 'invalid-replaced' }
  | { granted: false; reason: 'held-by-active' | 'no-session' | 'io-error'; holder: LeaseHolder | null;
      suggestion: string | null };

export type TakeoverStatus = 'complete' | 'degraded' | 'refused';
export type RefusedBecause = 'lease-held-by-active' | 'no-task' | 'ambiguous-task' | 'policy-denied' | 'worktree-unknown';
/** Effective trust, decided INSIDE M9 (contract §4a) from the derived identity — never from a claim. */
export type CallerTrust = 'agent' | 'user' | 'unknown';
/** M9's projection of M10's DERIVED CallerIdentity + caller project (m10-functions v3 §1). `cwd` is the cwd of the
 *  agent's own process (or the user's peer), never the claim; `projectRoot` is the M5 project root of that cwd, or null. */
export interface CallerIdentityInput { kind: 'agent' | 'user' | 'unknown'; proven: boolean; cwd: string | null; projectRoot: string | null }
export interface TakeoverRequest { worktreePath: string; to: { app: App; sessionId: string | null };
  surface: 'mcp' | 'cli' | 'app' | 'auto'; maxBytes?: number; identity?: CallerIdentityInput /* missing → unknown */ }
export interface VerifyResultV1 { v: 1; freshness: FreshnessResultV1 | null; health: HealthReportV1 | null;
  verifiedWritten: boolean; blockedBy: string[];
  briefingDelta: { text: string; bytes: number; refs: string[] } | null;   // m10 v3 row 2 content field
  error: 'worktree-unknown' | 'no-lease' | 'identity-unproven' | null }
export interface TakeoverResultV1 {
  v: 1; status: TakeoverStatus; handoff: 'complete' | 'incomplete';
  refusedBecause: RefusedBecause | null;
  health: HealthReportV1;
  freshness: FreshnessResultV1 | null;
  recovery: RecoveryReportV1 | null;
  briefing: { text: string; bytes: number; sections: BriefingSection[]; refs: string[]; truncated: boolean } | null;
  lease: LeaseResult | null;
  snapshot: { pinned: string | null; error: string | null };
  editGate: { enforcement: 'on' | 'off'; verifiedWritten: boolean; blockedBy: string[] };
  isolation: IsolationLabel;
  handoffId: string; auditId: string | null;
}

/** Every degraded or refused briefing starts with this (contract §4). */
export const DEGRADED_PREFIX = 'AI Hub: DEGRADED handoff (incomplete)';

export interface LaunchPlanV1 { v: 1; app: App; kind: 'clipboard' | 'command'; verified: boolean; text: string;
  argv: string[] | null; note: string }

// ---- validators ------------------------------------------------------------------------------------------------
type Obj = Record<string, unknown>;
class Invalid extends Error {}
const fail = (where: string): never => { throw new Invalid(where); };
const obj = (x: unknown, w: string): Obj => (typeof x === 'object' && x !== null && !Array.isArray(x) ? x as Obj : fail(w));
const arr = (x: unknown, w: string): unknown[] => (Array.isArray(x) ? x : fail(w));
const int = (x: unknown, w: string): number => (Number.isSafeInteger(x) ? x as number : fail(w));
const str = (x: unknown, w: string): string => (typeof x === 'string' ? x : fail(w));
const bool = (x: unknown, w: string): boolean => (typeof x === 'boolean' ? x : fail(w));
const nul = <T>(x: unknown, f: (y: unknown, w: string) => T, w: string): T | null => (x === null ? null : f(x, w));
const oneOf = <T extends string>(x: unknown, xs: readonly T[], w: string): T =>
  (typeof x === 'string' && (xs as readonly string[]).includes(x) ? x as T : fail(w));
const app = (x: unknown, w: string): App => oneOf(x, APPS, w);
function run<T>(f: () => T): Result<T, 'invalid'> {
  try { return { ok: true, value: f() }; } catch (e) {
    if (e instanceof Invalid) return { ok: false, error: 'invalid', detail: `invalid field: ${e.message}` };
    throw e;
  }
}

function checkFreshness(x: unknown): FreshnessResultV1 {
  const o = obj(x, 'freshness');
  if (o.v !== 1) fail('freshness.v');
  oneOf(o.status, ['fresh', 'changed', 'conflicting'] as const, 'freshness.status');
  int(o.checkedAt, 'freshness.checkedAt');
  const a = obj(o.against, 'against');
  nul(a.head, str, 'against.head'); nul(a.branch, str, 'against.branch'); nul(a.snapshot, str, 'against.snapshot');
  nul(a.ledgerAt, int, 'against.ledgerAt');
  const c = obj(o.current, 'current');
  nul(c.head, str, 'current.head'); nul(c.branch, str, 'current.branch'); nul(c.dirty, bool, 'current.dirty');
  for (const ch of arr(o.changes, 'changes')) {
    const k = obj(ch, 'change');
    oneOf(k.kind, CHANGE_KINDS, 'change.kind'); nul(k.path, str, 'change.path'); int(k.count, 'change.count');
    if (k.source !== null) {
      const s = obj(k.source, 'change.source');
      oneOf(s.kind, ['agent-edit-tool', 'agent-shell-window', 'agent-mcp', 'cursor-tab', 'hub-restore', 'unknown'] as const,
        'source.kind');
      nul(s.app, app, 'source.app'); nul(s.sessionId, str, 'source.sessionId');
    }
  }
  for (const cf of arr(o.conflicts, 'conflicts')) {
    const k = obj(cf, 'conflict'); oneOf(k.kind, CONFLICT_KINDS, 'conflict.kind'); str(k.detail, 'conflict.detail');
  }
  const ran = arr(o.checksRun, 'checksRun').map((c2) => oneOf(c2, FRESHNESS_CHECKS, 'checksRun[]'));
  const notRun = arr(o.checksNotRun, 'checksNotRun').map((n) => {
    const k = obj(n, 'checksNotRun[]');
    oneOf(k.reason, NOT_RUN_REASONS, 'checksNotRun.reason');
    return oneOf(k.check, FRESHNESS_CHECKS, 'checksNotRun.check');
  });
  if (o.status === 'fresh' && (notRun.length > 0 || ran.length !== FRESHNESS_CHECKS.length
    || (o.changes as unknown[]).length > 0 || (o.conflicts as unknown[]).length > 0)) fail('fresh-with-gaps');
  if (o.status === 'conflicting' && (o.conflicts as unknown[]).length === 0) fail('conflicting-without-conflict');
  return o as unknown as FreshnessResultV1;
}

function checkRecovery(x: unknown): RecoveryReportV1 {
  const o = obj(x, 'recovery');
  if (o.v !== 1) fail('recovery.v');
  nul(o.task, str, 'recovery.task');
  for (const s of arr(o.sessions, 'sessions')) {
    const k = obj(s, 'session'); app(k.app, 'session.app'); str(k.sessionId, 'session.sessionId');
    const v = obj(k.verdict, 'verdict');
    oneOf(v.lifecycle, LIFECYCLES, 'verdict.lifecycle'); nul(v.interrupt, (y, w) => oneOf(y, INTERRUPT_REASONS, w), 'verdict.interrupt');
    bool(v.turnOpen, 'verdict.turnOpen'); nul(v.lastEventAt, int, 'verdict.lastEventAt');
    arr(v.evidence, 'verdict.evidence').forEach((e) => str(e, 'verdict.evidence[]'));
  }
  for (const h of arr(o.halfDone, 'halfDone')) {
    const k = obj(h, 'halfDone[]'); oneOf(k.kind, HALF_DONE_KINDS, 'halfDone.kind'); str(k.ref, 'halfDone.ref');
    nul(k.path, str, 'halfDone.path'); nul(k.tool, str, 'halfDone.tool');
  }
  const uncertain = new Set<string>();
  for (const it of arr(o.items, 'items')) {
    const k = obj(it, 'item');
    const id = str(k.item, 'item.item'); str(k.title, 'item.title');
    const st = oneOf(k.state, WORK_ITEM_STATES, 'item.state');
    oneOf(k.provenance, ['recorded', 'declared', 'inferred'] as const, 'item.provenance');
    arr(k.because, 'item.because').forEach((b) => str(b, 'item.because[]'));
    arr(k.sourceRefs, 'item.sourceRefs').forEach((b) => str(b, 'item.sourceRefs[]'));
    if (k.resolution !== null) {
      const r = obj(k.resolution, 'item.resolution');
      oneOf(r.kind, ['resolved', 'deferred'] as const, 'resolution.kind'); int(r.at, 'resolution.at');
    }
    if (st === 'uncertain' && k.resolution === null) uncertain.add(id);
  }
  const listed = arr(o.unresolvedUncertain, 'unresolvedUncertain').map((u) => str(u, 'unresolvedUncertain[]'));
  if (listed.length !== uncertain.size || !listed.every((u) => uncertain.has(u))) fail('unresolvedUncertain');
  const counts = obj(o.counts, 'counts');
  for (const s of WORK_ITEM_STATES) int(counts[s], `counts.${s}`);
  return o as unknown as RecoveryReportV1;
}

function checkHealth(x: unknown): HealthReportV1 {
  const o = obj(x, 'health');
  if (o.v !== 1) fail('health.v');
  app(o.app, 'health.app'); str(o.worktreeId, 'health.worktreeId'); int(o.checkedAt, 'health.checkedAt');
  const checks = arr(o.checks, 'health.checks').map((c) => {
    const k = obj(c, 'check');
    oneOf(k.id, HEALTH_CHECK_IDS, 'check.id'); bool(k.required, 'check.required');
    oneOf(k.status, ['ok', 'failed', 'not-applicable'] as const, 'check.status'); str(k.evidence, 'check.evidence');
    nul(k.reason, (y, w) => oneOf(y, HEALTH_FAIL_REASONS, w), 'check.reason');
    if ((k.status === 'failed') !== (k.reason !== null)) fail('check.reason-vs-status');
    // v3 (review I1): `required` is pinned per id, never self-declared; only mcp-connectivity may be not-applicable.
    if (k.required !== (k.id !== 'isolation-layers')) fail('check.required-pinned');
    if (k.status === 'not-applicable' && k.id !== 'mcp-connectivity') fail('check.not-applicable-only-mcp');
    return k as unknown as HealthCheck;
  });
  if (checks.map((c) => c.id).join() !== HEALTH_CHECK_IDS.join()) fail('health.checks-order');
  const failed = checks.filter((c) => c.required && c.status === 'failed').map((c) => c.id);
  if (arr(o.failed, 'health.failed').join() !== failed.join()) fail('health.failed');
  if (o.overall !== (failed.length > 0 ? 'degraded' : 'ok')) fail('health.overall');
  return o as unknown as HealthReportV1;
}

function checkTakeover(x: unknown): TakeoverResultV1 {
  const o = obj(x, 'takeover');
  if (o.v !== 1) fail('takeover.v');
  const status = oneOf(o.status, ['complete', 'degraded', 'refused'] as const, 'takeover.status');
  const handoff = oneOf(o.handoff, ['complete', 'incomplete'] as const, 'takeover.handoff');
  if ((handoff === 'complete') !== (status === 'complete')) fail('takeover.handoff-vs-status');
  const health = checkHealth(o.health);
  if (status === 'complete' && health.overall !== 'ok') fail('complete-with-degraded-health');
  if (o.freshness !== null) checkFreshness(o.freshness); else if (status === 'complete') fail('complete-without-freshness');
  if (status === 'complete') {                                       // v3 (review I1)
    const f = o.freshness as FreshnessResultV1;
    if (f.status === 'conflicting' || f.checksNotRun.length > 0) fail('complete-with-unverified-freshness');
    if (health.checks.find((c) => c.id === 'context-freshness')?.status !== 'ok') fail('complete-without-context-freshness');
  }
  if (o.recovery !== null) checkRecovery(o.recovery);
  nul(o.refusedBecause, (y, w) => oneOf(y, ['lease-held-by-active', 'no-task', 'ambiguous-task', 'policy-denied',
    'worktree-unknown'] as const, w), 'refusedBecause');
  if ((status === 'refused') !== (o.refusedBecause !== null)) fail('refusedBecause-vs-status');
  if (o.briefing !== null) {
    const b = obj(o.briefing, 'briefing');
    const text = str(b.text, 'briefing.text'); int(b.bytes, 'briefing.bytes'); bool(b.truncated, 'briefing.truncated');
    if (Buffer.byteLength(text, 'utf8') !== b.bytes) fail('briefing.bytes');
    arr(b.sections, 'briefing.sections').forEach((s) => oneOf(s, BRIEFING_SECTIONS, 'briefing.sections[]'));
    arr(b.refs, 'briefing.refs').forEach((s) => str(s, 'briefing.refs[]'));
    if (status !== 'complete' && !text.startsWith(DEGRADED_PREFIX)) fail('briefing.degraded-first-line');
    if (status !== 'complete' && /handoff complete/i.test(text)) fail('briefing.claims-complete');
  }
  if (o.lease !== null) {
    const l = obj(o.lease, 'lease'); bool(l.granted, 'lease.granted');
    if (status === 'complete' && l.granted !== true) fail('complete-without-lease');
  } else if (status === 'complete') fail('complete-without-lease');
  const snap = obj(o.snapshot, 'snapshot'); nul(snap.pinned, str, 'snapshot.pinned'); nul(snap.error, str, 'snapshot.error');
  if (status === 'complete' && snap.pinned === null) fail('complete-without-snapshot');
  const g = obj(o.editGate, 'editGate');
  oneOf(g.enforcement, ['on', 'off'] as const, 'editGate.enforcement'); bool(g.verifiedWritten, 'editGate.verifiedWritten');
  arr(g.blockedBy, 'editGate.blockedBy').forEach((s) => str(s, 'editGate.blockedBy[]'));
  oneOf(o.isolation, ['not-restricted', 'isolated', 'hooks-only (not isolated)'] as const, 'isolation');
  str(o.handoffId, 'handoffId'); nul(o.auditId, str, 'auditId');
  if (status === 'complete' && o.auditId === null) fail('complete-without-audit');
  return o as unknown as TakeoverResultV1;
}

export const validateFreshness = (x: unknown) => run(() => checkFreshness(x));
export const validateRecovery = (x: unknown) => run(() => checkRecovery(x));
export const validateHealth = (x: unknown) => run(() => checkHealth(x));
export const validateTakeoverResult = (x: unknown) => run(() => checkTakeover(x));
