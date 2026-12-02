// packages/daemon/src/snapshots/config.ts — optional `config/snapshots.json` (contract §0). Strict: unknown key, wrong
// type or version → the snapshot component does not start (the daemon logs why; nothing else is affected).
import { readFileSync } from 'node:fs';
import { DEFAULT_QUOTA_REPO_BYTES, DEFAULT_QUOTA_TOTAL_BYTES } from './engine.ts';

export interface SnapshotConfig { quotaRepoBytes: number; quotaTotalBytes: number; backupDir: string | null }
export const DEFAULT_SNAPSHOT_CONFIG: SnapshotConfig = Object.freeze({ quotaRepoBytes: DEFAULT_QUOTA_REPO_BYTES, quotaTotalBytes: DEFAULT_QUOTA_TOTAL_BYTES, backupDir: null });
export class SnapshotConfigError extends Error {}

export function parseSnapshotConfig(text: string): SnapshotConfig {
  let x: unknown;
  try { x = JSON.parse(text); } catch { throw new SnapshotConfigError('config/snapshots.json is not JSON'); }
  if (typeof x !== 'object' || x === null || Array.isArray(x)) throw new SnapshotConfigError('config/snapshots.json must be an object');
  const o = x as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !['v', 'quotaRepoBytes', 'quotaTotalBytes', 'backupDir'].includes(k));
  if (unknown.length > 0) throw new SnapshotConfigError(`config/snapshots.json: ${unknown.length} unknown key(s)`);
  if (o.v !== 1) throw new SnapshotConfigError('config/snapshots.json: v must be 1');
  const c: SnapshotConfig = { ...DEFAULT_SNAPSHOT_CONFIG };
  for (const k of ['quotaRepoBytes', 'quotaTotalBytes'] as const) {
    if (o[k] === undefined) continue;
    if (!Number.isSafeInteger(o[k]) || (o[k] as number) <= 0) throw new SnapshotConfigError(`config/snapshots.json: ${k} must be a positive integer`);
    c[k] = o[k] as number;
  }
  if (o.backupDir !== undefined && o.backupDir !== null) {
    if (typeof o.backupDir !== 'string' || !o.backupDir.startsWith('/')) throw new SnapshotConfigError('config/snapshots.json: backupDir must be an absolute path or null');
    c.backupDir = o.backupDir;
  }
  if (c.quotaRepoBytes > c.quotaTotalBytes) throw new SnapshotConfigError('config/snapshots.json: quotaRepoBytes exceeds quotaTotalBytes');
  return c;
}

/** Missing file → defaults; anything invalid → throws SnapshotConfigError. */
export function loadSnapshotConfig(file: string): SnapshotConfig {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_SNAPSHOT_CONFIG };
    throw new SnapshotConfigError(`config/snapshots.json unreadable: ${(e as NodeJS.ErrnoException).code}`);
  }
  return parseSnapshotConfig(text);
}
