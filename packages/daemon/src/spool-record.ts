// packages/daemon/src/spool-record.ts — validation of one decoded spool line against the M2 spool record v1
// (NOTES/contracts/m2-formats.md §1, draft v2, 2026-11-13; §1 unchanged since v1). Required keys are type-checked; unknown extra keys are
// tolerated, counted and NOT stored (allow-listed projection). A line that fails is quarantined, never ingested.
import { isApp } from '../../core/src/types.ts';
import type { App } from '../../core/src/types.ts';

export interface SpoolRecordV1 {
  v: 1; id: string; at: number; app: App;
  session: { app: App; sessionId: string; transcriptPath: string | null };
  event: string; worktree: string | null; cwd: string; tool: string | null; shape: string[];
  decision: 'allow' | 'deny' | 'context'; reason: string | null; paths: string[]; clone: string | null; flags: string[];
  hook: { pid: number; durMs: number };
}

const HEX64 = /^[0-9a-f]{64}$/;
const isStr = (x: unknown): x is string => typeof x === 'string';
const isStrOrNull = (x: unknown) => x === null || typeof x === 'string';
const isStrArr = (x: unknown) => Array.isArray(x) && x.every(isStr);
const isInt = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);

export const SPOOL_KEYS = Object.freeze(['v', 'id', 'at', 'app', 'session', 'event', 'worktree', 'cwd', 'tool', 'shape', 'decision',
  'reason', 'paths', 'clone', 'flags', 'hook'] as const);
const KEYSET = new Set<string>(SPOOL_KEYS);

/** `record` is an allow-listed projection: only the contract keys (and only app/sessionId/transcriptPath inside
 *  `session`, pid/durMs inside `hook`), so an unexpected content-bearing key can never reach the database. */
export type SpoolCheck =
  | { ok: true; record: SpoolRecordV1; unknownKeys: string[] }
  | { ok: false; reason: 'unknown-version' | 'bad-schema'; field: string };

export function checkSpoolRecord(x: Record<string, unknown>): SpoolCheck {
  if (x.v !== 1) return { ok: false, reason: 'unknown-version', field: 'v' };
  const bad = (field: string): SpoolCheck => ({ ok: false, reason: 'bad-schema', field });
  if (!isStr(x.id) || !HEX64.test(x.id)) return bad('id');
  if (!isInt(x.at)) return bad('at');
  if (!isApp(x.app)) return bad('app');
  const s = x.session;
  if (!isObj(s) || s.app !== x.app || !isStr(s.sessionId) || s.sessionId === '' || !isStrOrNull(s.transcriptPath)) return bad('session');
  if (!isStr(x.event) || x.event === '') return bad('event');
  if (!(x.worktree === null || (isStr(x.worktree) && HEX64.test(x.worktree)))) return bad('worktree');
  if (!isStr(x.cwd)) return bad('cwd');
  if (!isStrOrNull(x.tool)) return bad('tool');
  if (!isStrArr(x.shape)) return bad('shape');
  if (x.decision !== 'allow' && x.decision !== 'deny' && x.decision !== 'context') return bad('decision');
  if (!isStrOrNull(x.reason)) return bad('reason');
  if (!isStrArr(x.paths)) return bad('paths');
  if (!isStrOrNull(x.clone)) return bad('clone');
  if (!isStrArr(x.flags)) return bad('flags');
  if (!isObj(x.hook) || !isInt(x.hook.pid) || !isInt(x.hook.durMs)) return bad('hook');
  const sess = s as { app: App; sessionId: string; transcriptPath: string | null };
  const hook = x.hook as { pid: number; durMs: number };
  const record = {
    v: 1, id: x.id, at: x.at, app: x.app, session: { app: sess.app, sessionId: sess.sessionId, transcriptPath: sess.transcriptPath },
    event: x.event, worktree: x.worktree, cwd: x.cwd, tool: x.tool, shape: x.shape, decision: x.decision, reason: x.reason,
    paths: x.paths, clone: x.clone, flags: x.flags, hook: { pid: hook.pid, durMs: hook.durMs },
  } as SpoolRecordV1;
  return { ok: true, record, unknownKeys: Object.keys(x).filter((k) => !KEYSET.has(k)) };
}
