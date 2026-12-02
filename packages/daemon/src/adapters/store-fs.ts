// packages/daemon/src/adapters/store-fs.ts — the ONLY way an adapter touches a file inside an app store (review I3).
// Every path must be lexically inside the store root; every component below the root is lstat'ed and a symlink anywhere
// is refused; the file is opened O_RDONLY | O_NOFOLLOW and must be a regular file (fstat). Errors become AdapterError
// (ENOENT → the caller's "missing" code; ELOOP / symlink → io-error 'symlink'; EACCES → io-error 'permission').
// The lstat walk and the open are two steps; to close that window (review N3) the opened file's dev/ino must equal the
// final component's lstat, else io-error 'replaced'. (An intermediate component swapped to a symlink and back between
// the two steps is not detectable this way; app-owned stores make that contrived — known limit.)
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AdapterError } from './record.ts';
import type { AdapterErrorCode } from './record.ts';

export function storeRelative(root: string, abs: string): string[] {
  const r = relative(resolve(root), resolve(abs));
  if (r === '' || r === '..' || r.startsWith('..' + sep) || isAbsolute(r)) throw new AdapterError('io-error', 'path escapes the store root', 'path-escape');
  return r.split(sep);
}

function mapErr(e: unknown, missing: AdapterErrorCode): AdapterError {
  if (e instanceof AdapterError) return e;
  const code = (e as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new AdapterError(missing, 'no such store file');
  if (code === 'ELOOP') return new AdapterError('io-error', 'symlink in a store path', 'symlink');
  if (code === 'EACCES' || code === 'EPERM') return new AdapterError('io-error', 'store file not readable', 'permission');
  return new AdapterError('io-error', `store file error ${code ?? 'unknown'}`);
}

/** lstat of every component below the root; a symlink or a non-directory parent is refused. Returns the file's lstat. */
async function checkPath(root: string, abs: string): Promise<Stats> {
  const parts = storeRelative(root, abs);
  let cur = resolve(root);
  let st: Stats | null = null;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    st = await lstat(cur);
    if (st.isSymbolicLink()) throw new AdapterError('io-error', 'symlink in a store path', 'symlink');
    if (i < parts.length - 1 && !st.isDirectory()) throw new AdapterError('io-error', 'store path parent is not a directory', 'not-a-dir');
  }
  return st!;
}

export async function openStoreFile(root: string, abs: string, missing: AdapterErrorCode = 'session-missing'): Promise<{ fh: FileHandle; st: Stats }> {
  try {
    const pre = await checkPath(root, abs);
    const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile()) { await fh.close(); throw new AdapterError('io-error', 'store path is not a regular file', 'not-a-file'); }
    if (st.dev !== pre.dev || st.ino !== pre.ino) { await fh.close(); throw new AdapterError('io-error', 'store file replaced while opening', 'replaced'); }
    return { fh, st };
  } catch (e) { throw mapErr(e, missing); }
}

/** Metadata only (no open): the file's lstat if it is a regular file reachable without symlinks, else null. */
export async function lstatStoreFile(root: string, abs: string): Promise<Stats | null> {
  try { const st = await checkPath(root, abs); return st.isFile() ? st : null; } catch { return null; }
}

export async function readStoreBytes(root: string, abs: string, maxBytes: number, missing: AdapterErrorCode = 'store-missing'): Promise<Buffer> {
  const { fh, st } = await openStoreFile(root, abs, missing);
  try {
    if (st.size > maxBytes) throw new AdapterError('io-error', 'store file too large', 'too-large');
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const { bytesRead } = await fh.read(buf, off, st.size - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    return buf.subarray(0, off);
  } catch (e) { throw mapErr(e, missing); } finally { await fh.close(); }
}

export const readStoreText = async (root: string, abs: string, maxBytes: number, missing: AdapterErrorCode = 'store-missing'): Promise<string> =>
  (await readStoreBytes(root, abs, maxBytes, missing)).toString('utf8');
