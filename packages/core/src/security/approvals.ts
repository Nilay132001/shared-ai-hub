// packages/core/src/security/approvals.ts — the trusted approvals store, READ side (m5-policy.md §7.0). Human-only grants
// — the real-history gate and content releases — live in `/Library/Application Support/AIHub/approvals` (root:wheel, dir
// 0755, files 0644). The only writer is the installed, root-owned, self-contained Swift helper
// `/Library/PrivilegedHelperTools/aihub-approvals` (swift-approvals/), run through `sudo -k`; no code from the hub
// checkout and no user-writable interpreter ever runs privileged (review R-C1). Installing that helper is a Nilay STOP
// (M12). This module only reads, and refuses anything not owned by the trusted uid, group/other-writable (at any level of
// the path), a symlink, a hard link, or reached through a non-canonical path.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Result } from './common.ts';
import { err, ok } from './common.ts';

export const SYSTEM_APPROVALS_DIR = '/Library/Application Support/AIHub/approvals';
/** The installed helper. Never a path inside the checkout, never run through `node`. */
export const APPROVALS_HELPER = '/Library/PrivilegedHelperTools/aihub-approvals';
export interface ApprovalsStore { readonly dir: string; readonly trustedUid: number }
/** The only production store. Tests build their own with `trustedUid = process.getuid()` (structural test 5.S). */
export const systemApprovalsStore = (): ApprovalsStore => ({ dir: SYSTEM_APPROVALS_DIR, trustedUid: 0 });

export type TrustError = 'missing' | 'untrusted-dir' | 'untrusted-file' | 'unreadable';

/** Every directory from `/` to `dir` is a real directory owned by `uid` or root and not group/other-writable. */
export function dirChainTrusted(dir: string, uid: number): boolean {
  if (!dir.startsWith('/')) return false;
  try {
    if (realpathSync.native(dir) !== dir) return false;
    for (let p = dir; ; p = dirname(p)) {
      const st = lstatSync(p);
      if (!st.isDirectory() || st.isSymbolicLink() || (st.uid !== uid && st.uid !== 0) || (st.mode & 0o022) !== 0) return false;
      if (p === '/') return true;
    }
  } catch {
    return false;
  }
}

/** Read one file of the store; every trust check must pass. `missing` when the store or the file does not exist. */
export function readTrusted(s: ApprovalsStore, name: string, maxBytes = 1 << 20): Result<string, TrustError> {
  if (!/^[a-z][a-z0-9.-]{0,63}$/.test(name)) return err('unreadable', 'name');
  try { lstatSync(s.dir); } catch { return err('missing'); }
  if (!dirChainTrusted(s.dir, s.trustedUid)) return err('untrusted-dir');
  let fd: number;
  try {
    fd = openSync(join(s.dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? err('missing') : code === 'ELOOP' ? err('untrusted-file', 'symlink') : err('unreadable', code ?? '');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== s.trustedUid || (st.mode & 0o022) !== 0 || st.nlink !== 1) return err('untrusted-file');
    const buf = readFileSync(fd);
    if (buf.length > maxBytes) return err('unreadable', 'too large');
    return ok(buf.toString('utf8'));
  } catch {
    return err('unreadable');
  } finally {
    closeSync(fd);
  }
}

/** The privileged helper may be run only if it is a regular, single-link, root-owned file, not group/other-writable, in
 *  a root-owned chain. Otherwise nothing is elevated (the CLI says the helper is not installed). */
export function helperTrusted(path: string = APPROVALS_HELPER, trustedUid = 0): Result<string, 'missing' | 'untrusted'> {
  let st;
  try { st = lstatSync(path); } catch { return err('missing'); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.uid !== trustedUid || (st.mode & 0o022) !== 0) return err('untrusted', 'file');
  if (!dirChainTrusted(dirname(path), trustedUid)) return err('untrusted', 'directory');
  return ok(path);
}
