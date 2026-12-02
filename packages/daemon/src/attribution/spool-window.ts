// packages/daemon/src/attribution/spool-window.ts — the recent tool events attribution needs, read from M3's
// append-only `events` table by its `seq` cursor (m3-interfaces v5 §3: consumers read `WHERE seq > ? ORDER BY seq`),
// kept in memory for `keepMs`. No index is added to `events` (M3's ingest stays as fast as M3 measured it).
import type { DatabaseSync } from 'node:sqlite';
import { isApp } from '../../../core/src/types.ts';
import type { EventId } from '../../../core/src/types.ts';
import type { SpoolEventView } from './tool-calls.ts';

const TOOL_EVENTS = new Set(['PreToolUse', 'preToolUse', 'PostToolUse', 'postToolUse', 'PostToolUseFailure', 'postToolUseFailure']);

/** The fields of an M3 `events.payload` (the spool record, m2-formats §1) attribution reads; anything else → null. */
export function toSpoolEventView(payload: string): SpoolEventView | null {
  let r: Record<string, unknown>;
  try { r = JSON.parse(payload) as Record<string, unknown>; } catch { return null; }
  const session = r.session as { sessionId?: unknown } | null;
  if (typeof r.id !== 'string' || !Number.isSafeInteger(r.at) || !isApp(r.app) || !session || typeof session.sessionId !== 'string'
    || typeof r.event !== 'string' || !TOOL_EVENTS.has(r.event)) return null;
  const strs = (x: unknown) => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []);
  return { id: r.id as EventId, at: r.at as number, app: r.app, session: { sessionId: session.sessionId }, event: r.event,
    worktree: typeof r.worktree === 'string' ? r.worktree : null, cwd: typeof r.cwd === 'string' ? r.cwd : '',
    tool: typeof r.tool === 'string' ? r.tool : null,
    decision: r.decision === 'deny' || r.decision === 'context' ? r.decision : 'allow', paths: strs(r.paths), flags: strs(r.flags) };
}

export class SpoolWindow {
  private readonly db: DatabaseSync;
  private readonly keepMs: number;
  private readonly now: () => number;
  private cursor = 0;
  private loaded = false;
  private buf: SpoolEventView[] = [];

  constructor(db: DatabaseSync, o: { keepMs?: number; now?: () => number } = {}) {
    this.db = db; this.keepMs = o.keepMs ?? 15 * 60_000; this.now = o.now ?? Date.now;
  }

  /** First call: walk back from the newest row (PK order) until rows are older than the window. Then: rows after the
   *  cursor. Rows are tool events only; older ones are dropped. */
  advance(): void {
    const horizon = this.now() - this.keepMs;
    if (!this.loaded) {
      this.loaded = true;
      const max = (this.db.prepare('SELECT max(seq) AS m FROM events').get() as { m: number | null }).m ?? 0;
      this.cursor = max;
      const back = this.db.prepare('SELECT seq, at, event, payload FROM events WHERE seq <= ? ORDER BY seq DESC LIMIT 2000');
      for (let hi = max; hi > 0;) {
        const rows = back.all(hi) as { seq: number; at: number; event: string; payload: string }[];
        if (rows.length === 0) break;
        for (const r of rows) if (TOOL_EVENTS.has(r.event) && r.at >= horizon) { const v = toSpoolEventView(r.payload); if (v) this.buf.push(v); }
        if (rows[rows.length - 1].at < horizon - 60_000) break;   // ingest order ≈ time order; 1 min of slack for skew
        hi = rows[rows.length - 1].seq - 1;
      }
    }
    const fwd = this.db.prepare('SELECT seq, event, payload FROM events WHERE seq > ? ORDER BY seq LIMIT 5000');
    for (;;) {
      const rows = fwd.all(this.cursor) as { seq: number; event: string; payload: string }[];
      for (const r of rows) { this.cursor = r.seq; if (TOOL_EVENTS.has(r.event)) { const v = toSpoolEventView(r.payload); if (v) this.buf.push(v); } }
      if (rows.length < 5000) break;
    }
    this.buf = this.buf.filter((e) => e.at >= horizon);
  }

  /** Tool events of one worktree with `at` in [from, to] (call `advance()` first). */
  events(worktree: string, from: number, to: number): SpoolEventView[] {
    return this.buf.filter((e) => e.worktree === worktree && e.at >= from && e.at <= to);
  }
}
