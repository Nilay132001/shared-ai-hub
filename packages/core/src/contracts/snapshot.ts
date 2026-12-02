// packages/core/src/contracts/snapshot.ts — M6 snapshot contract types, constants and validators
// (contract: NOTES/contracts/m6-snapshots.md). Pure: no I/O.
import { createHash } from 'node:crypto';

export const SNAPSHOT_CONTRACT = { name: 'snapshot', version: 1 } as const;

export type CoverageClass = 'protected' | 'excluded' | 'excluded-but-tracked' | 'partial';
export const EXCLUDED_REASONS = ['gitignored', 'secret-pattern', 'nested-repo', 'other-worktree', 'special-file'] as const;
export const PARTIAL_REASONS = ['too-large', 'unstable', 'symlink', 'mode-not-exec', 'empty-dir', 'xattr', 'acl',
  'resource-fork', 'case-only-rename', 'submodule', 'lfs-pointer', 'no-pre-edit-clone'] as const;
export type ExcludedReason = (typeof EXCLUDED_REASONS)[number];
export type PartialReason = (typeof PARTIAL_REASONS)[number];
export type CoverageReason = ExcludedReason | PartialReason;

export interface CoverageEntry {
  path: string;
  class: Exclude<CoverageClass, 'protected'>;
  reasons: CoverageReason[];
  stored: boolean;
  size: number | null;
  sha256: string | null;
  linkText: string | null;
  mode: string | null;
  note: string | null;
}
export interface CoverageCounts { protected: number; excluded: number; 'excluded-but-tracked': number; partial: number }
export interface CoverageReportV1 {
  v: 1; snapshot: string; worktree: string; capturedAt: number;
  counts: CoverageCounts; entries: CoverageEntry[]; notes: string[];
}

export const STANDING_NOTES: readonly string[] = Object.freeze([
  'git-internal: .git internals (refs, index, stash, hooks, config) are never captured',
  'outside-worktree: files outside the worktree and other worktrees are never captured',
  'permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored',
  'between-captures: changes made and undone between two capture points are lost',
  'special-files: FIFOs, sockets and devices are never captured (git does not list them)',
  'names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS',
]);

export const MAX_STORED_BYTES = 50 * 1024 * 1024;   // spec §5.1 "≤ 50 MB"
export const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';
export const GIT_STILL_HAS_IT = 'git still has this file';

export type TriggerKind = 'pre-agent-edit' | 'post-agent-edit' | 'pre-shell' | 'post-shell' | 'session-start'
  | 'session-end' | 'turn-end' | 'takeover' | 'lease-change' | 'fsevents-debounce' | 'periodic-dirty' | 'risky-sync'
  | 'user' | 'pre-restore';
export const TRIGGER_KINDS: readonly TriggerKind[] = Object.freeze(['pre-agent-edit', 'post-agent-edit', 'pre-shell',
  'post-shell', 'session-start', 'session-end', 'turn-end', 'takeover', 'lease-change', 'fsevents-debounce',
  'periodic-dirty', 'risky-sync', 'user', 'pre-restore']);
export type PinReason = 'handoff' | 'pre-risky-command' | 'user' | 'pre-restore' | 'interrupted';
export const PIN_REASONS: readonly PinReason[] = Object.freeze(['handoff', 'pre-risky-command', 'user', 'pre-restore', 'interrupted']);

export interface TriggerInput {
  kind: TriggerKind; at: number; worktree: string; worktreePath: string;
  session: { app: 'claude' | 'codex' | 'cursor'; sessionId: string } | null;
  spoolEventId: string | null; paths: string[]; cloneRef: string | null;
}
export interface PinInput { reason: PinReason; task: string | null }
export interface Pin { reason: PinReason; task: string | null; until: number | null }

export interface SnapshotRow {
  v: 1; id: string; repoId: string; worktree: string; worktreePath: string; ref: string; commit: string; tree: string;
  reportRef: string; capturedAt: number; trigger: TriggerKind; session: { app: string; sessionId: string } | null;
  spoolEventId: string | null; head: string | null; branch: string | null; counts: CoverageCounts;
  status: 'ok' | 'partial' | 'failed'; integrity: 'ok' | 'unverified' | 'failed'; pins: Pin[];
  detail: string | null;     // e.g. `risky:git-reset-hard` for a risky-sync capture (v5)
}

export type Result<T, E extends string> = { ok: true; value: T } | { ok: false; error: E; detail: string };
export const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
export const err = <E extends string>(error: E, detail: string): { ok: false; error: E; detail: string } => ({ ok: false, error, detail });

/** RepoId = sha256 of realpath(git common dir). The caller passes the realpath. */
export function repoIdOf(commonDirRealpath: string): string {
  if (!commonDirRealpath.startsWith('/')) throw new Error('repoIdOf: absolute realpath required');
  return createHash('sha256').update(commonDirRealpath, 'utf8').digest('hex');
}

const HEX64 = /^[0-9a-f]{64}$/;
const isStr = (x: unknown): x is string => typeof x === 'string';
const isNullOr = <T>(x: unknown, f: (y: unknown) => y is T): boolean => x === null || f(x);
const isInt = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

/** Validates a CoverageReportV1 (unknown fields ignored, contract rule 3 for non-security contracts). */
export function parseCoverageReport(x: unknown): CoverageReportV1 | null {
  if (typeof x !== 'object' || x === null) return null;
  const r = x as Record<string, unknown>;
  if (r.v !== 1 || !isStr(r.snapshot) || !isStr(r.worktree) || !isInt(r.capturedAt)) return null;
  if (!Array.isArray(r.entries) || !Array.isArray(r.notes) || !r.notes.every(isStr)) return null;
  const c = r.counts as Record<string, unknown> | null;
  if (typeof c !== 'object' || c === null) return null;
  for (const k of ['protected', 'excluded', 'excluded-but-tracked', 'partial']) if (!isInt(c[k])) return null;
  if (!STANDING_NOTES.every((n) => (r.notes as string[]).includes(n))) return null;    // every standing note, always
  const reasons = new Set<string>([...EXCLUDED_REASONS, ...PARTIAL_REASONS]);
  const byClass: Record<string, number> = { excluded: 0, 'excluded-but-tracked': 0, partial: 0 };
  for (const e0 of r.entries) {
    if (typeof e0 !== 'object' || e0 === null) return null;
    const e = e0 as Record<string, unknown>;
    if (!isStr(e.path) || e.path === '' || e.path.startsWith('/')) return null;
    if (!['excluded', 'excluded-but-tracked', 'partial'].includes(e.class as string)) return null;
    if (!Array.isArray(e.reasons) || e.reasons.length === 0 || !e.reasons.every((y) => isStr(y) && reasons.has(y))) return null;
    if (typeof e.stored !== 'boolean') return null;
    if (!isNullOr(e.size, isInt) || !isNullOr(e.linkText, isStr) || !isNullOr(e.mode, isStr) || !isNullOr(e.note, isStr)) return null;
    if (!(e.sha256 === null || (isStr(e.sha256) && HEX64.test(e.sha256)))) return null;
    if (e.sha256 !== null && !(e.reasons as string[]).includes('too-large')) return null;      // hash only for too-large
    if ((e.reasons as string[]).includes('secret-pattern') && (e.sha256 !== null || e.stored)) return null;
    if (e.class === 'excluded-but-tracked' && e.note !== GIT_STILL_HAS_IT) return null;
    byClass[e.class as string]++;
  }
  for (const k of ['excluded', 'excluded-but-tracked', 'partial']) if (c[k] !== byClass[k]) return null;   // counts = entries
  return r as unknown as CoverageReportV1;
}

export function parseTriggerInput(x: unknown): TriggerInput | null {
  if (typeof x !== 'object' || x === null) return null;
  const t = x as Record<string, unknown>;
  if (!TRIGGER_KINDS.includes(t.kind as TriggerKind) || !isInt(t.at) || !isStr(t.worktree) || !HEX64.test(t.worktree)) return null;
  if (!isStr(t.worktreePath) || !t.worktreePath.startsWith('/')) return null;
  if (!Array.isArray(t.paths) || !t.paths.every(isStr) || !isNullOr(t.cloneRef, isStr) || !isNullOr(t.spoolEventId, isStr)) return null;
  if (t.session !== null) {
    const s = t.session as Record<string, unknown>;
    if (typeof s !== 'object' || !['claude', 'codex', 'cursor'].includes(s.app as string) || !isStr(s.sessionId)) return null;
  }
  return t as unknown as TriggerInput;
}
