// packages/daemon/src/snapshots/integrity.ts — integrity checks (master plan 6.5): verify every object of a snapshot by
// re-hashing it, `git fsck` of the whole store, and a random restore-compare.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseCoverageReport } from '../../../core/src/contracts/snapshot.ts';
import type { SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { STORE_ENV, gitSync, splitZ } from './git.ts';
import { checkStore, storeGit } from './store.ts';
import { blobSha1, treeMap } from './capture.ts';

/** Parse `git cat-file --batch` output into sha → content. */
function catBatch(storeDir: string, shas: string[]): Map<string, Buffer> {
  const out = storeGit(storeDir, ['cat-file', '--batch'], shas.join('\n') + '\n');
  const res = new Map<string, Buffer>();
  let i = 0;
  while (i < out.length) {
    const nl = out.indexOf(0x0a, i);
    const [sha, type, size] = out.subarray(i, nl).toString('latin1').split(' ');
    if (type === 'missing' || size === undefined) throw new Error(`object missing: ${sha}`);
    const n = Number(size);
    res.set(sha, out.subarray(nl + 1, nl + 1 + n));
    i = nl + 1 + n + 1;
  }
  return res;
}

/** Re-read every object of one snapshot and re-hash each blob. `seen` (shared across one fsck run) skips blobs already
 *  verified, so shared content is hashed once per run, not once per snapshot (review I4). */
export function verifySnapshot(storeDir: string, row: SnapshotRow, seen: Set<string> = new Set()): 'ok' | 'failed' {
  try {
    checkStore(storeDir);
    const tree = treeMap(storeDir, row.commit);
    if (storeGit(storeDir, ['rev-parse', `${row.commit}^{tree}`]).toString('utf8').trim() !== row.tree) return 'failed';
    const shas = [...new Set([...tree.values()].filter((v) => !v.startsWith('160000')).map((v) => v.split(' ')[1]))].filter((x) => !seen.has(x));
    for (let k = 0; k < shas.length; k += 500) {
      const chunk = shas.slice(k, k + 500);
      const got = catBatch(storeDir, chunk);
      for (const sha of chunk) { if (blobSha1(got.get(sha)!) !== sha) return 'failed'; seen.add(sha); }
    }
    const rep = storeGit(storeDir, ['cat-file', 'blob', `${row.reportRef}:report.json`]).toString('utf8');
    return parseCoverageReport(JSON.parse(rep)) ? 'ok' : 'failed';
  } catch { return 'failed'; }
}

export function fsckStore(storeDir: string): boolean {
  try { checkStore(storeDir); gitSync(['--git-dir', storeDir, 'fsck', '--full', '--strict', '--no-dangling', '--no-progress'], { env: STORE_ENV }); return true; }
  catch { return false; }
}

/** Random restore-compare without materialising a checkout (review I9: nothing is written to $TMPDIR): load the tree
 *  into a temp index held in the store directory (one fixed file, reused under the store lock), list it back with
 *  `ls-files -s`, and re-hash every blob through git's object reader. Proves the tree → index → blob round trip
 *  that `checkout-index` uses. Callers hold the store lock. */
export function restoreCompare(storeDir: string, row: SnapshotRow): boolean {
  const env = { ...STORE_ENV, GIT_INDEX_FILE: join(storeDir, 'aihub-check.index') };
  try {
    gitSync(['--git-dir', storeDir, 'read-tree', row.commit], { env });
    const staged = new Map<string, string>();
    for (const line of splitZ(gitSync(['--git-dir', storeDir, 'ls-files', '-s', '-z'], { env }))) {
      const tab = line.indexOf('\t');
      const [mode, sha] = line.slice(0, tab).split(' ');
      staged.set(line.slice(tab + 1), `${mode} ${sha}`);
    }
    const tree = treeMap(storeDir, row.commit);
    if (staged.size !== tree.size) return false;
    for (const [p, v] of tree) if (staged.get(p) !== v) return false;
    const shas = [...new Set([...tree.values()].filter((v) => !v.startsWith('160000')).map((v) => v.split(' ')[1]))];
    for (let k = 0; k < shas.length; k += 500) {
      const chunk = shas.slice(k, k + 500);
      const got = catBatch(storeDir, chunk);
      for (const sha of chunk) if (blobSha1(got.get(sha)!) !== sha) return false;
    }
    return true;
  } catch { return false; }
}

export const sha256Hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
