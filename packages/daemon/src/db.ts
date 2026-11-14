// packages/daemon/src/db.ts — open the hub database: WAL, foreign keys, busy timeout, migrations in one transaction each.
// synchronous=FULL: a committed ingest batch (events + its offset) survives power loss, not only a process crash.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './schema.ts';
import type { Migration } from './schema.ts';

export class SchemaTooNewError extends Error {}

export function userVersion(db: DatabaseSync): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

export function migrate(db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS): { from: number; to: number } {
  const from = userVersion(db);
  const latest = migrations.length === 0 ? 0 : migrations[migrations.length - 1].version;
  if (from > latest) throw new SchemaTooNewError(`database schema v${from} is newer than this aihubd (v${latest}); refusing to open`);
  for (const m of migrations) {
    if (m.version <= from) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec('COMMIT');
    } catch (e) {
      rollbackQuietly(db);
      throw e;
    }
  }
  return { from, to: userVersion(db) };
}

export function openDb(file: string, migrations: readonly Migration[] = MIGRATIONS): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { timeout: 5000, enableForeignKeyConstraints: true });
  // recursive_triggers: rows removed by an `INSERT OR REPLACE` conflict also fire DELETE triggers, so the append-only
  // triggers on `events` cannot be bypassed that way.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA recursive_triggers = ON;');
  migrate(db, migrations);
  return db;
}

/** Roll back if a transaction is still open. SQLite rolls back by itself on some errors (e.g. SQLITE_FULL); an
 *  unconditional ROLLBACK would then throw "no transaction is active" and hide the original error. */
function rollbackQuietly(db: DatabaseSync): void {
  if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch { /* the original error is what matters */ } }
}

/** One write transaction. Never `await` inside `fn` (the connection is shared; see plan R5). */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    rollbackQuietly(db);
    throw e;
  }
}

export function schemaSql(db: DatabaseSync): string {
  const rows = db.prepare(
    "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'records_fts_%' ORDER BY rowid",
  ).all() as { sql: string }[];
  return rows.map((r) => r.sql.trim() + ';').join('\n') + '\n';
}
