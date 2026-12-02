// packages/daemon/src/attribution/store.ts — persistence of attributions and helper resume state (contract
// m7-attribution.md §4). Rows are immutable; `body` holds the full AttributionV1, the other columns index it.
// Review M4: the schema trigger forbids UPDATE only. DELETE is deliberately left to a future retention job (none exists
// in M7; nothing in M7 deletes rows). The v4 schema is frozen (M8's migration 5 builds on its golden), so any DELETE
// guard must come as a later migration together with that retention policy.
import type { DatabaseSync } from 'node:sqlite';
import { parseAttribution } from '../../../core/src/contracts/attribution.ts';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { tx } from '../db.ts';

export interface FsWatchState {
  worktree: string; root: string; lastEventId: string | null; lastSeq: number; rescanNeeded: boolean;
  deviceUuid: string | null; cleanStop: boolean; updatedAt: number;
}

export class AttributionStore {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  /** One write transaction (never await inside `fn`). */
  transaction<T>(fn: () => T): T { return tx(this.db, fn); }

  insert(a: AttributionV1): void {
    const p = parseAttribution(a);
    if (!p.ok) throw new Error(`invalid attribution: ${p.error}`);
    const s = a.source;
    const alert = a.revertOf && a.conflict ? 'revert+conflict' : a.revertOf ? 'revert' : a.conflict ? 'conflict' : 'none';
    this.db.prepare(`INSERT INTO attributions (id, worktree, path, at, change, content_sha256, source_kind, source_app,
      source_session, confidence, alert, body) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      a.id, a.worktree, a.path, a.at, a.change, a.contentSha256, s.kind,
      'app' in s ? s.app : null, 'sessionId' in s ? s.sessionId : null, a.confidence, alert, JSON.stringify(a));
  }

  private rows(sql: string, ...args: (string | number)[]): AttributionV1[] {
    return (this.db.prepare(sql).all(...args) as { body: string }[]).map((r) => JSON.parse(r.body) as AttributionV1);
  }

  /** Attributions of one path at or after `since`, oldest first (revert + conflict inputs; M10 `explain_change`). */
  history(worktree: string, path: string, since: number): AttributionV1[] {
    return this.rows('SELECT body FROM attributions WHERE worktree = ? AND path = ? AND at >= ? ORDER BY at, id', worktree, path, since);
  }

  /** `history` for many paths in one query (one per batch, not one per change). */
  historyMany(worktree: string, paths: readonly string[], since: number): Map<string, AttributionV1[]> {
    const out = new Map<string, AttributionV1[]>(paths.map((p) => [p, []]));
    for (let i = 0; i < paths.length; i += 500) {
      const chunk = paths.slice(i, i + 500);
      const rows = this.rows(`SELECT body FROM attributions WHERE worktree = ? AND at >= ? AND path IN (${chunk.map(() => '?').join(',')})
        ORDER BY at, id`, worktree, since, ...chunk);
      for (const r of rows) out.get(r.path)?.push(r);
    }
    return out;
  }

  /** Changes in a worktree after `at`, oldest first (M9 freshness `files-since-ledger`, M10 `timeline`). */
  since(worktree: string, at: number, limit = 1000): AttributionV1[] {
    return this.rows('SELECT body FROM attributions WHERE worktree = ? AND at > ? ORDER BY at, id LIMIT ?', worktree, at, limit);
  }

  /** Revert and conflict alerts after `at` (M13). */
  alerts(at: number, limit = 100): AttributionV1[] {
    return this.rows("SELECT body FROM attributions WHERE alert <> 'none' AND at > ? ORDER BY at, id LIMIT ?", at, limit);
  }

  getState(worktree: string): FsWatchState | null {
    const r = this.db.prepare('SELECT * FROM fswatch_state WHERE worktree = ?').get(worktree) as
      { worktree: string; root: string; last_event_id: string | null; last_seq: number; rescan_needed: number;
        device_uuid: string | null; clean_stop: number; updated_at: number } | undefined;
    return r ? { worktree: r.worktree, root: r.root, lastEventId: r.last_event_id, lastSeq: r.last_seq, rescanNeeded: r.rescan_needed === 1,
      deviceUuid: r.device_uuid, cleanStop: r.clean_stop === 1, updatedAt: r.updated_at } : null;
  }

  putState(s: FsWatchState): void {
    this.db.prepare(`INSERT INTO fswatch_state (worktree, root, last_event_id, last_seq, rescan_needed, device_uuid, clean_stop, updated_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (worktree) DO UPDATE SET root = excluded.root, last_event_id = excluded.last_event_id,
      last_seq = excluded.last_seq, rescan_needed = excluded.rescan_needed, device_uuid = excluded.device_uuid,
      clean_stop = excluded.clean_stop, updated_at = excluded.updated_at`).run(
      s.worktree, s.root, s.lastEventId, s.lastSeq, s.rescanNeeded ? 1 : 0, s.deviceUuid, s.cleanStop ? 1 : 0, s.updatedAt);
  }

  /** Merge fields into the stored state (creating it when absent). */
  patchState(worktree: string, root: string, patch: Partial<Omit<FsWatchState, 'worktree' | 'root'>>, now: number): FsWatchState {
    const prev = this.getState(worktree) ?? { worktree, root, lastEventId: null, lastSeq: 0, rescanNeeded: false, deviceUuid: null, cleanStop: false, updatedAt: now };
    const next = { ...prev, ...patch, root, updatedAt: now };
    this.putState(next);
    return next;
  }
}
