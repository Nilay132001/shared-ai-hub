// packages/daemon/src/restart-guard.ts — bounded restart policy (Nilay 2026-11-13: "prevent repeated daemon crashes
// from creating endless restart loops or excessive logs"). Every start that gets past the lock records an attempt in
// `run/restarts.json`; a clean stop marks it clean. The guard trips when unclean attempts (crash, kill -9, start failure)
// reach `limit` within `windowMs` (fast loops: 5 in 10 min) or `longLimit` within `longWindowMs` (slow loops: 20 in
// 24 h). A tripped guard logs ONE line, sets `tripped` in the file and the daemon exits successfully, so launchd's
// KeepAlive {SuccessfulExit:false} stops respawning it. It stays tripped (later starts refuse without logging) until
// `aihubd --reset-restart-guard`. Writes are atomic (temp file + rename); nothing is deleted.
// A start failure that happens BEFORE the attempt is recorded (the lock or the guard file itself cannot be written —
// e.g. a full disk, EROFS, a damaged run dir) cannot be counted; it is raised as UncountedStartError, and under launchd
// main.ts exits 0 for it after one stderr line, so it can never loop either.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export interface RestartAttempt { at: number; pid: number; clean: boolean }
export interface RestartState { v: 1; attempts: RestartAttempt[]; tripped: { at: number; unclean: number } | null }
export interface RestartPolicy { limit: number; windowMs: number; longLimit: number; longWindowMs: number }
export const DEFAULT_RESTART_POLICY: Readonly<RestartPolicy> = Object.freeze({
  limit: 5, windowMs: 10 * 60_000, longLimit: 20, longWindowMs: 24 * 60 * 60_000,
});
const MAX_ATTEMPTS_KEPT = 200;

export type GuardDecision =
  | { allowed: true; uncleanInWindow: number; uncleanInLongWindow: number }
  | { allowed: false; uncleanInWindow: number; uncleanInLongWindow: number; newlyTripped: boolean };

export class CrashLoopError extends Error {}
/** A start failure the restart guard could not record (lock or guard file unwritable). */
export class UncountedStartError extends Error {
  constructor(message: string, options?: { cause?: unknown }) { super(message, options); }
}

const EMPTY: RestartState = { v: 1, attempts: [], tripped: null };

export function readRestartState(file: string): RestartState {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as RestartState;
    if (s?.v !== 1 || !Array.isArray(s.attempts)) return { ...EMPTY, attempts: [] };
    return { v: 1, attempts: s.attempts.filter((a) => Number.isSafeInteger(a?.at) && typeof a.clean === 'boolean'), tripped: s.tripped ?? null };
  } catch {
    return { ...EMPTY, attempts: [] };   // missing or unreadable: start fresh (a corrupt file must not block the daemon forever)
  }
}

function writeState(file: string, s: RestartState): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

/** Decide whether this start may proceed; records the attempt (or the trip). Call only while holding the lock.
 *  Throws if the state file cannot be written (the caller turns that into UncountedStartError). */
export function guardStart(file: string, now: number, pid: number, policy: RestartPolicy = DEFAULT_RESTART_POLICY, reset = false): GuardDecision {
  const s = reset ? { ...EMPTY, attempts: [] } : readRestartState(file);
  const horizon = Math.max(policy.windowMs, policy.longWindowMs);
  const kept = s.attempts.filter((a) => now - a.at < horizon).slice(-MAX_ATTEMPTS_KEPT);
  const unclean = kept.filter((a) => !a.clean && now - a.at < policy.windowMs).length;
  const uncleanLong = kept.filter((a) => !a.clean && now - a.at < policy.longWindowMs).length;
  if (s.tripped) return { allowed: false, uncleanInWindow: unclean, uncleanInLongWindow: uncleanLong, newlyTripped: false };
  if (unclean >= policy.limit || uncleanLong >= policy.longLimit) {
    writeState(file, { v: 1, attempts: kept, tripped: { at: now, unclean: Math.max(unclean, uncleanLong) } });
    return { allowed: false, uncleanInWindow: unclean, uncleanInLongWindow: uncleanLong, newlyTripped: true };
  }
  writeState(file, { v: 1, attempts: [...kept, { at: now, pid, clean: false }], tripped: null });
  return { allowed: true, uncleanInWindow: unclean, uncleanInLongWindow: uncleanLong };
}

/** Mark this process's attempt clean (called at the end of a clean stop). Never throws. */
export function markCleanStop(file: string, pid: number): void {
  try {
    const s = readRestartState(file);
    const mine = s.attempts.findLast((a) => a.pid === pid);
    if (mine) mine.clean = true;
    writeState(file, s);
  } catch { /* a failed write only means this stop counts as unclean */ }
}

/** One stderr line (not a stack trace) per crash, then exit 1 — counted by the guard because the attempt was already
 *  recorded as unclean. Keeps launchd.err.log at one line per crash. */
export function installCrashHandler(write: (s: string) => void = (s) => { process.stderr.write(s); }, exit: (code: number) => void = (c) => process.exit(c)): void {
  const crash = (kind: string) => (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    try { write(`aihubd: ${kind}: ${msg.split('\n')[0].slice(0, 500)}\n`); } catch { /* nothing else we can do */ }
    exit(1);
  };
  process.on('uncaughtException', crash('crashed (uncaught exception)'));
  process.on('unhandledRejection', crash('crashed (unhandled rejection)'));
}
