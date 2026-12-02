// packages/daemon/src/fn/views.ts — the M8/M7 function rows as M10 handlers over the merged stores (m10-functions v6
// §4 rows 5–9, 12): get_plan, task_status, record_decision, resolve_item (M8 LedgerStore + decisions.ts) and
// explain_change, timeline (M7 AttributionStore). Every text field is decided per item with the M5 port (subject = the
// item's first session source); an item without one shows no text. M7 diffs and summaries do not exist yet: always
// null and `metadata-only` (the rows stay content rows, so every response is audited).
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import type { LedgerItemV1 } from '../../../core/src/contracts/ledger.ts';
import type { TaskIdentityV1 } from '../../../core/src/contracts/task.ts';
import { isApp } from '../../../core/src/types.ts';
import type { App, SessionRef, TaskId, Ulid } from '../../../core/src/types.ts';
import type { AttributionStore } from '../attribution/store.ts';
import { recordDecision, resolveItem } from '../ledger/decisions.ts';
import type { Clock, TextStorage } from '../ledger/decisions.ts';
import { LedgerError } from '../ledger/store.ts';
import type { LedgerStore } from '../ledger/store.ts';
import type { HistoryDeps } from './history.ts';
import type { AuditItem, ContentKind, FnContext, FnHandler, HandlerResult } from './invoke.ts';

export interface ViewDeps extends Pick<HistoryDeps, 'decide' | 'redact' | 'subject'> {
  ledger: LedgerStore;
  attributions: AttributionStore | null;          // null → explain_change/timeline unavailable
  clock: Clock;
  storage: TextStorage;                           // M5 storage rule for decision text (fn/bind.ts)
  worktreeIdOf(path: string): string | null;      // worktree root → M1 worktreeId; null when not a worktree
}
type Body<K extends LedgerItemV1['body']['kind']> = Extract<LedgerItemV1['body'], { kind: K }>;
interface Shown { text: string | null; decision: 'content' | 'metadata-only'; reason: string | null; item: AuditItem | null; redactions: number }

export function shownText(d: ViewDeps, ctx: FnContext, it: LedgerItemV1, text: string | null, kind: ContentKind): Shown {
  const none = (reason: string): Shown => ({ text: null, decision: 'metadata-only', reason, item: null, redactions: 0 });
  if (text === null) return none('withheld');
  const src = it.sources.find((s) => isApp(s.app) && typeof s.sessionId === 'string');
  if (!src) return none('no-session-source');
  const app = src.app as App;
  const sessionId = src.sessionId as string;
  const info = d.subject(app, sessionId);
  if (!info) return none('unknown-session');
  const dec = d.decide(ctx, { app, sessionId, kind, tainted: it.taint.tainted, info });
  if (dec.allow !== 'content') {
    return { ...none(dec.reason), item: { app, sessionId, recordId: null, kind, decision: dec.allow, releaseId: null, redactions: 0 } };
  }
  const r = d.redact(text);
  return { text: r.text, decision: 'content', reason: null, redactions: r.count,
    item: { app, sessionId, recordId: null, kind, decision: 'content', releaseId: dec.releaseId, redactions: r.count } };
}

type Pick1 = { ok: true; task: TaskIdentityV1 } | (HandlerResult & { ok: false });
function taskOf(d: ViewDeps, worktree: unknown, taskId: unknown): Pick1 {
  const wt = typeof worktree === 'string' ? d.worktreeIdOf(worktree) : null;
  if (wt === null) return { ok: false, code: 'not-found' };
  const all = d.ledger.tasksOf(wt);
  if (typeof taskId === 'string') {
    const t = all.find((x) => x.id === taskId);
    return t ? { ok: true, task: t } : { ok: false, code: 'not-found', reason: 'task' };
  }
  const active = all.filter((t) => t.status === 'active');
  if (active.length === 0) return { ok: false, code: 'no-task' };
  if (active.length > 1) return { ok: false, code: 'ambiguous-task' };
  return { ok: true, task: active[0] };
}
const taskView = (t: TaskIdentityV1) => ({ id: t.id, branch: t.key.branch, status: t.status, openedAt: t.openedAt });
const boundSession = (ctx: FnContext): SessionRef | null =>
  isApp(ctx.identity.app) && ctx.identity.sessionId !== null ? { app: ctx.identity.app, sessionId: ctx.identity.sessionId, transcriptPath: null } : null;
function ledgerFailure(e: unknown): HandlerResult {
  if (e instanceof LedgerError) return e.code === 'invalid-input' ? { ok: false, code: 'invalid-input' } : { ok: false, code: 'not-found' };
  throw e;
}

export function getPlan(d: ViewDeps): FnHandler {
  return (ctx, input) => {
    const t = taskOf(d, input.worktree, input.taskId);
    if (!t.ok) return t;
    const cur = d.ledger.current(t.task.id);
    const plan = cur.filter((i) => i.body.kind === 'plan').at(-1) ?? null;
    const items: AuditItem[] = [];
    let redactions = 0;
    const steps = plan === null ? [] : cur
      .filter((i) => i.body.kind === 'plan-step' && (i.body as Body<'plan-step'>).planId === plan.id)
      .sort((a, b) => (a.body as Body<'plan-step'>).index - (b.body as Body<'plan-step'>).index)
      .map((i) => {
        const b = i.body as Body<'plan-step'>;
        const s = shownText(d, ctx, i, b.text, 'plan');
        if (s.item) items.push(s.item);
        redactions += s.redactions;
        return { id: i.id, index: b.index, status: b.status, provenance: i.provenance, text: s.text, decision: s.decision, reason: s.reason };
      });
    const pb = plan === null ? null : plan.body as Body<'plan'>;
    return { ok: true, items, redactions, data: { v: 1, task: taskView(t.task),
      plan: plan === null ? null : { id: plan.id, format: pb!.format, provenance: plan.provenance, steps } } };
  };
}

export function taskStatus(d: ViewDeps): FnHandler {
  return (ctx, input) => {
    const t = taskOf(d, input.worktree, input.taskId);
    if (!t.ok) return t;
    const counts = { done: 0, probablyDone: 0, uncertain: 0, remaining: 0 };
    const items: AuditItem[] = [];
    let redactions = 0;
    const out = d.ledger.current(t.task.id).filter((i) => i.body.kind === 'work-item').map((i) => {
      const b = i.body as Body<'work-item'>;
      if (b.state === 'done') counts.done++;
      else if (b.state === 'probably-done') counts.probablyDone++;
      else if (b.state === 'uncertain') counts.uncertain++;
      else counts.remaining++;
      const s = shownText(d, ctx, i, b.title, 'plan');
      if (s.item) items.push(s.item);
      redactions += s.redactions;
      return { id: i.id, state: b.state, because: b.because, provenance: i.provenance,
        resolution: b.resolution ? { kind: b.resolution.kind, at: b.resolution.at } : null,
        title: s.text, decision: s.decision, reason: s.reason };
    });
    return { ok: true, items, redactions, data: { v: 1, task: taskView(t.task), items: out, lease: null, counts } };
  };
}

export function recordDecisionFn(d: ViewDeps): FnHandler {
  return (ctx, input) => {
    const by = boundSession(ctx);
    if (!by) return { ok: false, code: 'policy-denied', reason: 'no-bound-session' };
    const t = taskOf(d, input.worktree, undefined);
    if (!t.ok) return t;
    if (input.supersedes !== undefined) {
      const prev = d.ledger.getItem(input.supersedes as string);
      if (!prev || prev.task !== t.task.id || prev.body.kind !== 'decision') return { ok: false, code: 'not-found', reason: 'item' };
    }
    try {
      const it = recordDecision(d.ledger, d.clock, d.storage, { task: t.task.id as TaskId, text: input.text as string, by,
        supersedes: (input.supersedes as Ulid | undefined) ?? null });
      return { ok: true, items: [], redactions: 0, data: { v: 1, itemId: it.id, task: t.task.id, provenance: 'declared' } };
    } catch (e) { return ledgerFailure(e); }
  };
}

export function resolveItemFn(d: ViewDeps): FnHandler {
  return (ctx, input) => {
    const by = boundSession(ctx);
    if (!by) return { ok: false, code: 'policy-denied', reason: 'no-bound-session' };
    const prev = d.ledger.getItem(input.itemId as string);
    const task = prev ? d.ledger.getTask(prev.task) : null;
    if (!prev || !task || task.key.repoId !== ctx.callerProject) return { ok: false, code: 'not-found' };
    try {
      const it = resolveItem(d.ledger, d.clock, prev.id, { kind: input.resolution as 'resolved' | 'deferred', by,
        note: (input.note as string | undefined) ?? null });
      // M9 owns state/verified: the agent runs verify_context next (blockedBy/verifiedWritten are M9's answer there)
      return { ok: true, items: [], redactions: 0, data: { v: 1, itemId: it.id, resolution: input.resolution, blockedBy: [], verifiedWritten: false } };
    } catch (e) { return ledgerFailure(e); }
  };
}

const sourceView = (s: AttributionV1['source']) => ({ kind: s.kind, app: 'app' in s ? s.app : null,
  sessionId: 'sessionId' in s ? s.sessionId : null, tool: 'tool' in s ? s.tool : null });
const CURSOR = /^\d{1,16}$/;

export function explainChange(d: ViewDeps): FnHandler {
  return (_ctx, input) => {
    if (!d.attributions) return { ok: false, code: 'unavailable', reason: 'not-implemented' };
    const wt = d.worktreeIdOf(input.worktree as string);
    if (wt === null) return { ok: false, code: 'not-found' };
    const all = d.attributions.history(wt, input.path as string, (input.since as number | undefined) ?? 0).reverse();
    const limit = input.limit as number;
    const changes = all.slice(0, limit).map((a) => ({ at: a.at, change: a.change, source: sourceView(a.source), confidence: a.confidence,
      revertOf: a.revertOf ? { snapshot: a.revertOf.snapshot, snapshotAt: a.revertOf.snapshotAt } : null,
      conflict: a.conflict ? { sources: a.conflict.otherSources.map(sourceView), windowMs: a.conflict.windowMs } : null,
      snapshot: null, diff: null, decision: 'metadata-only', reason: 'diff-unavailable' }));
    const truncated = all.length > limit;
    return { ok: true, items: [], redactions: 0, truncated, data: { v: 1, path: input.path, truncated, changes } };
  };
}

export function timeline(d: ViewDeps): FnHandler {
  return (_ctx, input) => {
    if (!d.attributions) return { ok: false, code: 'unavailable', reason: 'not-implemented' };
    const wt = d.worktreeIdOf(input.worktree as string);
    if (wt === null) return { ok: false, code: 'not-found' };
    if (input.cursor !== undefined && !CURSOR.test(String(input.cursor))) return { ok: false, code: 'invalid-input' };
    const since = (input.since as number | undefined) ?? 0;
    const after = input.cursor !== undefined ? Math.max(Number(input.cursor), since - 1) : since - 1;   // cursor = last `at` returned
    const until = input.until as number | undefined;
    const limit = input.limit as number;
    const rows = d.attributions.since(wt, after, limit + 1).filter((a) => until === undefined || a.at <= until);
    const page = rows.slice(0, limit);
    const more = rows.length > limit;
    const entries = page.map((a) => { const s = sourceView(a.source); return { at: a.at, atSource: 'recorded', app: s.app, sessionId: s.sessionId,
      kind: a.change, tool: s.tool, paths: [a.path], summary: null, decision: 'metadata-only', reason: 'summary-unavailable' }; });
    return { ok: true, items: [], redactions: 0, truncated: more, data: { v: 1, nextCursor: more ? String(page.at(-1)!.at) : null, truncated: more, entries } };
  };
}
