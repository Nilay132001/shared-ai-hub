// packages/daemon/src/disk.ts — disk monitor and degraded modes (master plan 3.5; spec §5 quotas, §8 disk full).
// The mode is the worse of two pressures:
//   quota pressure  (spec §5: thin at 80 %, pinned-only at 95 % of the snapshot quota) — supplied by M6; 0 in M3.
//   volume pressure (absolute free bytes on the hub home's volume, so a normal, fairly full dev disk is not degraded):
//                   thin when free < thinFreeBytes (10 GiB), pinned-only when free < pinnedFreeBytes (2 GiB).
//   read-only       free < minFreeBytes (256 MiB), or a DB write failed with ENOSPC / SQLITE_FULL: no DB writes
//                   (ingest and reconcile pause; the spool keeps the events, so nothing is lost); RPC keeps working.
// Leaving a mode needs headroom (quota: 2 points; volume: 10 % above the byte threshold; read-only: 2 × minFreeBytes),
// so the mode does not flap. Nothing here ever deletes data to free space (spec §11). The defaults were approved by
// Nilay on 2026-11-13 ("use the proposed configurable disk thresholds initially") and are configurable: the
// `diskThresholds` object in `config/daemon.json`, overridden by the AIHUB_DISK_THRESHOLDS environment variable.
import { readFileSync, statfsSync } from 'node:fs';
import type { DaemonComponent } from './daemon.ts';
import type { Logger } from './log.ts';

export type DiskMode = 'normal' | 'thin' | 'pinned-only' | 'read-only';
export interface FreeSpace { totalBytes: number; freeBytes: number }
export type FreeSpaceSource = () => FreeSpace;
export interface DiskThresholds {
  quotaThinPct: number; quotaPinnedPct: number; quotaHysteresisPct: number;
  thinFreeBytes: number; pinnedFreeBytes: number; minFreeBytes: number; freeHysteresis: number;
}
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
export const DEFAULT_THRESHOLDS: Readonly<DiskThresholds> = Object.freeze({
  quotaThinPct: 80, quotaPinnedPct: 95, quotaHysteresisPct: 2,
  thinFreeBytes: 10 * GiB, pinnedFreeBytes: 2 * GiB, minFreeBytes: 256 * MiB, freeHysteresis: 1.1,
});

export const statfsSource = (path: string): FreeSpaceSource => () => {
  const s = statfsSync(path);
  return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
};

export function isDiskFullError(e: unknown): boolean {
  const x = e as { code?: string; errcode?: number; message?: string } | null;
  if (!x) return false;
  return x.code === 'ENOSPC' || x.errcode === 13 || /database or disk is full/i.test(x.message ?? '');
}

/** Parse a threshold override (JSON object with a subset of DiskThresholds keys, all positive numbers,
 *  freeHysteresis > 1). Anything malformed is an error: the daemon refuses to start rather than guess. */
export function parseThresholds(json: string, label = 'AIHUB_DISK_THRESHOLDS'): DiskThresholds {
  let v: unknown;
  try { v = JSON.parse(json); } catch { throw new Error(`${label}: not valid JSON`); }
  return thresholdsFrom(v, label);
}

/** Validate a thresholds object; errors are prefixed with `label`, the source the value came from (env variable or
 *  `<config file>: diskThresholds`). */
export function thresholdsFrom(v0: unknown, label = 'AIHUB_DISK_THRESHOLDS'): DiskThresholds {
  const v = v0 as Record<string, unknown>;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${label} must be a JSON object`);
  const out: DiskThresholds = { ...DEFAULT_THRESHOLDS };
  const sep = label.endsWith('diskThresholds') ? '.' : ': ';
  for (const [k, x] of Object.entries(v)) {
    if (!(k in DEFAULT_THRESHOLDS)) throw new Error(`${label}: unknown key ${k}`);
    if (typeof x !== 'number' || !(x > 0)) throw new Error(`${label}${sep}${k} must be a positive number`);
    if (k === 'freeHysteresis' && !(x > 1)) throw new Error(`${label}${sep}freeHysteresis must be > 1`);
    (out as unknown as Record<string, number>)[k] = x;
  }
  return out;
}

export type ThresholdsSource = 'default' | 'config' | 'env';

/** Effective thresholds: AIHUB_DISK_THRESHOLDS (env) > `diskThresholds` in config/daemon.json > defaults. The config
 *  file is `{"v": 1, "diskThresholds": {...}}`; a missing file means defaults; an invalid one is an error. */
export function resolveThresholds(configFile: string, envValue: string | undefined): { thresholds: DiskThresholds; source: ThresholdsSource } {
  if (envValue !== undefined && envValue !== '') return { thresholds: parseThresholds(envValue), source: 'env' };
  let text: string;
  try { text = readFileSync(configFile, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { thresholds: { ...DEFAULT_THRESHOLDS }, source: 'default' };
    throw e;
  }
  let cfg: Record<string, unknown>;
  try { cfg = JSON.parse(text) as Record<string, unknown>; } catch { throw new Error(`${configFile}: not valid JSON`); }
  if (cfg === null || typeof cfg !== 'object' || cfg.v !== 1) throw new Error(`${configFile}: must be an object with "v": 1`);
  for (const k of Object.keys(cfg)) if (k !== 'v' && k !== 'diskThresholds' && k !== 'components') throw new Error(`${configFile}: unknown key ${k}`);
  if (cfg.diskThresholds === undefined) return { thresholds: { ...DEFAULT_THRESHOLDS }, source: 'default' };
  return { thresholds: thresholdsFrom(cfg.diskThresholds, `${configFile}: diskThresholds`), source: 'config' };
}

const RANK = { normal: 0, thin: 1, 'pinned-only': 2, 'read-only': 3 } as const;
const MODES: DiskMode[] = ['normal', 'thin', 'pinned-only', 'read-only'];

/** Pure mode transition. `enospc` = a disk-full write error is still outstanding; `quotaPct` from M6 (0 in M3). */
export function nextMode(prev: DiskMode, f: FreeSpace, enospc: boolean, quotaPct = 0, th: DiskThresholds = DEFAULT_THRESHOLDS): DiskMode {
  if (enospc || f.freeBytes < th.minFreeBytes || (prev === 'read-only' && f.freeBytes < 2 * th.minFreeBytes)) return 'read-only';
  const p = RANK[prev];
  const free = f.freeBytes;
  const vol = free < th.pinnedFreeBytes || (p >= 2 && free < th.pinnedFreeBytes * th.freeHysteresis) ? 2
    : free < th.thinFreeBytes || (p >= 1 && free < th.thinFreeBytes * th.freeHysteresis) ? 1 : 0;
  const h = th.quotaHysteresisPct;
  const quota = quotaPct >= th.quotaPinnedPct || (p >= 2 && quotaPct >= th.quotaPinnedPct - h) ? 2
    : quotaPct >= th.quotaThinPct || (p >= 1 && quotaPct >= th.quotaThinPct - h) ? 1 : 0;
  return MODES[Math.max(vol, quota)];
}

export interface DiskMonitorOptions {
  source: FreeSpaceSource; log: Logger; thresholds?: DiskThresholds; intervalMs?: number; now?: () => number;
  quotaUsage?: () => number;    // percent of the snapshot quota in use (M6); default 0
}
export type DiskMonitor = DaemonComponent & {
  mode(): DiskMode; canWrite(): boolean; sample(): DiskMode; reportWriteError(e: unknown): void;
};

export function createDiskMonitor(o: DiskMonitorOptions): DiskMonitor {
  const th = o.thresholds ?? DEFAULT_THRESHOLDS;
  const now = o.now ?? Date.now;
  let mode: DiskMode = 'normal';
  let enospc = false;
  let last: FreeSpace | null = null;
  let quotaPct = 0;
  let since = now();
  let timer: NodeJS.Timeout | null = null;
  const set = (m: DiskMode, why: string) => {
    if (m === mode) return;
    o.log.log(m === 'normal' ? 'info' : 'warn', 'disk mode', { from: mode, to: m, why, freeBytes: last?.freeBytes ?? null, quotaPct });
    mode = m;
    since = now();
  };
  const sample = (): DiskMode => {
    try {
      last = o.source();
      quotaPct = o.quotaUsage?.() ?? 0;
    } catch (e) {
      o.log.log('error', 'disk sample failed', { error: (e as Error).message });
      return mode;
    }
    if (enospc && last.freeBytes >= 2 * th.minFreeBytes) enospc = false;
    set(nextMode(mode, last, enospc, quotaPct, th), 'sample');
    return mode;
  };
  return {
    name: 'disk',
    mode: () => mode,
    canWrite: () => mode !== 'read-only',
    sample,
    reportWriteError(e) {
      if (!isDiskFullError(e)) return;
      enospc = true;
      set('read-only', 'write-failed-disk-full');
    },
    start() { sample(); timer = setInterval(sample, o.intervalMs ?? 10_000); },
    stop() { if (timer) clearInterval(timer); timer = null; },
    status() {
      return { mode, since, enospc, quotaPct, freeBytes: last?.freeBytes ?? null, totalBytes: last?.totalBytes ?? null, thresholds: th };
    },
  };
}

/** Opt-in components from config/daemon.json `components` (["takeover"] or ["takeover","worktree"]). Missing file or key
 *  → none. Unknown names, duplicates, or worktree without takeover (it needs takeover's lease heartbeats) → error. */
export type OptInComponent = 'takeover' | 'worktree';
export function resolveComponents(configFile: string): OptInComponent[] {
  let text: string;
  try { text = readFileSync(configFile, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  let cfg: Record<string, unknown>;
  try { cfg = JSON.parse(text) as Record<string, unknown>; } catch { throw new Error(`${configFile}: not valid JSON`); }
  const c = cfg?.components;
  if (c === undefined) return [];
  if (!Array.isArray(c) || !c.every((x) => x === 'takeover' || x === 'worktree') || new Set(c).size !== c.length) {
    throw new Error(`${configFile}: components must be a list of "takeover" and "worktree"`);
  }
  if (c.includes('worktree') && !c.includes('takeover')) throw new Error(`${configFile}: components: "worktree" needs "takeover"`);
  return c as OptInComponent[];
}
