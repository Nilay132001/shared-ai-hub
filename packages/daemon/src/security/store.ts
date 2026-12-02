// packages/daemon/src/security/store.ts — M5 DB side (m5-policy.md §9): storing records under the storage decision,
// retroactive taint, the content purge used by `history disable` and by gate enforcement, and the fan-out of both to the
// other holders of derived content (M8 ledger items, M9 packets: `ContentSink`). Builds on M3's schema v1 and db.ts (`tx`).
// "Durable" means no content byte is left in the database file or its WAL: secure_delete, an FTS rebuild, and a WAL
// checkpoint(TRUNCATE) whose result is READ — a busy checkpoint (another connection mid-read) is retried and then reported,
// never claimed as done (review I6).
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { App } from '../../../core/src/types.ts';
import { APPS } from '../../../core/src/types.ts';
import type { TaintState } from '../../../core/src/security/taint.ts';
import type { GateState } from '../../../core/src/security/gate-types.ts';
import { historyGateOpen } from '../../../core/src/security/gate-types.ts';
import type { StoreKind } from '../../../core/src/security/policy.ts';
import type { Result } from '../../../core/src/security/common.ts';
import { err, ok } from '../../../core/src/security/common.ts';
import { tx } from '../db.ts';

export interface RecordRow { recordId: string; offset: number; at: number; atSource: 'recorded' | 'fallback'; kind: string;
                             text: string | null; tainted: 0 | 1 }
export type PurgeScope = 'all' | { app: App; sessionId: string } | { app: App; storeKind: StoreKind };

/**
 * A holder of content derived from session text (M8 ledger `item_text`, M9 packets, briefing caches), composed by the
 * daemon and passed in. Both hooks run INSIDE M5's write transaction, so their deletions land before the secure_delete /
 * FTS rebuild / VACUUM / checkpoint tail and no derived text byte survives in the DB or WAL (m8-ledger v4 §2a).
 * M8 binding: `{ name: 'm8-ledger', retroTaint: (db, a, s, st, now) => ledgerRetroTaint(db, a, s, st.fromAt, now),
 *                purge: (db, scope, now) => ledgerPurgeText(db, scope, now) }`.
 */
export interface ContentSink {
  readonly name: string;
  /** After `records.tainted` is set for the session. Returns rows/files changed. */
  retroTaint(db: DatabaseSync, app: App, sessionId: string, state: TaintState, now: number): number;
  /** `'all'` or one session (a store-kind scope is expanded to its sessions). Returns rows/files changed. */
  purge(db: DatabaseSync, scope: 'all' | { app: App; sessionId: string }, now: number): number;
}

/** INSERT OR IGNORE into M3 `records` (dedupe by (app, session_id, record_id)); returns rows inserted. */
export function storeRecords(db: DatabaseSync, app: App, sessionId: string, rows: readonly RecordRow[], now: number): number {
  const ins = db.prepare(`INSERT OR IGNORE INTO records (app, session_id, record_id, source_offset, at, at_source, kind, text, tainted, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  return tx(db, () => {
    let n = 0;
    for (const r of rows) n += Number(ins.run(app, sessionId, r.recordId, r.offset, r.at, r.atSource, r.kind, r.text, r.tainted, now).changes);
    return n;
  });
}

/** Records which kind of store a session came from, so access decisions on stored rows can apply the gate (review I7). */
export function markStoreKind(db: DatabaseSync, app: App, sessionId: string, kind: StoreKind): void {
  db.prepare('UPDATE sessions SET store_kind = ? WHERE app = ? AND session_id = ?').run(kind, app, sessionId);
}
export function storeKindOf(db: DatabaseSync, app: App, sessionId: string): StoreKind {
  const r = db.prepare('SELECT store_kind FROM sessions WHERE app = ? AND session_id = ?').get(app, sessionId) as { store_kind: StoreKind } | undefined;
  return r?.store_kind ?? 'real';        // unknown → real (fail closed)
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function mainFile(db: DatabaseSync): string | null {
  const r = (db.prepare('PRAGMA database_list').all() as { name: string; file: string }[]).find((x) => x.name === 'main');
  return r && r.file !== '' ? r.file : null;
}

/** WAL checkpoint(TRUNCATE), read and retried; ok only when nothing is left in the WAL. */
export function checkpointDurable(db: DatabaseSync, timeoutMs = 2000): boolean {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number; checkpointed: number };
    const file = mainFile(db);
    let walBytes = 0;
    try { walBytes = file === null ? 0 : statSync(`${file}-wal`).size; } catch { walBytes = 0; }
    if (row.busy === 0 && walBytes === 0) return true;
    if (Date.now() >= deadline) return false;
    sleep(25);
  }
}

/** Persist the session's taint state; taint (text NULL) every stored row at or after the taint point, rows without a
 *  recorded time included (review I11); fan out to the sinks. `durable` false → the reconciler retries the checkpoint. */
export function applyTaint(db: DatabaseSync, app: App, sessionId: string, st: TaintState, now: number,
  sinks: readonly ContentSink[] = []): { changed: number; durable: boolean } {
  if (!st.tainted) return { changed: 0, durable: true };
  db.exec('PRAGMA secure_delete = ON');
  const changed = tx(db, () => {
    db.prepare(`INSERT INTO session_taint (app, session_id, from_offset, from_at, state, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (app, session_id) DO UPDATE SET from_offset = excluded.from_offset, from_at = excluded.from_at,
      state = excluded.state, updated_at = excluded.updated_at`)
      .run(app, sessionId, st.fromOffset, st.fromAt, JSON.stringify(st), now);
    const r = db.prepare(`UPDATE records SET text = NULL, tainted = 1 WHERE app = ? AND session_id = ? AND tainted = 0 AND
      ((? IS NOT NULL AND source_offset >= ?) OR (? IS NOT NULL AND (at_source = 'fallback' OR at >= ?)))`)
      .run(app, sessionId, st.fromOffset, st.fromOffset, st.fromAt, st.fromAt);
    const n = Number(r.changes);
    // FTS5 keeps deleted terms in old index segments until they are merged: rebuild so no tainted term survives.
    if (n > 0) db.exec("INSERT INTO records_fts (records_fts) VALUES ('rebuild')");
    let m = 0;
    for (const s of sinks) m += s.retroTaint(db, app, sessionId, st, now);   // after records.tainted is set (M8-C1)
    return [n, m] as const;
  });
  return { changed: changed[0], durable: changed[0] + changed[1] === 0 ? true : checkpointDurable(db) };
}

export function loadTaint(db: DatabaseSync, app: App, sessionId: string): TaintState | null {
  const row = db.prepare('SELECT state FROM session_taint WHERE app = ? AND session_id = ?').get(app, sessionId) as { state: string } | undefined;
  return row === undefined ? null : JSON.parse(row.state) as TaintState;
}

export interface PurgeReport { rows: number; sessions: number; durable: boolean; sinks: Record<string, number> }

function scopeSql(scope: PurgeScope): { where: string; args: (string | number)[] } {
  if (scope === 'all') return { where: '', args: [] };
  if ('sessionId' in scope) return { where: ' AND app = ? AND session_id = ?', args: [scope.app, scope.sessionId] };
  // 'real' is everything not known to be synthetic or lab (a row without a sessions row counts as real: fail closed)
  if (scope.storeKind === 'real') {
    return { where: " AND app = ? AND session_id NOT IN (SELECT session_id FROM sessions WHERE app = ? AND store_kind IN ('synthetic','lab'))",
             args: [scope.app, scope.app] };
  }
  return { where: ' AND app = ? AND session_id IN (SELECT session_id FROM sessions WHERE app = ? AND store_kind = ?)',
           args: [scope.app, scope.app, scope.storeKind] };
}

/** Remove stored content in `scope` from the DB (file + WAL + FTS) and every sink. `busy` when another connection kept
 *  the WAL from being truncated within the timeout: the caller must not report the purge as done. */
/** The sessions a scope covers, for sinks: `'all'` stays `'all'`; a store-kind scope becomes every session of that app
 *  with records or a sessions row in scope (a session without a sessions row counts as real). */
function sinkScopes(db: DatabaseSync, scope: PurgeScope): ('all' | { app: App; sessionId: string })[] {
  if (scope === 'all') return ['all'];
  if ('sessionId' in scope) return [scope];
  const { where, args } = scopeSql(scope);
  const ids = new Set((db.prepare(`SELECT DISTINCT session_id FROM records WHERE 1 = 1${where}`).all(...args) as { session_id: string }[])
    .map((r) => r.session_id));
  const known = db.prepare(scope.storeKind === 'real'
    ? "SELECT session_id FROM sessions WHERE app = ? AND store_kind NOT IN ('synthetic','lab')"
    : 'SELECT session_id FROM sessions WHERE app = ? AND store_kind = ?').all(...(scope.storeKind === 'real' ? [scope.app] : [scope.app, scope.storeKind])) as { session_id: string }[];
  for (const r of known) ids.add(r.session_id);
  return [...ids].sort().map((sessionId) => ({ app: scope.app, sessionId }));
}

export function purgeContent(db: DatabaseSync, scope: PurgeScope, sinks: readonly ContentSink[] = [], timeoutMs = 2000,
  now: number = Date.now()): Result<PurgeReport, 'busy' | 'io-error'> {
  db.exec('PRAGMA secure_delete = ON');
  const { where, args } = scopeSql(scope);
  let rep: { rows: number; sessions: number; sinks: Record<string, number> };
  try {
    rep = tx(db, () => {
      const sessions = (db.prepare(`SELECT COUNT(DISTINCT app || char(0) || session_id) AS n FROM records WHERE text IS NOT NULL${where}`)
        .get(...args) as { n: number }).n;
      const rows = Number(db.prepare(`UPDATE records SET text = NULL WHERE text IS NOT NULL${where}`).run(...args).changes);
      // derived text goes in the same transaction, before the tail (M8-C1)
      const sinkCounts: Record<string, number> = {};
      const scopes = sinks.length > 0 ? sinkScopes(db, scope) : [];
      for (const s of sinks) sinkCounts[s.name] = scopes.reduce((n, sc) => n + s.purge(db, sc, now), 0);
      if (rows > 0) db.exec("INSERT INTO records_fts (records_fts) VALUES ('rebuild')");
      return { rows, sessions, sinks: sinkCounts };
    });
  } catch (e) {
    return err('io-error', (e as Error).message.slice(0, 80));
  }
  const sinkCounts = rep.sinks;
  const changedAny = rep.rows > 0 || Object.values(sinkCounts).some((n) => n > 0);
  if (changedAny) { try { db.exec('VACUUM'); } catch { /* busy: the checkpoint below decides durability */ } }
  // always checked: an EARLIER busy purge may have left content in the WAL even when this call changed nothing
  const durable = checkpointDurable(db, timeoutMs);
  if (!durable) return err('busy', `${rep.rows} row(s) cleared but the WAL is still held by another connection`);
  return ok({ rows: rep.rows, sessions: rep.sessions, durable, sinks: sinkCounts });
}

/** Every tick: real-store content of an app whose gate is not open (closed, invalid, or not listed) is purged — from
 *  `records` AND from every sink, even when `records` is already clean (review R-I4: the CLI disable path may have
 *  cleared `records` first). */
export function enforceGate(db: DatabaseSync, gate: GateState, sinks: readonly ContentSink[] = []):
  Result<{ purgedApps: App[] }, 'busy' | 'io-error'> {
  const purgedApps: App[] = [];
  for (const app of APPS) {
    if (historyGateOpen(gate, app)) continue;
    const { where, args } = scopeSql({ app, storeKind: 'real' });
    const has = db.prepare(`SELECT 1 FROM records WHERE text IS NOT NULL${where} LIMIT 1`).get(...args);
    if (has === undefined && sinks.length === 0) continue;
    const r = purgeContent(db, { app, storeKind: 'real' }, sinks, has === undefined ? 200 : 2000);   // short wait on an idle tick
    if (!r.ok) return err(r.error, r.detail);
    if (r.value.rows > 0 || Object.values(r.value.sinks).some((n) => n > 0)) purgedApps.push(app);
  }
  return ok({ purgedApps });
}
