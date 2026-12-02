// packages/daemon/src/snapshots/bundle.ts — optional nightly `git bundle` backup of a store (master plan 6.7). Off unless
// `config/snapshots.json` names a `backupDir`. Before bundling, the catalog rows of the repo are written into the store
// as `refs/snap-catalog` (catalog.json), so a bundle alone can rebuild a store AND its catalog after hub-home loss
// (review I7). The bundle is written under a temp name, verified, then renamed; the last `keep` bundles per repo are kept.
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { STORE_ENV, gitSync } from './git.ts';
import { checkStore, storeGit } from './store.ts';

export const CATALOG_REF = 'refs/snap-catalog';
export interface CatalogExportV1 { v: 1; repoId: string; exportedAt: number; rows: SnapshotRow[] }
const IDENT = { GIT_AUTHOR_NAME: 'aihub', GIT_AUTHOR_EMAIL: 'aihub@localhost', GIT_COMMITTER_NAME: 'aihub', GIT_COMMITTER_EMAIL: 'aihub@localhost' };

/** Write the catalog rows into the store (one parentless commit at refs/snap-catalog). Caller holds the store lock. */
export function exportCatalog(storeDir: string, repoId: string, rows: SnapshotRow[], now: number): string {
  const body = JSON.stringify({ v: 1, repoId, exportedAt: now, rows } satisfies CatalogExportV1);
  const blob = storeGit(storeDir, ['hash-object', '-w', '--stdin'], body).toString('utf8').trim();
  const tree = storeGit(storeDir, ['mktree'], `100644 blob ${blob}\tcatalog.json\n`).toString('utf8').trim();
  const sec = Math.floor(now / 1000);
  const commit = gitSync(['--git-dir', storeDir, 'commit-tree', tree, '-m', 'aihub snapshot catalog export'],
    { env: { ...STORE_ENV, ...IDENT, GIT_AUTHOR_DATE: `${sec} +0000`, GIT_COMMITTER_DATE: `${sec} +0000` } }).toString('utf8').trim();
  storeGit(storeDir, ['update-ref', CATALOG_REF, commit]);
  return commit;
}

export function readCatalogExport(storeDir: string): CatalogExportV1 | null {
  try {
    const x = JSON.parse(storeGit(storeDir, ['cat-file', 'blob', `${CATALOG_REF}:catalog.json`]).toString('utf8')) as CatalogExportV1;
    return x && x.v === 1 && Array.isArray(x.rows) && typeof x.repoId === 'string' ? x : null;
  } catch { return null; }
}

/** Caller holds the store lock (engine.backup). */
export function backupStore(storeDir: string, destDir: string, repoId: string, now: number, keep = 7): string {
  if (!destDir.startsWith('/')) throw new Error('backupDir must be absolute');
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const day = new Date(now).toISOString().slice(0, 10).replaceAll('-', '');
  const final = join(destDir, `${repoId}-${day}.bundle`);
  const tmp = `${final}.tmp-${process.pid}`;
  gitSync(['--git-dir', storeDir, 'bundle', 'create', '--quiet', tmp, '--all'], { env: STORE_ENV });
  verifyBundle(tmp);
  renameSync(tmp, final);
  pruneBundles(destDir, repoId, keep);
  return final;
}

/** Keep the newest `keep` bundles of one repo (names `<repoId>-YYYYMMDD.bundle` only; nothing else is touched). */
export function pruneBundles(destDir: string, repoId: string, keep: number): string[] {
  const re = new RegExp(`^${repoId}-\\d{8}\\.bundle$`);
  const mine = readdirSync(destDir).filter((f) => re.test(f)).sort();
  const old = mine.slice(0, Math.max(0, mine.length - keep));
  for (const f of old) rmSync(join(destDir, f));
  return old;
}

export function verifyBundle(path: string): void {
  gitSync(['bundle', 'verify', '--quiet', path], { env: STORE_ENV });
}

/** Disaster recovery: a fresh bare store from a bundle, with the store config of ensureStore and its checks (review M9). */
export function storeFromBundle(bundle: string, newStoreDir: string): void {
  gitSync(['init', '-q', '--bare', '--object-format=sha1', newStoreDir], { env: STORE_ENV });
  for (const [k, v] of [['gc.auto', '0'], ['core.logAllRefUpdates', 'false'], ['core.precomposeUnicode', 'true'],
    ['receive.denyDeletes', 'false'], ['gc.reflogExpire', 'now']]) {
    gitSync(['--git-dir', newStoreDir, 'config', k, v], { env: STORE_ENV });
  }
  gitSync(['--git-dir', newStoreDir, 'fetch', '--quiet', bundle, 'refs/*:refs/*'], { env: STORE_ENV });
  checkStore(newStoreDir);
}
