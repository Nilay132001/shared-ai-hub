// packages/daemon/src/takeover/atomic.ts — atomic hub-home state writes and safe reads (m2-formats.md common rules):
// temp file O_CREAT|O_EXCL|O_NOFOLLOW with a random suffix in the same directory, mode 0600, fsync, rename(2), dir fsync.
// Reads accept only regular files (O_NOFOLLOW|O_NONBLOCK, fstat), with a byte cap.
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

export type ReadResult = { kind: 'missing' } | { kind: 'error'; why: string } | { kind: 'ok'; text: string };

export function atomicWriteFile(file: string, data: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(file)}.tmp-${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    const buf = Buffer.from(data, 'utf8');
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, file);
  const dfd = openSync(dir, constants.O_RDONLY);
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

export function readRegularFile(file: string, maxBytes: number): ReadResult {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'error', why: code === 'ELOOP' ? 'symlink refused' : `unreadable (${code ?? 'error'})` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { kind: 'error', why: 'not a regular file' };
    if (st.size > maxBytes) return { kind: 'error', why: `larger than ${maxBytes} bytes` };
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    return { kind: 'ok', text: buf.subarray(0, off).toString('utf8') };
  } finally { closeSync(fd); }
}
