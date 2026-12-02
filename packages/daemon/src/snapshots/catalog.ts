// packages/daemon/src/snapshots/catalog.ts — the snapshot catalog in the hub database (M3 schema v1 `snapshots` plus the
// M6 migration). Writes are single statements or one `BEGIN IMMEDIATE` transaction; never awaited inside.
import type { DatabaseSync } from 'node:sqlite';
import type { CoverageCounts, Pin, PinReason, SnapshotRow, TriggerKind } from '../../../core/src/contracts/snapshot.ts';
import type { RetentionRow } from './retention.ts';

export const M6_MIGRATION_SQL = `
ALTER TABLE snapshots ADD COLUMN repo_id TEXT;
ALTER TABLE snapshots ADD COLUMN worktree_path TEXT;
ALTER TABLE snapshots ADD COLUMN session_app TEXT;
ALTER TABLE snapshots ADD COLUMN session_id TEXT;
ALTER TABLE snapshots ADD COLUMN spool_event_id TEXT;
ALTER TABLE snapshots ADD COLUMN head TEXT;
ALTER TABLE snapshots ADD COLUMN branch TEXT;
ALTER TABLE snapshots ADD COLUMN tree_sha TEXT;
ALTER TABLE snapshots ADD COLUMN report_ref TEXT;
ALTER TABLE snapshots ADD COLUMN counts TEXT NOT NULL DEFAULT '{}';
ALTER TABLE snapshots ADD COLUMN integrity TEXT NOT NULL DEFAULT 'unverified' CHECK (integrity IN ('ok','unverified','failed'));
ALTER TABLE snapshots ADD COLUMN trigger_detail TEXT;
CREATE INDEX snapshots_worktree_at ON snapshots (worktree, at);
CREATE TABLE snapshot_pins (
  id INTEGER PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES snapshots (id),
  reason TEXT NOT NULL CHECK (reason IN ('handoff','pre-risky-command','user','pre-restore','interrupted')),
  task_id TEXT,
  until INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (snapshot_id, reason, task_id)
) STRICT;
CREATE TABLE snapshot_restore_marks (
  worktree TEXT NOT NULL,
  path TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  until INTEGER NOT NULL,
  PRIMARY KEY (worktree, path)
) STRICT;
`;

/** The M6 migration as an M3 `Migration`; its version is the next free number when M6 merges (plan: 2). */
export const m6Migration = (version: number) => ({ version, sql: M6_MIGRATION_SQL });

interface DbRow {
  id: string; worktree: string; ref: string; commit_sha: string | null; at: number; trigger: string; pinned: number;
  status: string; repo_id: string; worktree_path: string; session_app: string | null; session_id: string | null;
  spool_event_id: string | null; head: string | null; branch: string | null; tree_sha: string; report_ref: string;
  counts: string; integrity: string; trigger_detail: string | null;
}
interface PinRow { snapshot_id: string; reason: string; task_id: string | null; until: number | null; created_at: number }

function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch { /* keep the original error */ } } throw e; }
}

export class Catalog {
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  insert(row: SnapshotRow, pinCreatedAt: number): void {
    tx(this.db, () => {
      this.db.prepare(`INSERT INTO snapshots (id, worktree, ref, commit_sha, at, trigger, pinned, status, repo_id,
        worktree_path, session_app, session_id, spool_event_id, head, branch, tree_sha, report_ref, counts, integrity, trigger_detail)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.worktree, row.ref, row.commit, row.capturedAt,
        row.trigger, row.pins.length > 0 ? 1 : 0, row.status, row.repoId, row.worktreePath, row.session?.app ?? null,
        row.session?.sessionId ?? null, row.spoolEventId, row.head, row.branch, row.tree, row.reportRef,
        JSON.stringify(row.counts), row.integrity, row.detail ?? null);
      for (const p of row.pins) this.insertPin(row.id, p.reason, p.task, p.until, pinCreatedAt);
    });
  }

  private insertPin(id: string, reason: PinReason, task: string | null, until: number | null, at: number): void {
    // UNIQUE treats NULL task ids as distinct, so check first to keep one row per (snapshot, reason, task).
    const exists = this.db.prepare('SELECT 1 FROM snapshot_pins WHERE snapshot_id = ? AND reason = ? AND task_id IS ?').get(id, reason, task);
    if (!exists) this.db.prepare('INSERT INTO snapshot_pins (snapshot_id, reason, task_id, until, created_at) VALUES (?,?,?,?,?)').run(id, reason, task, until, at);
    this.db.prepare('UPDATE snapshots SET pinned = 1 WHERE id = ?').run(id);
  }

  pin(id: string, reason: PinReason, task: string | null, at: number): boolean {
    if (!this.get(id)) return false;
    tx(this.db, () => this.insertPin(id, reason, task, null, at));
    return true;
  }

  unpin(id: string, reason: PinReason, task: string | null): boolean {
    if (!this.get(id)) return false;
    tx(this.db, () => {
      this.db.prepare('DELETE FROM snapshot_pins WHERE snapshot_id = ? AND reason = ? AND task_id IS ?').run(id, reason, task);
      const left = this.db.prepare('SELECT COUNT(*) AS n FROM snapshot_pins WHERE snapshot_id = ?').get(id) as { n: number };
      this.db.prepare('UPDATE snapshots SET pinned = ? WHERE id = ?').run(left.n > 0 ? 1 : 0, id);
    });
    return true;
  }

  releaseTaskPins(task: string, until: number): number {
    return Number(this.db.prepare('UPDATE snapshot_pins SET until = ? WHERE task_id = ? AND until IS NULL').run(until, task).changes);
  }

  setIntegrity(id: string, v: 'ok' | 'unverified' | 'failed'): void {
    this.db.prepare('UPDATE snapshots SET integrity = ? WHERE id = ?').run(v, id);
  }

  remove(ids: string[]): void {
    tx(this.db, () => {
      for (const id of ids) {
        this.db.prepare('DELETE FROM snapshot_pins WHERE snapshot_id = ?').run(id);
        this.db.prepare('DELETE FROM snapshots WHERE id = ?').run(id);
      }
    });
  }

  /** Delete the rows that STILL have no active pin, re-checked inside one write transaction, so a pin committed by
   *  another process after the retention plan was made is never deleted with its snapshot (review I1). */
  removeIfUnpinned(ids: string[], active: (p: { reason: PinReason; task: string | null; until: number | null; createdAt: number }) => boolean):
    { id: string; ref: string; reportRef: string }[] {
    return tx(this.db, () => {
      const out: { id: string; ref: string; reportRef: string }[] = [];
      for (const id of ids) {
        const pins = this.pinsOf(id).map((p) => ({ reason: p.reason as PinReason, task: p.task_id, until: p.until, createdAt: p.created_at }));
        if (pins.some(active)) continue;
        const r = this.db.prepare('SELECT ref, report_ref FROM snapshots WHERE id = ?').get(id) as { ref: string; report_ref: string } | undefined;
        if (!r) continue;
        this.db.prepare('DELETE FROM snapshot_pins WHERE snapshot_id = ?').run(id);
        this.db.prepare('DELETE FROM snapshots WHERE id = ?').run(id);
        out.push({ id, ref: r.ref, reportRef: r.report_ref });
      }
      return out;
    });
  }

  private pinsOf(id: string): PinRow[] {
    return this.db.prepare('SELECT snapshot_id, reason, task_id, until, created_at FROM snapshot_pins WHERE snapshot_id = ? ORDER BY id').all(id) as unknown as PinRow[];
  }

  private toRow(r: DbRow): SnapshotRow {
    const pins: Pin[] = this.pinsOf(r.id).map((p) => ({ reason: p.reason as PinReason, task: p.task_id, until: p.until }));
    return { v: 1, id: r.id, repoId: r.repo_id, worktree: r.worktree, worktreePath: r.worktree_path, ref: r.ref,
      commit: r.commit_sha ?? '', tree: r.tree_sha, reportRef: r.report_ref, capturedAt: r.at, trigger: r.trigger as TriggerKind,
      session: r.session_app && r.session_id ? { app: r.session_app, sessionId: r.session_id } : null,
      spoolEventId: r.spool_event_id, head: r.head, branch: r.branch, counts: JSON.parse(r.counts) as CoverageCounts,
      status: r.status as SnapshotRow['status'], integrity: r.integrity as SnapshotRow['integrity'], pins, detail: r.trigger_detail };
  }

  get(id: string): SnapshotRow | null {
    const r = this.db.prepare('SELECT * FROM snapshots WHERE id = ?').get(id) as unknown as DbRow | undefined;
    return r ? this.toRow(r) : null;
  }

  latest(worktree: string): SnapshotRow | null {
    const r = this.db.prepare("SELECT * FROM snapshots WHERE worktree = ? AND status != 'failed' ORDER BY at DESC, id DESC LIMIT 1").get(worktree) as unknown as DbRow | undefined;
    return r ? this.toRow(r) : null;
  }

  list(q: { worktree?: string; repoId?: string; since?: number; limit?: number } = {}): SnapshotRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.worktree) { where.push('worktree = ?'); args.push(q.worktree); }
    if (q.repoId) { where.push('repo_id = ?'); args.push(q.repoId); }
    if (q.since !== undefined) { where.push('at >= ?'); args.push(q.since); }
    const sql = `SELECT * FROM snapshots ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at DESC, id DESC LIMIT ?`;
    args.push(q.limit ?? 1000);
    return (this.db.prepare(sql).all(...args) as unknown as DbRow[]).map((r) => this.toRow(r));
  }

  retentionRows(repoId: string): RetentionRow[] {
    const rows = this.db.prepare('SELECT id, worktree, at FROM snapshots WHERE repo_id = ?').all(repoId) as { id: string; worktree: string; at: number }[];
    return rows.map((r) => ({ id: r.id, worktree: r.worktree, capturedAt: r.at,
      pins: this.pinsOf(r.id).map((p) => ({ reason: p.reason as PinReason, task: p.task_id, until: p.until, createdAt: p.created_at })) }));
  }

  /** Restore marks (M7 attribution of restore writes). Written by the restoring process, read by aihubd. */
  markRestore(worktree: string, paths: string[], snapshotId: string, until: number): void {
    tx(this.db, () => {
      for (const p of paths) {
        this.db.prepare(`INSERT INTO snapshot_restore_marks (worktree, path, snapshot_id, until) VALUES (?,?,?,?)
          ON CONFLICT (worktree, path) DO UPDATE SET snapshot_id = excluded.snapshot_id, until = excluded.until`).run(worktree, p, snapshotId, until);
      }
    });
  }

  restoreMark(worktree: string, path: string, now: number): string | null {
    const r = this.db.prepare('SELECT snapshot_id FROM snapshot_restore_marks WHERE worktree = ? AND path = ? AND until > ?').get(worktree, path, now) as { snapshot_id: string } | undefined;
    return r?.snapshot_id ?? null;
  }

  /** Expired marks are removed at thinning. */
  dropExpiredMarks(now: number): number {
    return Number(this.db.prepare('DELETE FROM snapshot_restore_marks WHERE until <= ?').run(now).changes);
  }

  pinsSince(repoId: string, reason: PinReason, since: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM snapshot_pins p JOIN snapshots s ON s.id = p.snapshot_id
      WHERE s.repo_id = ? AND p.reason = ? AND p.created_at >= ?`).get(repoId, reason, since) as { n: number }).n;
  }

  repoIds(): string[] {
    return (this.db.prepare('SELECT DISTINCT repo_id FROM snapshots WHERE repo_id IS NOT NULL').all() as { repo_id: string }[]).map((r) => r.repo_id);
  }
}
