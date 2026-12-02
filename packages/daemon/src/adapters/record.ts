// packages/daemon/src/adapters/record.ts — M4 normalised record model (contract m4-records.md §1–§3) on top of M3's
// Adapter types (m3-interfaces.md §2). readRecords() of every M4 adapter is the projection of readItems() through
// toAdapterRecord(); the M3 reconciler stores the projection metadata-only (text = NULL until M5).
import type { App, EventId } from '../../../core/src/types.ts';
import type { AdapterRecord, RecordKind, SessionMeta } from '../adapter.ts';

export type HubRecordKind =
  | 'user_prompt' | 'assistant_text' | 'tool_call' | 'tool_result' | 'plan' | 'file_edit'
  | 'cwd_change' | 'subagent_summary' | 'model_error' | 'session_marker' | 'unknown';
// 'thinking' is deliberately absent: reasoning blocks are dropped by the adapter (spec §7.2) and only counted.

export const HUB_RECORD_KINDS: readonly HubRecordKind[] = Object.freeze(['user_prompt', 'assistant_text', 'tool_call',
  'tool_result', 'plan', 'file_edit', 'cwd_change', 'subagent_summary', 'model_error', 'session_marker', 'unknown']);

export const TO_M3_KIND: Readonly<Record<HubRecordKind, RecordKind>> = Object.freeze({
  user_prompt: 'user', assistant_text: 'assistant', tool_call: 'tool_use', file_edit: 'tool_use',
  tool_result: 'tool_result', plan: 'plan', cwd_change: 'meta', subagent_summary: 'meta', model_error: 'meta',
  session_marker: 'meta', unknown: 'unknown',
});

export type ToolCallForm = 'structured' | 'text-form';

export interface SourcePos {
  file: string;          // store-relative, POSIX
  offset: number;        // byte offset of the source line's first byte (JSONL)
  line: number | null;   // null: not tracked when a read resumes mid-file
  sourceKey: string;     // app-native record id, or `${file}#${offset}`; `#<k>` appended for the k-th item of a line (k ≥ 1)
}

export interface ToolCall {
  toolUseId: string | null;
  name: string;
  form: ToolCallForm;
  command: string | null;      // shell command text (in memory; M3 never stores it)
  paths: string[];             // as recorded (lexical; never stat'ed — the adapter never touches paths named in records)
  mcp: { server: string; tool: string } | null;
  importedFrom: App | null;    // text-form calls inside an imported thread
}

export interface ToolResult {
  toolUseId: string | null;
  exitCode: number | null;     // null = not recorded
  isError: boolean | null;
  interrupted: boolean;
  testSummary: string | null;  // M4 always null; M8 (8.3) extracts it
  output: { bytes: number; ref: SourcePos } | null;   // pointer only
}

export type PlanFormat = 'claude-exitplan' | 'claude-write' | 'codex-update_plan' | 'cursor-plan-md';
export interface PlanStep { text: string; status: 'pending' | 'in_progress' | 'completed' | null }

export interface NormalisedRecord {
  v: 1;
  id: EventId;                 // eventId(app, sessionId, 'record', { recordId: source.sourceKey })
  app: App;
  sessionId: string;
  resumeOffset: number;        // the M3 offset (encodeOffset); > 0, strictly increasing within a session
  at: number | null;           // null when the source has no time (toAdapterRecord applies the fallback)
  kind: HubRecordKind;
  source: SourcePos;
  isSidechain: boolean;
  cwd: string | null;
  text: string | null;
  tool: ToolCall | null;
  result: ToolResult | null;
  edit: { tool: string; path: string; toolUseId: string | null } | null;
  plan: { format: PlanFormat; path: string | null; steps: PlanStep[] } | null;
  shape: string[];             // keypath:type of the raw source line, no values
}

export interface TransientRecordData { toolOutput: string | null; thinkingBlocks: number }   // memory only, never persisted
export interface AdapterItem { record: NormalisedRecord; transient: TransientRecordData }

export type DriftKind =
  | 'unknown-record-type' | 'unknown-field' | 'type-changed' | 'missing-required-field'
  | 'unparseable-line' | 'app-version-changed' | 'store-layout-changed' | 'too-many-items' | 'line-too-long'
  | 'shape-too-complex';   // nesting/key count over the shapeOf caps, or the line could not be handled; the line is skipped

export interface DriftSignal {
  v: 1;
  app: App;
  sessionId: string | null;    // null = store-level
  kind: DriftKind;
  recordType: string | null;
  keypath: string | null;
  expectedType: string | null;
  seenType: string | null;
  source: { file: string; offset: number } | null;
  at: number;
  action: 'session-restricted';
}

export type StoreKind = 'synthetic' | 'real';
export type StoreAccess =
  | { allow: true; reason: 'synthetic-store' | 'gate-open' | 'lab-session' }
  | { allow: false; reason: 'cwd-missing' | 'cwd-outside-lab' | 'cwd-symlink-from-outside' | 'cwd-unresolvable'
      | 'never-ingest' | 'cwd-mismatch-on-reread' };

export interface ImportInfo { from: App; externalSessionId: string | null; detectedBy: 'imports-json' | 'text-form-marker' }

export interface HubSessionMeta extends SessionMeta {
  v: 1;
  storeRoot: string;
  storeKind: StoreKind;
  files: string[];             // store-relative
  access: StoreAccess;
  branch: string | null;
  headSha: string | null;
  title: string | null;
  model: string | null;
  imported: ImportInfo | null;
}

export interface ItemBatch { items: AdapterItem[]; nextOffset: number; drift: DriftSignal[]; thinkingDropped: number }

export type AdapterErrorCode = 'access-denied' | 'store-missing' | 'session-missing' | 'io-error';
export class AdapterError extends Error {
  readonly code: AdapterErrorCode;
  readonly reason: string | null;
  constructor(code: AdapterErrorCode, message: string, reason: string | null = null) {
    super(message);
    this.code = code;
    this.reason = reason;
  }
}

/** M3 offset for item k (0-based) of the line starting at byte `lineStart`. > 0 and strictly increasing. */
export const ITEMS_PER_LINE = 256;
export function encodeOffset(lineStart: number, k: number): number {
  if (!Number.isSafeInteger(lineStart) || lineStart < 0 || k < 0 || k >= ITEMS_PER_LINE) throw new Error(`encodeOffset: bad ${lineStart}/${k}`);
  const o = lineStart * ITEMS_PER_LINE + k + 1;
  if (!Number.isSafeInteger(o)) throw new Error('encodeOffset: offset overflow');
  return o;
}
/** Inverse: the line to restart at and how many of its items were already returned. 0 = start of file. */
export function decodeOffset(offset: number): { lineStart: number; itemsDone: number } {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(`decodeOffset: bad offset ${offset}`);
  if (offset === 0) return { lineStart: 0, itemsDone: 0 };
  const lineStart = Math.floor((offset - 1) / ITEMS_PER_LINE);
  return { lineStart, itemsDone: offset - lineStart * ITEMS_PER_LINE };
}

/** readRecords() = readItems() mapped through this. `fallbackAt` per contract §2 (never presented as recorded time). */
export function toAdapterRecord(r: NormalisedRecord, fallbackAt: number): AdapterRecord {
  return { recordId: r.source.sourceKey, offset: r.resumeOffset, at: r.at ?? fallbackAt, kind: TO_M3_KIND[r.kind], text: r.text };
}

export function parseIsoMs(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** Markdown checklist / list items → plan steps (`- [ ] a`, `- [x] b`, `1. c`). */
export function planStepsFromMarkdown(md: string): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const line of md.split('\n')) {
    const m = /^\s*(?:[-*]|\d+[.)])\s+(?:\[( |x|X|~)\]\s+)?(.+?)\s*$/.exec(line);
    if (!m) continue;
    const status = m[1] === undefined ? null : m[1] === ' ' ? 'pending' : m[1] === '~' ? 'in_progress' : 'completed';
    steps.push({ text: m[2], status });
  }
  return steps;
}
