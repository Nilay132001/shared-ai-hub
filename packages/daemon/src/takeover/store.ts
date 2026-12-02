// packages/daemon/src/takeover/store.ts — M9's SQL over the M3 schema v1 (`sessions`, `events`, `leases`;
// m3-interfaces.md §3) plus M9's own migration (`handoffs`). The `events.payload` column is M3's allow-listed
// projection of the spool record, so `shape`, `decision` and `flags` come from it (never command text or values).
import type { DatabaseSync } from 'node:sqlite';
import { APPS, type App } from '../../../core/src/types.ts';
import type { Lifecycle, LeaseResult } from '../../../core/src/contracts/takeover.ts';
import type { SpoolEventView } from './interruption.ts';
import type { HandoffRow } from './ports.ts';

/** M9 migration (append-only, M3 rule): version 6 in `schema.ts` MIGRATIONS (golden `test/fixtures/schema-v6.sql`). */
export const M9_MIGRATION_SQL = `
CREATE TABLE handoffs (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  worktree TEXT NOT NULL,
  task_id TEXT,
  to_app TEXT NOT NULL CHECK (to_app IN ('claude','codex','cursor')),
  to_session TEXT,
  from_app TEXT CHECK (from_app IS NULL OR from_app IN ('claude','codex','cursor')),
  from_session TEXT,
  status TEXT NOT NULL CHECK (status IN ('complete','degraded','refused')),
  handoff TEXT NOT NULL CHECK (handoff IN ('complete','incomplete')),
  failed_checks TEXT NOT NULL,
  audit_id TEXT,
  CHECK ((status = 'complete') = (handoff = 'complete'))
) STRICT;
CREATE INDEX handoffs_worktree ON handoffs (worktree, at);
CREATE TABLE packet_builds (
  worktree TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,          -- newest M3 events.seq of this worktree the build included (ingest order, review I2)
  built_at INTEGER NOT NULL
) STRICT;
`;

/** Newest `events.seq` of a worktree (0 when none). Read BEFORE a build: everything up to it is in the packet. */
export function maxSeqOf(db: DatabaseSync, worktreeId: string): number {
  return Number((db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM events WHERE worktree = ?').get(worktreeId) as { s: number }).s);
}
export function recordPacketBuild(db: DatabaseSync, worktreeId: string, seq: number, at: number): void {
  db.prepare(`INSERT INTO packet_builds (worktree, seq, built_at) VALUES (?, ?, ?)
    ON CONFLICT (worktree) DO UPDATE SET seq = excluded.seq, built_at = excluded.built_at`).run(worktreeId, seq, at);
}
export function builtSeqOf(db: DatabaseSync, worktreeId: string): number {
  const r = db.prepare('SELECT seq FROM packet_builds WHERE worktree = ?').get(worktreeId) as { seq: number } | undefined;
  return r ? Number(r.seq) : 0;
}
/** Ingest time of the oldest event NOT in the packet (seq > built seq), or null. */
export function pendingSince(db: DatabaseSync, worktreeId: string): number | null {
  const r = db.prepare('SELECT MIN(ingested_at) AS t FROM events WHERE worktree = ? AND seq > ?').get(worktreeId, builtSeqOf(db, worktreeId)) as { t: number | null };
  return r.t;
}
/** Worktrees with events newer than their last packet build (startup backlog, review I8). */
export function worktreesBehind(db: DatabaseSync): string[] {
  const rows = db.prepare(`SELECT e.worktree AS w FROM events e LEFT JOIN packet_builds b ON b.worktree = e.worktree
    WHERE e.worktree IS NOT NULL GROUP BY e.worktree HAVING MAX(e.seq) > COALESCE(MAX(b.seq), 0) ORDER BY e.worktree`).all() as { w: string }[];
  return rows.map((r) => r.w);
}
/** Non-ended sessions of `app` with a hook event in this worktree at or after `since` (trust check, review C2). */
export function recentSessionsOf(db: DatabaseSync, worktreeId: string, app: App, since: number): string[] {
  const rows = db.prepare(`SELECT DISTINCT e.session_id AS s FROM events e LEFT JOIN sessions x ON x.app = e.app AND x.session_id = e.session_id
    WHERE e.worktree = ? AND e.app = ? AND e.at >= ? AND COALESCE(x.state, 'active') <> 'ended' ORDER BY e.session_id`).all(worktreeId, app, since) as { s: string }[];
  return rows.map((r) => r.s);
}

interface EventRow { id: string; at: number; app: string; session_id: string; event: string; tool: string | null; payload: string }
function toView(r: EventRow): SpoolEventView | null {
  if (!(APPS as readonly string[]).includes(r.app)) return null;
  let p: Record<string, unknown> = {};
  try { p = JSON.parse(r.payload) as Record<string, unknown>; } catch { /* keep the row, with no shape/flags */ }
  const strs = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);
  const d = p.decision;
  return { id: r.id, at: r.at, app: r.app as App, sessionId: r.session_id, event: r.event, tool: r.tool,
    decision: d === 'deny' || d === 'context' ? d : 'allow', shape: strs(p.shape), flags: strs(p.flags) };
}

export function spoolEventsOf(db: DatabaseSync, app: App, sessionId: string): SpoolEventView[] {
  const rows = db.prepare('SELECT id, at, app, session_id, event, tool, payload FROM events WHERE app = ? AND session_id = ? ORDER BY at, seq')
    .all(app, sessionId) as unknown as EventRow[];
  return rows.map(toView).filter((e): e is SpoolEventView => e !== null);
}

/** Sessions with spool events in a worktree since `since` (the takeover's recovery scope). */
export function sessionsOfWorktree(db: DatabaseSync, worktreeId: string, since: number): { app: App; sessionId: string }[] {
  const rows = db.prepare('SELECT DISTINCT app, session_id FROM events WHERE worktree = ? AND at >= ? ORDER BY app, session_id')
    .all(worktreeId, since) as { app: string; session_id: string }[];
  return rows.filter((r) => (APPS as readonly string[]).includes(r.app)).map((r) => ({ app: r.app as App, sessionId: r.session_id }));
}

export function hookEvidence(db: DatabaseSync, app: App, sessionId: string | null, worktreeId: string):
  { sessionEvents: number; lastSessionEventAt: number | null; lastAppEventInWorktreeAt: number | null; sessionEventsInWorktree: number } {
  const s = sessionId === null ? { n: 0, last: null }
    : db.prepare('SELECT COUNT(*) AS n, MAX(at) AS last FROM events WHERE app = ? AND session_id = ?').get(app, sessionId) as { n: number; last: number | null };
  const sw = sessionId === null ? { n: 0 }
    : db.prepare('SELECT COUNT(*) AS n FROM events WHERE app = ? AND session_id = ? AND worktree = ?').get(app, sessionId, worktreeId) as { n: number };
  const w = db.prepare('SELECT MAX(at) AS last FROM events WHERE app = ? AND worktree = ?').get(app, worktreeId) as { last: number | null };
  return { sessionEvents: Number(s.n), lastSessionEventAt: s.last, lastAppEventInWorktreeAt: w.last, sessionEventsInWorktree: Number(sw.n) };
}

export function latestEventAt(db: DatabaseSync, worktreeId: string): number | null {
  return (db.prepare('SELECT MAX(at) AS last FROM events WHERE worktree = ?').get(worktreeId) as { last: number | null }).last;
}

/** Writes the lifecycle M9.2 decided; `ended` also stamps ended_at. Returns true if the row changed. */
export function setSessionState(db: DatabaseSync, app: App, sessionId: string, lc: Lifecycle, now: number): boolean {
  const r = db.prepare(`UPDATE sessions SET state = ?, ended_at = CASE WHEN ? = 'ended' THEN COALESCE(ended_at, ?) ELSE ended_at END,
    updated_at = ? WHERE app = ? AND session_id = ? AND state <> ?`).run(lc, lc, now, now, app, sessionId, lc);
  return Number(r.changes) > 0;
}

/** Mirror of the lease FILE (authoritative) into the M3 `leases` table, written after the rename. */
export function mirrorLease(db: DatabaseSync, worktreeId: string, r: LeaseResult): void {
  if (!r.granted) return;
  const h = r.holder;
  db.prepare(`INSERT INTO leases (worktree, app, session_id, acquired_at, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (worktree) DO UPDATE SET app = excluded.app, session_id = excluded.session_id, acquired_at = excluded.acquired_at,
    heartbeat_at = excluded.heartbeat_at, expires_at = excluded.expires_at`).run(worktreeId, h.app, h.sessionId, h.acquiredAt, h.heartbeatAt, h.expiresAt);
}

export function insertHandoff(db: DatabaseSync, row: HandoffRow): void {
  db.prepare(`INSERT INTO handoffs (id, at, worktree, task_id, to_app, to_session, from_app, from_session, status, handoff, failed_checks, audit_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.at, row.worktreeId, row.taskId, row.to.app, row.to.sessionId,
    row.from?.app ?? null, row.from?.sessionId ?? null, row.status, row.handoff, JSON.stringify(row.failedChecks), row.auditId);
}
