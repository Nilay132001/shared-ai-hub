// packages/daemon/src/adapter.ts — the read-only Adapter contract (master plan 4.1; contract m3-interfaces.md §2), the
// store-root guard and the lab-session check. M3 ships only an in-memory stub; M4 provides the real adapters.
// While the 5.7 history gate is closed:
//   - an adapter in mode 'normal' whose root overlaps a real app store is refused at reconciler construction;
//   - an adapter in mode 'lab-only' may sit on a real store root, but the reconciler opens a session's records only if
//     its recorded cwd is a lab cwd (spec §7.5) — checked from sessionMeta before readRecords; M4 adapters re-check it
//     inside readRecords (two layers, both must allow).
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { App } from '../../core/src/types.ts';
import { canonicalPath, hasDotDot, isInside } from './canonical.ts';

export interface AdapterSession { sessionId: string; updatedAt: number }
export interface SessionMeta {
  app: App; sessionId: string; cwd: string | null; transcriptPath: string | null;
  startedAt: number | null; endedAt: number | null;
}
export type RecordKind = 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'plan' | 'meta' | 'unknown';
export interface AdapterRecord { recordId: string; offset: number; at: number; kind: RecordKind; text: string | null }
export interface RecordBatch { records: AdapterRecord[]; nextOffset: number }
export type AdapterMode = 'normal' | 'lab-only';

export interface Adapter {
  readonly app: App;
  readonly storeRoot: string;
  /** 'lab-only': may read a real store root while the gate is closed, lab-cwd sessions only. Default 'normal'. */
  readonly mode?: AdapterMode;
  /** Stable string describing the store format version the adapter understands (drift detection, M4.5). */
  formatFingerprint(): Promise<string>;
  /** Sessions with activity at or after `since` (epoch ms). */
  listSessions(since: number): Promise<AdapterSession[]>;
  sessionMeta(sessionId: string): Promise<SessionMeta>;
  /** Records after `fromOffset` (an adapter-defined monotonic position; 0 = start), at most `limit`. */
  readRecords(sessionId: string, fromOffset: number, limit: number): Promise<RecordBatch>;
}

export class StoreRootRefusedError extends Error {}

/** Real app stores (spec §3), for both $HOME and the account's home directory. Nothing here touches the disk. */
export function realStoreRoots(home?: string): string[] {
  const homes = home !== undefined ? [home] : [...new Set([homedir(), userInfo().homedir])];
  return homes.flatMap((h) => [join(h, '.claude'), join(h, '.codex'), join(h, '.cursor'), join(h, 'Library', 'Application Support', 'Cursor')]);
}

export const DEFAULT_LAB_ROOT = join(homedir(), 'Developer', 'aihub-lab');

/** M3: the 5.7 gate does not exist yet, so it is always closed. M5.7 replaces this with the gate-file check. */
export const historyGateOpen = (): boolean => false;

export interface GuardOptions { home?: string; gateOpen?: () => boolean }

/** True when `root` is inside, equal to, or a parent of a real store. Lexical (case-folded) check first, so a real
 *  store path is recognised before any file-system call; then the canonical path (nearest existing ancestor). Fails
 *  closed: if the canonical path cannot be computed for any reason other than "missing", the root counts as real. */
export function overlapsRealStore(root: string, home?: string): string | null {
  if (hasDotDot(root)) return `path with a '..' segment ${root}`;   // fail closed: lexical and kernel resolution can differ
  const roots = realStoreRoots(home);
  const lexical = resolve(root);
  const overlap = (p: string, rs: string[]) => rs.find((r) => isInside(p, r) || isInside(r, p)) ?? null;
  const lex = overlap(lexical, roots);
  if (lex) return lex;
  let canon: string;
  try { canon = canonicalPath(lexical); } catch { return `unresolvable path ${lexical}`; }
  const canonRoots: string[] = [];
  for (const r of roots) {
    try { canonRoots.push(canonicalPath(r)); } catch { return `unresolvable store root ${r}`; }   // fail closed, naming the root
  }
  return overlap(canon, roots) ?? overlap(canon, canonRoots);
}

export function assertStoreRootAllowed(storeRoot: string, opts: GuardOptions = {}): void {
  if ((opts.gateOpen ?? historyGateOpen)()) return;
  const hit = overlapsRealStore(storeRoot, opts.home);
  if (hit) throw new StoreRootRefusedError(`store root ${storeRoot} overlaps a real app store (${hit}); refused while the history gate (5.7) is closed`);
}

/** Spec §7.5 lab session: the recorded cwd is lexically inside the lab root AND its canonical path is inside the lab
 *  root's canonical path (a symlink from outside into the lab, a missing cwd, or an unresolvable one → not a lab cwd). */
export function isLabCwd(cwd: string | null, labRoot: string = DEFAULT_LAB_ROOT): boolean {
  if (cwd === null || cwd === '' || !isAbsolute(cwd) || hasDotDot(cwd)) return false;
  if (!isInside(resolve(cwd), resolve(labRoot))) return false;
  try { return isInside(canonicalPath(cwd), canonicalPath(labRoot)); } catch { return false; }
}

/** In-memory adapter for tests (synthetic data only). */
export class StubAdapter implements Adapter {
  readonly app: App;
  readonly storeRoot: string;
  readonly mode: AdapterMode;
  sessions = new Map<string, { meta: SessionMeta; records: AdapterRecord[]; updatedAt: number }>();
  calls: string[] = [];
  constructor(app: App, storeRoot: string, mode: AdapterMode = 'normal') { this.app = app; this.storeRoot = storeRoot; this.mode = mode; }

  addSession(sessionId: string, meta: Partial<SessionMeta> = {}, updatedAt = 0): void {
    this.sessions.set(sessionId, {
      meta: { app: this.app, sessionId, cwd: null, transcriptPath: null, startedAt: null, endedAt: null, ...meta },
      records: [], updatedAt,
    });
  }
  addRecord(sessionId: string, r: Omit<AdapterRecord, 'offset'>): void {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`no stub session ${sessionId}`);
    s.records.push({ ...r, offset: s.records.length + 1 });
    s.updatedAt = Math.max(s.updatedAt, r.at);
  }
  endSession(sessionId: string, at: number): void {
    const s = this.sessions.get(sessionId)!;
    s.meta.endedAt = at;
    s.updatedAt = Math.max(s.updatedAt, at);
  }
  async formatFingerprint() { return 'stub-v1'; }
  async listSessions(since: number) {
    this.calls.push(`list:${since}`);
    return [...this.sessions].filter(([, s]) => s.updatedAt >= since).map(([sessionId, s]) => ({ sessionId, updatedAt: s.updatedAt }));
  }
  async sessionMeta(sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`no stub session ${sessionId}`);
    return { ...s.meta };
  }
  async readRecords(sessionId: string, fromOffset: number, limit: number) {
    this.calls.push(`read:${sessionId}:${fromOffset}`);
    const all = this.sessions.get(sessionId)?.records ?? [];
    const records = all.filter((r) => r.offset > fromOffset).slice(0, limit);
    return { records, nextOffset: records.length > 0 ? records[records.length - 1].offset : fromOffset };
  }
}
