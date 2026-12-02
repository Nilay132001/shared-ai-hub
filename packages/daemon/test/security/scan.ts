// packages/daemon/test/security/scan.ts — canary scanners for the M5 acceptance ("0 canaries in DB, FTS, responses,
// briefings, audit payloads"). They report placement numbers, never canary values.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { findCanaries } from '../../../fixtures/src/secrets.ts';

/** Canaries in the raw bytes of the DB file and its -wal / -shm side files. */
export function scanDbFiles(dbFile: string, seed: number): number[] {
  const hits = new Set<number>();
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    if (!existsSync(f)) continue;
    findCanaries(readFileSync(f).toString('latin1'), seed).forEach((n) => hits.add(n));
  }
  return [...hits].sort((a, b) => a - b);
}

/** FTS index terms: the run seed is a token of every canary (`LAB_CANARY_<seed>_<n>`), so any indexed canary shows it. */
export function ftsHasSeedToken(db: DatabaseSync, seed: number): boolean {
  db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS temp.m5_vocab USING fts5vocab(main, records_fts, row)');
  return db.prepare('SELECT 1 FROM temp.m5_vocab WHERE term = ?').get(String(seed)) !== undefined;
}

/** Every file under a directory tree (audit logs, config, packets …). */
export function scanTree(root: string, seed: number): { file: string; placements: number[] }[] {
  const out: { file: string; placements: number[] }[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else {
        const placements = findCanaries(readFileSync(p).toString('latin1'), seed);
        if (placements.length > 0) out.push({ file: p.slice(root.length + 1), placements });
      }
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}
