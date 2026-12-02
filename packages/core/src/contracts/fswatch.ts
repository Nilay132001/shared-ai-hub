// packages/core/src/contracts/fswatch.ts — aihub-fswatch helper <-> daemon stream (contract m7-attribution.md §1, draft v1).
// Pure: types, vocabularies and strict runtime validators. Lines on the pipe are CRC-framed (frame.ts).
import type { EpochMs } from './attribution.ts';
import type { WorktreeId } from '../types.ts';

export const FSWATCH_CONTRACT = Object.freeze({ name: 'fswatch', version: 1 });

export const FS_FLAGS = Object.freeze([
  'created', 'removed', 'renamed', 'modified', 'inode-meta', 'xattr', 'owner', 'is-dir', 'is-file', 'is-symlink', 'git-meta',
] as const);
export type FsFlag = (typeof FS_FLAGS)[number];
export const RESCAN_REASONS = Object.freeze([
  'must-scan-subdirs', 'user-dropped', 'kernel-dropped', 'root-changed', 'event-id-wrapped', 'overflow', 'history-done-gap',
] as const);
export type RescanReason = (typeof RESCAN_REASONS)[number];
export const FS_ERROR_CODES = Object.freeze(['root-missing', 'stream-failed', 'bad-command'] as const);
export type FsErrorCode = (typeof FS_ERROR_CODES)[number];

export const MAX_FLUSH_PATHS = 10_000;   // more distinct paths in one flush -> must-rescan 'overflow'
export const MAX_BATCH_CHANGES = 1_000;  // changes per batch part
export const MAX_PATH_BYTES = 1_024;     // a longer path makes the flush 'overflow'
export const MAX_LINE_BYTES = 1_048_576; // no line on the pipe is longer

export interface FsChange { path: string; flags: FsFlag[] }
export type FsCommand =
  | { v: 1; t: 'watch'; worktree: WorktreeId; root: string; sinceEventId: string | null }
  | { v: 1; t: 'unwatch'; worktree: WorktreeId }
  | { v: 1; t: 'shutdown' };
export type FsMessage =
  | { v: 1; t: 'hello'; helperVersion: string; pid: number }
  | { v: 1; t: 'watching'; worktree: WorktreeId; deviceUuid: string | null; currentEventId: string }   // reply to watch
  | { v: 1; t: 'batch'; worktree: WorktreeId; seq: number; eventIdFrom: string; eventIdTo: string; at: EpochMs;
      changes: FsChange[]; coalesced: number; part: number; parts: number }
  | { v: 1; t: 'must-rescan'; worktree: WorktreeId; seq: number; path: string; reason: RescanReason; eventIdTo: string | null }
  | { v: 1; t: 'error'; worktree: WorktreeId | null; code: FsErrorCode; message: string }
  | { v: 1; t: 'heartbeat'; at: EpochMs }
  | { v: 1; t: 'bye' };

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const HEX64 = /^[0-9a-f]{64}$/;
const DEC_U64 = /^(0|[1-9][0-9]{0,19})$/;
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const isNat = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const isPos = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 1;
const isU64 = (x: unknown): x is string => typeof x === 'string' && DEC_U64.test(x) && BigInt(x) <= 18446744073709551615n;
const isWid = (x: unknown): x is WorktreeId => typeof x === 'string' && HEX64.test(x);

/** Worktree-relative POSIX path: non-empty, no leading '/', no '.' or '..' segment, no NUL, <= MAX_PATH_BYTES. */
export function isRelPath(x: unknown): x is string {
  if (typeof x !== 'string' || x === '' || x.startsWith('/') || x.includes('\0')) return false;
  if (Buffer.byteLength(x) > MAX_PATH_BYTES) return false;
  return x.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

function exactKeys(o: Record<string, unknown>, keys: string[]): string | null {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length > 0) return `unknown keys: ${extra.length}`;
  const missing = keys.filter((k) => !(k in o));
  return missing.length > 0 ? `missing ${missing.join(',')}` : null;
}

function parseChange(x: unknown): boolean {
  if (!isObj(x) || exactKeys(x, ['path', 'flags']) !== null || !isRelPath(x.path) || !Array.isArray(x.flags)) return false;
  const seen = new Set<string>();
  let last = -1;
  for (const f of x.flags) {
    const i = (FS_FLAGS as readonly unknown[]).indexOf(f);
    if (i < 0 || seen.has(f as string) || i < last) return false;   // known, unique, vocabulary order
    seen.add(f as string); last = i;
  }
  return x.flags.length > 0;
}

export function parseFsCommand(x: unknown): Parsed<FsCommand> {
  if (!isObj(x) || x.v !== 1) return { ok: false, error: 'not a v1 object' };
  const bad = (e: string) => ({ ok: false as const, error: e });
  switch (x.t) {
    case 'watch': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'root', 'sinceEventId']); if (k) return bad(k);
      if (!isWid(x.worktree)) return bad('worktree');
      if (typeof x.root !== 'string' || !x.root.startsWith('/') || x.root.includes('\0')) return bad('root');
      if (x.sinceEventId !== null && !isU64(x.sinceEventId)) return bad('sinceEventId');
      return { ok: true, value: x as unknown as FsCommand };
    }
    case 'unwatch': { const k = exactKeys(x, ['v', 't', 'worktree']); if (k) return bad(k); if (!isWid(x.worktree)) return bad('worktree'); return { ok: true, value: x as unknown as FsCommand }; }
    case 'shutdown': { const k = exactKeys(x, ['v', 't']); if (k) return bad(k); return { ok: true, value: x as unknown as FsCommand }; }
    default: return bad('unknown t');
  }
}

export function parseFsMessage(x: unknown): Parsed<FsMessage> {
  if (!isObj(x) || x.v !== 1) return { ok: false, error: 'not a v1 object' };
  const bad = (e: string) => ({ ok: false as const, error: e });
  const ok = () => ({ ok: true as const, value: x as unknown as FsMessage });
  switch (x.t) {
    case 'hello': {
      const k = exactKeys(x, ['v', 't', 'helperVersion', 'pid']); if (k) return bad(k);
      return typeof x.helperVersion === 'string' && x.helperVersion !== '' && isPos(x.pid) ? ok() : bad('hello fields');
    }
    case 'watching': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'deviceUuid', 'currentEventId']); if (k) return bad(k);
      if (!isWid(x.worktree) || !isU64(x.currentEventId)) return bad('watching fields');
      return x.deviceUuid === null || (typeof x.deviceUuid === 'string' && /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(x.deviceUuid)) ? ok() : bad('deviceUuid');
    }
    case 'batch': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'seq', 'eventIdFrom', 'eventIdTo', 'at', 'changes', 'coalesced', 'part', 'parts']); if (k) return bad(k);
      if (!isWid(x.worktree) || !isPos(x.seq) || !isU64(x.eventIdFrom) || !isU64(x.eventIdTo) || !isNat(x.at)) return bad('batch header');
      if (BigInt(x.eventIdFrom) > BigInt(x.eventIdTo)) return bad('event id range');
      if (!isPos(x.part) || !isPos(x.parts) || x.part > x.parts) return bad('part');
      if (!Array.isArray(x.changes) || x.changes.length === 0 || x.changes.length > MAX_BATCH_CHANGES) return bad('changes length');
      if (!isNat(x.coalesced)) return bad('coalesced');
      let prev: string | null = null;
      for (const c of x.changes) {
        if (!parseChange(c)) return bad('change');
        const p = (c as FsChange).path;
        if (prev !== null && Buffer.compare(Buffer.from(prev), Buffer.from(p)) >= 0) return bad('changes not sorted/unique');
        prev = p;
      }
      return ok();
    }
    case 'must-rescan': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'seq', 'path', 'reason', 'eventIdTo']); if (k) return bad(k);
      if (!isWid(x.worktree) || !isPos(x.seq)) return bad('rescan header');
      if (x.path !== '' && !isRelPath(x.path)) return bad('path');
      if (!(RESCAN_REASONS as readonly unknown[]).includes(x.reason)) return bad('reason');
      if (x.eventIdTo !== null && !isU64(x.eventIdTo)) return bad('eventIdTo');
      return ok();
    }
    case 'error': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'code', 'message']); if (k) return bad(k);
      if (x.worktree !== null && !isWid(x.worktree)) return bad('worktree');
      return (FS_ERROR_CODES as readonly unknown[]).includes(x.code) && typeof x.message === 'string' ? ok() : bad('error fields');
    }
    case 'heartbeat': { const k = exactKeys(x, ['v', 't', 'at']); if (k) return bad(k); return isNat(x.at) ? ok() : bad('at'); }
    case 'bye': { const k = exactKeys(x, ['v', 't']); return k ? bad(k) : ok(); }
    default: return bad('unknown t');
  }
}
