// packages/core/src/ids.ts — ULIDs, worktree ids (sha256 of realpath) and idempotent event ids (spec §8).
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { App, EventId, Ulid, WorktreeId } from './types.ts';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

let lastTime = -1;
let lastRand: number[] = [];   // 16 base32 digits (80 bits)

/** The 10-char Crockford time prefix of a ULID (shared with Swift through testdata/vectors/ulid.json). */
export function ulidTimePrefix(t: number): string {
  if (!Number.isSafeInteger(t) || t < 0 || t > 2 ** 48 - 1) throw new Error(`ulid time out of range: ${t}`);
  let s = '';
  for (let i = 0; i < 10; i++) { s = CROCKFORD[t % 32] + s; t = Math.floor(t / 32); }
  return s;
}

function incremented(digits: number[]): number[] {
  const out = [...digits];
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] < 31) { out[i]++; return out; }
    out[i] = 0;
  }
  throw new Error('ulid random component overflow within one millisecond');
}

export function ulid(now: number = Date.now()): Ulid {
  if (!Number.isSafeInteger(now) || now < 0 || now > 2 ** 48 - 1) throw new Error(`ulid time out of range: ${now}`);
  if (now <= lastTime) {
    lastRand = incremented(lastRand);
    now = lastTime;              // keep ordering even if the clock steps back
  } else {
    lastTime = now;
    lastRand = [...randomBytes(16)].map((b) => b % 32);
  }
  return (ulidTimePrefix(now) + lastRand.map((d) => CROCKFORD[d]).join('')) as Ulid;
}

export function ulidTime(id: string): number {
  let t = 0;
  for (const c of id.slice(0, 10)) {
    const v = CROCKFORD.indexOf(c);
    if (v < 0) throw new Error(`not a ulid: ${id}`);
    t = t * 32 + v;
  }
  return t;
}

/** sha256 of an already-canonical path string (the cross-language contract; testdata/vectors/ids.json). */
export const worktreeIdOfCanonical = (canonical: string): WorktreeId => sha256(canonical) as WorktreeId;
export const worktreeId = (path: string): WorktreeId => worktreeIdOfCanonical(realpathSync.native(path));

/** The canonical worktree root for a cwd: realpath(cwd), then the nearest ancestor (or itself) containing `.git`. */
export function worktreeRoot(cwd: string): string | null {
  let d: string;
  try { d = realpathSync.native(cwd); } catch { return null; }
  for (;;) {
    if (existsSync(join(d, '.git'))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** File-name key for per-session state (`state/seen`, `state/verified`, `state/taint`, `clones/`): sha256(app NUL sessionId). */
export function sessionKey(app: App, sessionId: string): string {
  if (sessionId === '') throw new Error('sessionKey: sessionId must not be empty');
  if (sessionId.includes('\0')) throw new Error('sessionKey: sessionId must not contain NUL');
  return sha256(`${app}\0${sessionId}`);
}

export type EventSource = { recordId: string } | { hookSeq: number };

export function eventId(app: App, sessionId: string, event: string, source: EventSource): EventId {
  if (sessionId.includes('\0')) throw new Error('eventId: sessionId must not contain NUL');
  if (event === '') throw new Error('eventId: event must not be empty');
  if (event.includes('\0')) throw new Error('eventId: event must not contain NUL');
  let tail: string;
  if ('recordId' in source) {
    if (source.recordId.includes('\0')) throw new Error('eventId: recordId must not contain NUL');
    tail = `record:${source.recordId}`;
  } else {
    if (!Number.isSafeInteger(source.hookSeq) || source.hookSeq < 0) throw new Error(`eventId: invalid hookSeq ${source.hookSeq}`);
    tail = `hook:${source.hookSeq}`;
  }
  return sha256(`${app}\0${sessionId}\0${event}\0${tail}`) as EventId;
}
