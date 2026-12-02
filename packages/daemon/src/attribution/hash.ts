// packages/daemon/src/attribution/hash.ts — content identity of a changed file: sha256 (M8 "files match intended",
// M2 seen views) and the git blob id (compared with M6 snapshot trees for revert detection). Never for secret-pattern
// files, directories, symlinks, files over `maxBytes`, or unreadable files.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

export type FileState = { kind: 'missing' } | { kind: 'dir' } | { kind: 'symlink' } | { kind: 'other' }
  | { kind: 'file'; size: number; sha256: string | null; blob: string | null };

export function gitBlobId(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

// Review M1: one open with O_NOFOLLOW|O_NONBLOCK, then fstat on the fd — no lstat/read race (a path swapped for a
// symlink is never followed, a FIFO never blocks the daemon), and the read is capped at maxBytes.
export function fileState(abs: string, opts: { maxBytes: number; secret: boolean }): FileState {
  let fd: number;
  try { fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    if (code === 'ELOOP') return { kind: 'symlink' };
    return { kind: 'other' };
  }
  try {
    const st = fstatSync(fd);
    if (st.isDirectory()) return { kind: 'dir' };
    if (!st.isFile()) return { kind: 'other' };
    if (opts.secret || st.size > opts.maxBytes) return { kind: 'file', size: st.size, sha256: null, blob: null };
    const buf = Buffer.alloc(opts.maxBytes + 1);
    let n = 0;
    try {
      for (;;) { const r = readSync(fd, buf, n, buf.length - n, null); if (r === 0) break; n += r; if (n > opts.maxBytes) break; }
    } catch { return { kind: 'file', size: st.size, sha256: null, blob: null }; }
    if (n > opts.maxBytes) return { kind: 'file', size: n, sha256: null, blob: null };   // grew past the cap
    const content = buf.subarray(0, n);
    return { kind: 'file', size: n, sha256: createHash('sha256').update(content).digest('hex'), blob: gitBlobId(content) };
  } finally { closeSync(fd); }
}
