// packages/daemon/src/attribution/hash.ts — content identity of a changed file: sha256 (M8 "files match intended",
// M2 seen views) and the git blob id (compared with M6 snapshot trees for revert detection). Never for secret-pattern
// files, directories, symlinks, files over `maxBytes`, or unreadable files.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

export type FileState = { kind: 'missing' } | { kind: 'dir' } | { kind: 'symlink' } | { kind: 'other' }
  | { kind: 'file'; size: number; sha256: string | null; blob: string | null };

export function gitBlobId(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

export function fileState(abs: string, opts: { maxBytes: number; secret: boolean }): FileState {
  let st;
  try { st = lstatSync(abs); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'other' }; }
  if (st.isSymbolicLink()) return { kind: 'symlink' };
  if (st.isDirectory()) return { kind: 'dir' };
  if (!st.isFile()) return { kind: 'other' };
  if (opts.secret || st.size > opts.maxBytes) return { kind: 'file', size: st.size, sha256: null, blob: null };
  let buf: Buffer;
  try { buf = readFileSync(abs); } catch { return { kind: 'file', size: st.size, sha256: null, blob: null }; }
  return { kind: 'file', size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), blob: gitBlobId(buf) };
}
