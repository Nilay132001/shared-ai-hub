// packages/core/src/ids.ts — ULIDs, worktree ids (sha256 of realpath) and idempotent event ids (spec §8).
import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { App, EventId, Ulid, WorktreeId } from './types.ts';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

let lastTime = -1;
let lastRand: number[] = [];   // 16 base32 digits (80 bits)

function encodeTime(t: number): string {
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
  return (encodeTime(now) + lastRand.map((d) => CROCKFORD[d]).join('')) as Ulid;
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

export const worktreeId = (path: string): WorktreeId => sha256(realpathSync.native(path)) as WorktreeId;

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
