// packages/core/src/contracts/ledger.ts — ledger items and provenance (contract m8-ledger.md §2). Pure.
// The provenance rules P1–P10 are enforced here (parseLedgerItem) and again by the store before every insert.
// Free text never lives in the immutable item row: the store keeps it in `item_text`, which M5's retroactive taint and
// purge may remove (contract m8-ledger.md §2a); a removed text reads back as null.
import { isApp, WORK_ITEM_STATES } from '../types.ts';
import type { App, Provenance, ProvenanceKind, SessionRef, TaskId, Ulid, WorkItemState } from '../types.ts';
import type { WorkItemEvidence, WorkItemResolution } from './work-item.ts';

export const LEDGER_CONTRACT = Object.freeze({ name: 'ledger', version: 1 });

export type SourceKind = 'record' | 'spool-event' | 'commit' | 'snapshot' | 'attribution' | 'declaration' | 'user-confirmation';
export const PRIMARY_SOURCES: readonly SourceKind[] = Object.freeze(['record', 'spool-event', 'commit', 'user-confirmation'] as const);
export interface SourceLink {
  kind: SourceKind; app: App | null; sessionId: string | null; recordId: string | null; spoolEventId: string | null;
  commit: string | null; snapshot: string | null; attribution: string | null; at: number | null;
}
export type LedgerKind = 'user-request' | 'plan' | 'plan-step' | 'decision' | 'commit' | 'test-run' | 'diff' | 'work-item' | 'open-question';
export type PlanFormat = 'claude-exitplan' | 'claude-write' | 'codex-update_plan' | 'cursor-plan-md';
export type LedgerBody =
  | { kind: 'user-request'; text: string | null }
  | { kind: 'plan'; format: PlanFormat; path: string | null; steps: number }
  | { kind: 'plan-step'; text: string | null; planId: Ulid; index: number; status: 'pending' | 'in_progress' | 'completed' | null }
  | { kind: 'decision'; text: string | null; by: SessionRef | 'user' }
  | { kind: 'commit'; sha: string; subject: string | null }
  | { kind: 'test-run'; command: string | null; exitCode: number | null; summaryLine: string | null }
  | { kind: 'diff'; paths: string[]; attributions: Ulid[] }
  | { kind: 'work-item'; title: string; state: WorkItemState; because: string[]; evidence: WorkItemEvidence; resolution: WorkItemResolution | null }
  | { kind: 'open-question'; text: string | null };

/** The free-text fields of each body kind: stored in `item_text`, never in `items`, nullable everywhere. */
export const TEXT_FIELDS: Readonly<Record<LedgerKind, readonly string[]>> = Object.freeze({
  'user-request': ['text'], plan: [], 'plan-step': ['text'], decision: ['text'], commit: ['subject'],
  'test-run': ['command', 'summaryLine'], diff: [], 'work-item': [], 'open-question': ['text'],
});
/** Kinds the hub derives: `recorded` only through a user confirmation (P9). */
export const CONFIRM_ONLY_KINDS: readonly LedgerKind[] = Object.freeze(['work-item', 'open-question'] as const);
export interface LedgerItemV1 {
  v: 1; id: Ulid; task: TaskId; kind: LedgerKind; provenance: ProvenanceKind; sources: SourceLink[];
  createdAt: number; supersedes: Ulid | null;
  verifiedAgainst: { commit: string | null; at: number } | null;
  taint: { tainted: boolean; fromRecords: string[] };
  body: LedgerBody;
}

const KINDS: readonly LedgerKind[] = ['user-request', 'plan', 'plan-step', 'decision', 'commit', 'test-run', 'diff', 'work-item', 'open-question'];
const SOURCE_KINDS: readonly SourceKind[] = ['record', 'spool-event', 'commit', 'snapshot', 'attribution', 'declaration', 'user-confirmation'];
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const strOrNull = (x: unknown) => x === null || typeof x === 'string';

export function source(kind: SourceKind, f: Partial<Omit<SourceLink, 'kind'>> = {}): SourceLink {
  return { kind, app: null, sessionId: null, recordId: null, spoolEventId: null, commit: null, snapshot: null, attribution: null, at: null, ...f };
}

export function isSourceLink(x: unknown): x is SourceLink {
  if (!isObj(x) || !SOURCE_KINDS.includes(x.kind as SourceKind)) return false;
  if (!(x.app === null || isApp(x.app))) return false;
  for (const k of ['sessionId', 'recordId', 'spoolEventId', 'commit', 'snapshot', 'attribution'] as const) if (!strOrNull(x[k])) return false;
  if (!(x.at === null || (Number.isSafeInteger(x.at) && (x.at as number) >= 0))) return false;
  switch (x.kind) {   // each kind names what it points at
    case 'record': return x.app !== null && x.sessionId !== null && x.recordId !== null;
    case 'spool-event': return x.spoolEventId !== null;
    case 'commit': return x.commit !== null;
    case 'snapshot': return x.snapshot !== null;
    case 'attribution': return x.attribution !== null;
    case 'declaration': return x.app !== null && x.sessionId !== null;   // at may be null (no recorded time)
    case 'user-confirmation': return x.at !== null;
  }
  return false;
}

/** P2/P3: the provenance an item's sources can support. */
export function provenanceAllowed(p: ProvenanceKind, sources: readonly SourceLink[]): boolean {
  if (p === 'recorded') return sources.some((s) => PRIMARY_SOURCES.includes(s.kind));
  if (p === 'declared') return sources.some((s) => s.kind === 'declaration');
  return true;
}

export type LedgerError = 'not-v1' | 'id' | 'task' | 'kind' | 'provenance' | 'no-source' | 'source' | 'unsupported-provenance'
  | 'plan-step-not-declared' | 'needs-user-confirmation' | 'confirmation-without-supersedes'
  | 'body' | 'body-kind' | 'supersedes' | 'times' | 'taint';

export function parseLedgerItem(x: unknown): { ok: true; value: LedgerItemV1 } | { ok: false; error: LedgerError } {
  const bad = (error: LedgerError) => ({ ok: false as const, error });
  if (!isObj(x) || x.v !== 1) return bad('not-v1');
  if (typeof x.id !== 'string' || !ULID.test(x.id)) return bad('id');
  if (typeof x.task !== 'string' || x.task === '') return bad('task');
  if (!KINDS.includes(x.kind as LedgerKind)) return bad('kind');
  if (!['recorded', 'declared', 'inferred'].includes(x.provenance as string)) return bad('provenance');
  if (!Array.isArray(x.sources) || x.sources.length === 0) return bad('no-source');                       // P1
  if (!x.sources.every(isSourceLink)) return bad('source');
  if (!provenanceAllowed(x.provenance as ProvenanceKind, x.sources as SourceLink[])) return bad('unsupported-provenance'); // P2, P3
  const confirmed = (x.sources as SourceLink[]).some((src) => src.kind === 'user-confirmation');
  if (x.kind === 'plan-step' && x.provenance === 'inferred') return bad('plan-step-not-declared');                // P8
  if (x.kind === 'plan-step' && x.provenance === 'recorded' && !confirmed) return bad('plan-step-not-declared');   // P8
  if (CONFIRM_ONLY_KINDS.includes(x.kind as LedgerKind) && x.provenance === 'recorded' && !confirmed) return bad('needs-user-confirmation'); // P9
  if (confirmed && x.supersedes === null) return bad('confirmation-without-supersedes');                      // P10
  if (!Number.isSafeInteger(x.createdAt)) return bad('times');
  if (!(x.supersedes === null || (typeof x.supersedes === 'string' && ULID.test(x.supersedes) && x.supersedes !== x.id))) return bad('supersedes');
  const va = x.verifiedAgainst;
  if (!(va === null || (isObj(va) && strOrNull(va.commit) && Number.isSafeInteger(va.at)))) return bad('times');
  const tt = x.taint;
  if (!isObj(tt) || typeof tt.tainted !== 'boolean' || !Array.isArray(tt.fromRecords) || !tt.fromRecords.every((r) => typeof r === 'string')) return bad('taint');
  if (!isObj(x.body)) return bad('body');
  if (x.body.kind !== x.kind) return bad('body-kind');                                                     // P6
  if (!bodyOk(x.body, tt.tainted as boolean)) return bad('body');
  return { ok: true, value: x as unknown as LedgerItemV1 };
}

function bodyOk(b: Record<string, unknown>, tainted: boolean): boolean {
  const s = (v: unknown) => typeof v === 'string';
  switch (b.kind) {
    case 'user-request': return strOrNull(b.text) && !(tainted && b.text !== null);                        // P7
    case 'plan': return ['claude-exitplan', 'claude-write', 'codex-update_plan', 'cursor-plan-md'].includes(b.format as string) && strOrNull(b.path) && Number.isSafeInteger(b.steps);
    case 'plan-step': return strOrNull(b.text) && !(tainted && b.text !== null) && s(b.planId) && Number.isSafeInteger(b.index) && [null, 'pending', 'in_progress', 'completed'].includes(b.status as never);
    case 'decision': return strOrNull(b.text) && !(tainted && b.text !== null) && (b.by === 'user' || (isObj(b.by) && isApp(b.by.app) && s(b.by.sessionId)));
    case 'commit': return s(b.sha) && /^[0-9a-f]{7,64}$/.test(b.sha as string) && strOrNull(b.subject);
    case 'test-run': return strOrNull(b.command) && !(tainted && (b.command !== null || b.summaryLine !== null))
      && (b.exitCode === null || Number.isSafeInteger(b.exitCode)) && strOrNull(b.summaryLine);
    case 'diff': return Array.isArray(b.paths) && b.paths.every(s) && Array.isArray(b.attributions) && b.attributions.every(s);
    case 'work-item': return s(b.title) && WORK_ITEM_STATES.includes(b.state as WorkItemState) && Array.isArray(b.because) && isObj(b.evidence) && (b.resolution === null || isObj(b.resolution));
    case 'open-question': return strOrNull(b.text) && !(tainted && b.text !== null);
  }
  return false;
}

/** P4: the only renderer of provenance. Returns the stored value verbatim — inferred is never shown as recorded. */
export function provenanceLabel(item: Pick<LedgerItemV1, 'provenance'>): ProvenanceKind { return item.provenance; }

/** Projection to M1's `Provenance`. `verified` only for recorded items checked against a commit/freshness result. */
export function toM1Provenance(item: LedgerItemV1): Provenance | null {
  const s = item.sources.find((x) => x.app !== null && x.sessionId !== null);
  if (!s) return null;
  return { kind: item.provenance, source: { app: s.app!, sessionId: s.sessionId!, transcriptPath: null },
    recordId: item.sources[0].recordId, verified: item.provenance === 'recorded' && item.verifiedAgainst !== null };
}
