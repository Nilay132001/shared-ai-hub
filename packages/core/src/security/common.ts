// packages/core/src/security/common.ts — small helpers shared by the M5 security modules (contract m5-policy.md, common
// rules): Result values, strict-object checks, sha256, atomic 0600 writes and fsynced CRC-framed appends.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { encodeFrame } from '../frame.ts';

export type Result<T, E extends string> = { ok: true; value: T } | { ok: false; error: E; detail: string };
export const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
export const err = <E extends string>(error: E, detail = ''): { ok: false; error: E; detail: string } =>
  ({ ok: false, error, detail });

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** An id or session id we are willing to persist or print: 1–128 chars of `[A-Za-z0-9._:-]`. */
export const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
export const isSafeId = (x: unknown): x is string => typeof x === 'string' && SAFE_ID.test(x);
export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const isUlid = (x: unknown): x is string => typeof x === 'string' && ULID_RE.test(x);
export const SHA256_RE = /^[0-9a-f]{64}$/;

export const isObj = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

/** True iff `x` is a plain object whose keys are exactly `keys` (any order). */
export function exactKeys(x: unknown, keys: readonly string[]): x is Record<string, unknown> {
  if (!isObj(x)) return false;
  const k = Object.keys(x);
  return k.length === keys.length && keys.every((n) => Object.prototype.hasOwnProperty.call(x, n));
}

export const isStrArray = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');
export const isSafeInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);

/** Atomic write: temp file (O_EXCL|O_NOFOLLOW, random suffix) in the same directory, fsync, rename, fsync dir. 0600. */
export function atomicWrite(file: string, data: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  fsyncDir(dir);
}

export function fsyncDir(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY);
  try { fsyncSync(fd); } catch { /* some file systems refuse directory fsync; the rename is still atomic */ } finally { closeSync(fd); }
}

/** Append one CRC-framed record with a single write(2), then fsync. Regular files only (O_NOFOLLOW). */
export function appendFramed(file: string, value: object): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const line = encodeFrame(value);
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const buf = Buffer.from(line, 'utf8');
    const n = writeSync(fd, buf);
    if (n !== buf.length) { writeSync(fd, '\n'); throw new Error('short write'); }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read a regular file (no symlink) as UTF-8; `null` when it does not exist. Throws on other errors. */
export function readRegular(file: string, maxBytes = 1 << 20): string | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    const buf = readFileSync(fd);
    if (buf.length > maxBytes) throw new Error(`file over ${maxBytes} bytes`);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}
