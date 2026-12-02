// packages/daemon/src/takeover/recovery.ts — Task 9.3: recovery classification (spec §6.2; contracts/m9-takeover.md §2).
// Item states come from M8's classifyWorkItem (injected, never recomputed here). M9 adds what M8 cannot see on its own:
// half-done operations from the transcript records (M4) and the spool (M2), and forces every item linked to one to
// `uncertain`. A half-done operation with no linked item becomes its own `uncertain` item (provenance `inferred`),
// carrying the session it came from so its title (tool + path) is access-checked like any other entry (review I5).
import { createHash } from 'node:crypto';
import { WORK_ITEM_STATES, type App, type ProvenanceKind, type WorkItemState } from '../../../core/src/types.ts';
import type { HalfDone, RecoveryItem, RecoveryReportV1 } from '../../../core/src/contracts/takeover.ts';
import { classifySession, type InterruptionConfig, type SpoolEventView, type TranscriptTail } from './interruption.ts';

/** M9's projection of M4 tool records for one session. `ref` = 'record:<M4 NormalisedRecord.id>'; `at` = record time. */
export interface ToolCallView { ref: string; toolUseId: string | null; tool: string; shell: boolean; path: string | null; at?: number | null }
export interface ToolResultView { toolUseId: string | null; exitCode: number | null }
export interface SessionInput {
  app: App; sessionId: string;
  events: SpoolEventView[];               // M3 `events` rows of this session
  tail: TranscriptTail | null;             // M4 tail, null when no adapter data
  calls: ToolCallView[]; results: ToolResultView[];
}
/** M9's projection of an M8 work item; `evidence` is opaque here and handed back to M8's classifier. */
export interface LedgerWorkItemView<E> {
  id: string; title: string; provenance: ProvenanceKind; evidence: E; sourceRefs: string[];
  verifiedAgainst: { commit: string | null; at: number } | null;
  resolution: { kind: 'resolved' | 'deferred'; at: number } | null;
}
export interface RecoveryInput<E> {
  task: string | null; now: number; sessions: SessionInput[];
  items: LedgerWorkItemView<E>[];
  editMismatches: { ref: string; path: string; tool: string | null; session: { app: App; sessionId: string } | null }[];
  classify: (e: E) => { state: WorkItemState; because: string[] };        // M8 classifyWorkItem
  /** Resolutions recorded (M8 resolve_item) for M9's own half-done items, keyed by `halfDoneItemId(ref)`. */
  halfDoneResolutions?: Record<string, { kind: 'resolved' | 'deferred'; at: number }>;
  interruption?: InterruptionConfig;
}

const RISKY_FLAG = /^risky:/;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Reserved prefix of M9 half-done item ids (re-review N4). As a ULID time it decodes to about the year 2667, so no
 *  real ledger ULID (minted from the clock) starts with it: M8/M10 can tell an M9 item from a ledger item. */
export const HALFDONE_ID_PREFIX = '0M9H';
export const isHalfDoneItemId = (id: string) => /^0M9H[0-9A-HJKMNP-TV-Z]{22}$/.test(id);
/** Stable, ULID-SHAPED id (26 Crockford chars) of the item M9 adds for an unlinked half-done operation: same ref →
 *  same id on every takeover; accepted where M10/M8 expect a ULID (review I6b); `HALFDONE_ID_PREFIX` + 22 chars of
 *  sha256(ref). The item is also marked by provenance `inferred` and `because: half-done:<kind>`. */
export function halfDoneItemId(ref: string): string {
  const h = createHash('sha256').update(`m9-halfdone\0${ref}`).digest();
  let out = HALFDONE_ID_PREFIX;
  for (let i = 0; i < 22; i++) out += CROCKFORD[h[i] % 32];
  return out;
}

/** Spool-only pairing: an allowed PreToolUse with no later PostToolUse of the same tool in the session (FIFO, best effort). */
function unpairedSpoolCalls(events: SpoolEventView[]): SpoolEventView[] {
  const sorted = [...events].sort((a, b) => a.at - b.at);
  const open: SpoolEventView[] = [];
  for (const e of sorted) {
    if (e.event === 'PreToolUse' && e.decision === 'allow') open.push(e);
    if (e.event === 'PostToolUse') {
      const i = open.findIndex((o) => o.tool === e.tool);
      if (i >= 0) open.splice(i, 1);
    }
  }
  return open;
}

export function halfDoneOf(s: SessionInput): HalfDone[] {
  const out: HalfDone[] = [];
  const session = { app: s.app, sessionId: s.sessionId };
  const resultById = new Map<string, ToolResultView>();
  for (const r of s.results) if (r.toolUseId !== null) resultById.set(r.toolUseId, r);
  for (const c of s.calls) {
    const r = c.toolUseId === null ? undefined : resultById.get(c.toolUseId);
    if (r === undefined) out.push({ kind: 'tool-call-without-result', ref: c.ref, path: c.path, tool: c.tool, session });
    else if (c.shell && r.exitCode === null) out.push({ kind: 'command-without-exit-code', ref: c.ref, path: c.path, tool: c.tool, session });
  }
  // The transcript covers spool calls up to its newest call; newer spool calls it has not caught up with still count
  // (review M5: time window instead of all-or-nothing).
  const covered = s.calls.reduce((m, c) => Math.max(m, c.at ?? Infinity), -Infinity);   // a call without a time covers all
  for (const e of unpairedSpoolCalls(s.events)) {
    const risky = e.flags.some((f) => RISKY_FLAG.test(f));
    if (risky) out.push({ kind: 'risky-unknown-effect', ref: `event:${e.id}`, path: null, tool: e.tool, session });
    else if (e.at > covered) out.push({ kind: 'tool-call-without-result', ref: `event:${e.id}`, path: null, tool: e.tool, session });
  }
  return out;
}

export function buildRecovery<E>(inp: RecoveryInput<E>): RecoveryReportV1 {
  const sessions = inp.sessions.map((s) => ({
    app: s.app, sessionId: s.sessionId, verdict: classifySession(s.app, s.events, s.tail, inp.now, inp.interruption),
  }));
  const halfDone: HalfDone[] = [
    ...inp.sessions.flatMap(halfDoneOf),
    ...inp.editMismatches.map((m) => ({ kind: 'edit-differs-from-intended' as const, ref: m.ref, path: m.path, tool: m.tool, session: m.session })),
  ];
  const linked = new Set<string>();
  const items: RecoveryItem[] = inp.items.map((it) => {
    const c = inp.classify(it.evidence);
    const hits = halfDone.filter((h) => it.sourceRefs.includes(h.ref));
    hits.forEach((h) => linked.add(h.ref));
    const state: WorkItemState = hits.length > 0 ? 'uncertain' : c.state;
    const because = [...c.because, ...hits.map((h) => `half-done:${h.kind}`)];
    return { item: it.id, title: it.title, state, because, provenance: it.provenance, sourceRefs: [...it.sourceRefs],
      verifiedAgainst: it.verifiedAgainst, resolution: it.resolution };
  });
  for (const h of halfDone) {
    if (linked.has(h.ref)) continue;
    linked.add(h.ref);
    const id = halfDoneItemId(h.ref);
    items.push({ item: id, title: `Unfinished ${h.tool ?? 'operation'}${h.path ? ` on ${h.path}` : ''} (${h.kind})`,
      state: 'uncertain', because: [`half-done:${h.kind}`], provenance: 'inferred', session: h.session, sourceRefs: [h.ref],
      verifiedAgainst: null, resolution: inp.halfDoneResolutions?.[id] ?? null });
  }
  const counts = Object.fromEntries(WORK_ITEM_STATES.map((s) => [s, 0])) as Record<WorkItemState, number>;
  for (const it of items) counts[it.state]++;
  const unresolvedUncertain = items.filter((it) => it.state === 'uncertain' && it.resolution === null).map((it) => it.item);
  return { v: 1, task: inp.task, sessions, halfDone, items, counts, unresolvedUncertain };
}
