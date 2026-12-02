// packages/daemon/src/snapshots/store.ts — one standalone bare store per source repo, no alternates (spec §5, 6.1, 6.8).
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { repoIdOf } from '../../../core/src/contracts/snapshot.ts';
import { STORE_ENV, SOURCE_FLAGS, gitSync, gitText } from './git.ts';

export class StoreRefusedError extends Error {}

export interface RepoInfo { repoId: string; commonDir: string; worktreePath: string; head: string | null; branch: string | null }

/** Worktree root (canonical) and repo identity. Throws GitError if `path` is not inside a git worktree. */
export function repoInfo(path: string, env: Record<string, string> = {}): RepoInfo {
  const real = realpathSync.native(path);
  const top = gitText([...SOURCE_FLAGS, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
    { cwd: real, env }).split('\n');
  const worktreePath = realpathSync.native(top[0]);
  const commonDir = realpathSync.native(top[1]);
  let head: string | null = null;
  let branch: string | null = null;
  try { head = gitText([...SOURCE_FLAGS, 'rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: worktreePath, env }).trim() || null; } catch { head = null; }
  try { branch = gitText([...SOURCE_FLAGS, 'symbolic-ref', '-q', '--short', 'HEAD'], { cwd: worktreePath, env }).trim() || null; } catch { branch = null; }
  return { repoId: repoIdOf(commonDir), commonDir, worktreePath, head, branch };
}

export const storePath = (snapshotsDir: string, repoId: string): string => join(snapshotsDir, `${repoId}.git`);

/** Create (if needed) and check the store. Never has alternates; config pinned. */
export function ensureStore(snapshotsDir: string, repoId: string): string {
  if (!/^[0-9a-f]{64}$/.test(repoId)) throw new Error('ensureStore: bad repoId');
  mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });
  const dir = storePath(snapshotsDir, repoId);
  if (!existsSync(dir)) {
    gitSync(['init', '-q', '--bare', '--object-format=sha1', dir], { env: STORE_ENV });
    for (const [k, v] of [['gc.auto', '0'], ['core.logAllRefUpdates', 'false'], ['core.precomposeUnicode', 'true'],
      ['receive.denyDeletes', 'false'], ['gc.reflogExpire', 'now']]) {
      gitSync(['--git-dir', dir, 'config', k, v], { env: STORE_ENV });
    }
  }
  checkStore(dir);
  return dir;
}

export function checkStore(dir: string): void {
  if (existsSync(join(dir, 'objects', 'info', 'alternates'))) throw new StoreRefusedError(`store has alternates: ${dir}`);
  if (gitText(['--git-dir', dir, 'rev-parse', '--is-bare-repository'], { env: STORE_ENV }).trim() !== 'true') {
    throw new StoreRefusedError(`store is not bare: ${dir}`);
  }
}

/** Bytes used by a store directory (lstat sizes, no symlink following). */
export function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else n += lstatSync(p).size;
    }
  };
  walk(dir);
  return n;
}

export const storeGit = (dir: string, args: string[], input?: string | Buffer): Buffer =>
  gitSync(['--git-dir', dir, ...args], { env: STORE_ENV, input });
