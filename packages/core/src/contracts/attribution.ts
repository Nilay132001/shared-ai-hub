// packages/core/src/contracts/attribution.ts — attribution result (contract m7-attribution.md §2, draft v1). Pure.
import { isApp } from '../types.ts';
import type { App, EventId, Ulid, WorktreeId } from '../types.ts';

export type EpochMs = number;
export type Sha256Hex = string;

export const ATTRIBUTION_CONTRACT = Object.freeze({ name: 'attribution', version: 1 });

export type AttributionSource =
  | { kind: 'agent-edit-tool'; app: App; sessionId: string; spoolEventId: EventId; tool: string }
  | { kind: 'agent-shell-window'; app: App; sessionId: string; spoolEventId: EventId; tool: string }
  | { kind: 'agent-mcp'; app: App; sessionId: string; spoolEventId: EventId; tool: string }
  | { kind: 'cursor-tab'; sessionId: string | null }   // BLOCKED: never produced until afterTabFileEdit is verified
  | { kind: 'hub-restore'; snapshot: Ulid }
  | { kind: 'unknown' };
export type SourceKind = AttributionSource['kind'];
export const SOURCE_KINDS: readonly SourceKind[] = Object.freeze(
  ['agent-edit-tool', 'agent-shell-window', 'agent-mcp', 'cursor-tab', 'hub-restore', 'unknown'] as const);
export type Confidence = 'exact' | 'window' | 'none';
export type ChangeKind = 'created' | 'modified' | 'removed' | 'renamed';

export interface AttributionV1 {
  v: 1; id: Ulid; worktree: WorktreeId;
  path: string;                     // worktree-relative POSIX, or 'secret:<sha256 of canonical absolute path>'
  at: EpochMs;
  change: ChangeKind;
  contentSha256: Sha256Hex | null;
  blob: string | null;              // git blob id (sha1, 40 hex) of the same content: compared with M6 snapshot trees (7.3)
  source: AttributionSource;
  confidence: Confidence;
  candidates: AttributionSource[];
  evidence: EventId[];
  revertOf: { snapshot: Ulid; snapshotAt: EpochMs; overwrote: AttributionSource } | null;
  conflict: { otherSources: AttributionSource[]; windowMs: number } | null;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string' && x !== '';
const isNat = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

/** Stable identity of a source for "distinct source" comparisons (conflicts, reverts). Two unknowns are one source. */
export function sourceKey(s: AttributionSource): string {
  switch (s.kind) {
    case 'agent-edit-tool': case 'agent-shell-window': case 'agent-mcp': return `agent:${s.app}:${s.sessionId}`;
    case 'cursor-tab': return `cursor-tab:${s.sessionId ?? ''}`;
    case 'hub-restore': return `hub-restore:${s.snapshot}`;
    case 'unknown': return 'unknown';
  }
}

export function isAttributionSource(x: unknown): x is AttributionSource {
  if (!isObj(x)) return false;
  switch (x.kind) {
    case 'agent-edit-tool': case 'agent-shell-window': case 'agent-mcp':
      return isApp(x.app) && isStr(x.sessionId) && typeof x.spoolEventId === 'string' && HEX64.test(x.spoolEventId) && isStr(x.tool);
    case 'cursor-tab': return x.sessionId === null || isStr(x.sessionId);
    case 'hub-restore': return typeof x.snapshot === 'string' && ULID.test(x.snapshot);
    case 'unknown': return Object.keys(x).length === 1;
    default: return false;   // e.g. 'user': the hub never attributes a change to the user
  }
}

export function isAttributionPath(x: unknown): x is string {
  if (typeof x !== 'string' || x === '') return false;
  if (x.startsWith('secret:')) return HEX64.test(x.slice(7));
  return !x.startsWith('/') && !x.includes('\0') && x.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

export function parseAttribution(x: unknown): { ok: true; value: AttributionV1 } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error });
  if (!isObj(x) || x.v !== 1) return bad('not a v1 object');
  if (typeof x.id !== 'string' || !ULID.test(x.id)) return bad('id');
  if (typeof x.worktree !== 'string' || !HEX64.test(x.worktree)) return bad('worktree');
  if (!isAttributionPath(x.path)) return bad('path');
  if (!isNat(x.at)) return bad('at');
  if (!['created', 'modified', 'removed', 'renamed'].includes(x.change as string)) return bad('change');
  if (x.contentSha256 !== null && !(typeof x.contentSha256 === 'string' && HEX64.test(x.contentSha256))) return bad('contentSha256');
  if (x.blob !== null && !(typeof x.blob === 'string' && HEX40.test(x.blob))) return bad('blob');
  if ((x.contentSha256 === null) !== (x.blob === null)) return bad('hash pair');
  if (x.change === 'removed' && x.contentSha256 !== null) return bad('removed file has a hash');
  if (typeof x.path === 'string' && x.path.startsWith('secret:') && x.contentSha256 !== null) return bad('secret file hashed');
  if (!isAttributionSource(x.source)) return bad('source');
  if (!['exact', 'window', 'none'].includes(x.confidence as string)) return bad('confidence');
  const s = x.source as AttributionSource;
  if (x.confidence === 'exact' && !(s.kind === 'agent-edit-tool' || s.kind === 'hub-restore')) return bad('exact needs an edit tool or a hub restore');
  if (x.confidence === 'window' && !(s.kind === 'agent-shell-window' || s.kind === 'agent-mcp' || s.kind === 'agent-edit-tool')) return bad('window needs an agent source');
  if (x.confidence === 'none' && s.kind !== 'unknown' && s.kind !== 'cursor-tab') return bad('none needs unknown');
  if (s.kind === 'agent-shell-window' && x.confidence === 'exact') return bad('shell is never exact');
  if (!Array.isArray(x.candidates) || !x.candidates.every(isAttributionSource)) return bad('candidates');
  if (!Array.isArray(x.evidence) || !x.evidence.every((e) => typeof e === 'string' && HEX64.test(e))) return bad('evidence');
  if ((s.kind === 'agent-edit-tool' || s.kind === 'agent-shell-window' || s.kind === 'agent-mcp') && !x.evidence.includes(s.spoolEventId)) return bad('evidence lacks the source event');
  if (x.confidence === 'exact' && s.kind === 'agent-edit-tool' && x.evidence.length < 2) return bad('exact needs Pre and Post evidence');
  if (x.revertOf !== null) {
    const r = x.revertOf;
    if (!isObj(r) || typeof r.snapshot !== 'string' || !ULID.test(r.snapshot) || !isNat(r.snapshotAt) || !isAttributionSource(r.overwrote)) return bad('revertOf');
  }
  if (x.conflict !== null) {
    const c = x.conflict;
    if (!isObj(c) || !Array.isArray(c.otherSources) || c.otherSources.length === 0 || !c.otherSources.every(isAttributionSource) || !isNat(c.windowMs) || c.windowMs === 0) return bad('conflict');
  }
  return { ok: true, value: x as unknown as AttributionV1 };
}
