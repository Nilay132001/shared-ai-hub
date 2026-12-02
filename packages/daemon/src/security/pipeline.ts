// packages/daemon/src/security/pipeline.ts — the M5 content path for one session, called by M3's reconciler once M5 is in
// (m5-policy.md §3, §9): never-ingest (by id AND by import source) and the per-app gate first (nothing read), then taint
// (prior state + spool flags + marker + records, in source order), the storage decision per record, INSERT, the
// retroactive taint pass and its fan-out to the content sinks.
import type { DatabaseSync } from 'node:sqlite';
import type { RedactContext } from '../../../core/src/redact.ts';
import type { App } from '../../../core/src/types.ts';
import { decideRecordStorage } from '../../../core/src/security/content.ts';
import type { GateState } from '../../../core/src/security/gate-types.ts';
import { historyGateOpen } from '../../../core/src/security/gate-types.ts';
import type { NeverIngestList } from '../../../core/src/security/never-ingest.ts';
import type { PolicyView, StoreKind } from '../../../core/src/security/policy.ts';
import type { SpoolView, TaintInput, TaintMarkerView, TaintRules, TaintState } from '../../../core/src/security/taint.ts';
import { createTaintTracker } from '../../../core/src/security/taint.ts';
import { applyTaint, loadTaint, markStoreKind, storeRecords } from './store.ts';
import type { ContentSink, RecordRow } from './store.ts';

export interface SessionContentInput {
  app: App; sessionId: string; projectRoot: string | null; store: StoreKind; drift: boolean;
  /** M4 `HubSessionMeta.imported` (review I5): a thread imported from a listed session is never read. */
  importedFrom: { app: App; externalSessionId: string | null } | null;
  items: Iterable<TaintInput & { recordId: string }>;      // M4 items mapped by toTaintInput, in source order
  spool: readonly SpoolView[];                             // this session's spool events with flags (M3 `events`)
  marker: TaintMarkerView | null;                          // M2 state/taint/<sessionKey>.json, if present
  /** True only when `spool` and `marker` come from real feeds. A real store without them is metadata only (impl review
   *  I3): a hook-flagged call the transcript scan cannot see would otherwise be stored untainted. */
  hookFlagsWired?: boolean;
}
export interface PipelineCtx { view: PolicyView; gate: GateState; never: NeverIngestList | null; rules: TaintRules;
                               redactCtx: RedactContext; now: number; sinks?: readonly ContentSink[] }
export type SessionContentResult =
  | { read: false; why: 'never-ingest' | 'gate-closed' }
  | { read: true; stored: number; taint: TaintState; retroTainted: number; durable: boolean };

export function ingestSessionContent(db: DatabaseSync, s: SessionContentInput, ctx: PipelineCtx): SessionContentResult {
  // never-ingest wins over everything; a missing/invalid list blocks every non-synthetic store (m5-policy.md §6)
  const ext = s.importedFrom?.externalSessionId ?? null;
  if (ctx.never === null ? s.store !== 'synthetic'
    : ctx.never.has(s.app, s.sessionId) || (ext !== null && ctx.never.hasImportSource(ext))) return { read: false, why: 'never-ingest' };
  if (s.store === 'real' && !historyGateOpen(ctx.gate, s.app)) return { read: false, why: 'gate-closed' };
  markStoreKind(db, s.app, s.sessionId, s.store);
  const tracker = createTaintTracker({ app: s.app, sessionId: s.sessionId }, ctx.rules, loadTaint(db, s.app, s.sessionId));
  if (s.marker !== null) tracker.observeMarker(s.marker);
  const access = ctx.view.project(s.projectRoot).access;
  const rows: RecordRow[] = [];
  const pendingSpool = [...s.spool];
  const unwired = s.store === 'real' && s.hookFlagsWired !== true;   // fail closed (impl review I3)
  let lastAt = 0;
  for (const item of s.items) {
    const obs = tracker.observe(item);
    // spool flags whose time has come are fed after the record they may belong to, so linking by tool_use_id works
    for (let i = pendingSpool.length - 1; i >= 0; i--) {
      if (item.at === null || pendingSpool[i].at <= item.at) { tracker.observeSpool(pendingSpool[i]); pendingSpool.splice(i, 1); }
    }
    const tainted = obs.tainted || tracker.isTainted(item.offset, item.at);
    const d = decideRecordStorage({ app: s.app, input: item, tainted, access, store: s.store, gate: ctx.gate, drift: s.drift || unwired, redactCtx: ctx.redactCtx });
    if (item.at !== null) lastAt = item.at;
    rows.push({ recordId: item.recordId, offset: item.offset, at: item.at ?? lastAt, atSource: item.at === null ? 'fallback' : 'recorded',
      kind: item.kind, text: d.text, tainted: d.tainted });
  }
  for (const e of pendingSpool) tracker.observeSpool(e);
  const stored = storeRecords(db, s.app, s.sessionId, rows, ctx.now);
  const taint = tracker.state();
  const retro = applyTaint(db, s.app, s.sessionId, taint, ctx.now, ctx.sinks ?? []);
  return { read: true, stored, taint, retroTainted: retro.changed, durable: retro.durable };
}
