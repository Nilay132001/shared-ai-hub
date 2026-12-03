// packages/daemon/src/worktree/component.ts — the `worktree` daemon component (M11 11.2 wiring). Follows the M3 `events`
// table by `seq` (like M9's takeover component) and drives the LeaseService from the agents' own hook events:
// - SessionStart → acquire('session-start');
// - PreToolUse / PostToolUse of an edit tool (M6 `EDIT_TOOLS`) that the hook did NOT deny → onEdit (acquire-on-edit,
//   review M11-I1; the holder's own edit refreshes its heartbeat, at most once a minute);
// - SessionEnd → release (writes an expired lease; the file stays).
// Heartbeats for every other event of the holder stay with M9's takeover component (`refreshHeartbeat`); each poll
// also runs `leases.keepAlive()` so a live holder (no SessionEnd, not interrupted) keeps its lease with no events.
// Every hand-over grant (via holder-ended / holder-interrupted / idle / expired / invalid-replaced) is logged (review M2).
// No socket methods. OPT-IN: `hubComponents({ worktree })`; aihubd's main.ts does not pass it (switching the lease on
// for real agents is a Nilay gate). Cursor: its events are BLOCKED (no spool lines in M2), so Cursor sessions never
// acquire here.
import type { DatabaseSync } from 'node:sqlite';
import { APPS, type App } from '../../../core/src/types.ts';
import { EDIT_TOOLS } from '../snapshots/triggers.ts';
import { worktreeRootOf, type LiveWorktree } from './live.ts';

export const WORKTREE_COMPONENT_NAME = 'worktree';
const EDIT_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

interface Row { seq: number; worktree: string | null; app: string; session_id: string; event: string; tool: string | null; payload: string }

const deniedByHook = (payload: string): boolean => {
  try { return (JSON.parse(payload) as { decision?: unknown }).decision === 'deny'; } catch { return false; }
};

const HANDOVER = new Set(['holder-ended', 'holder-interrupted', 'idle', 'expired', 'invalid-replaced']);
export type WorktreeLog = (level: 'info' | 'warn', message: string, fields: Record<string, unknown>) => void;

export function createWorktreeComponent(o: { db: DatabaseSync; live: LiveWorktree; pollMs?: number; log?: WorktreeLog }) {
  let cursor = 0;
  let timer: NodeJS.Timeout | null = null;
  const stats = { polls: 0, acquired: 0, refused: 0, released: 0, skipped: 0, errors: 0 };
  function poll(): number {
    stats.polls++;
    const rows = o.db.prepare('SELECT seq, worktree, app, session_id, event, tool, payload FROM events WHERE seq > ? ORDER BY seq LIMIT 5000')
      .all(cursor) as unknown as Row[];
    for (const r of rows) {
      cursor = Math.max(cursor, Number(r.seq));
      if (!r.worktree || !(APPS as readonly string[]).includes(r.app) || r.session_id === '') continue;
      const edit = EDIT_EVENTS.has(r.event) && r.tool !== null && EDIT_TOOLS.includes(r.tool);
      if (r.event !== 'SessionStart' && r.event !== 'SessionEnd' && !edit) continue;
      const s = { app: r.app as App, sessionId: r.session_id };
      // release needs no root (review M1): it only rewrites the caller's own lease as expired
      if (r.event === 'SessionEnd') { o.live.leases.release(r.worktree, s, 'session-end'); stats.released++; continue; }
      const root = worktreeRootOf(o.db, r.worktree);
      if (root === null) { stats.skipped++; continue; }
      if (edit && deniedByHook(r.payload)) { stats.skipped++; continue; }
      const res = r.event === 'SessionStart' ? o.live.leases.acquire(r.worktree, root, s, 'session-start') : o.live.leases.onEdit(r.worktree, root, s);
      if (res.granted) {
        stats.acquired++;
        if (HANDOVER.has(res.via)) {
          o.log?.('info', 'worktree: lease handed over', { worktreeId: r.worktree, app: s.app, sessionId: s.sessionId, via: res.via,
            from: res.previous ? `${res.previous.app}:${res.previous.sessionId}` : null });
        }
      } else stats.refused++;
    }
    o.live.leases.keepAlive();               // coordinator ruling: a live holder's lease never lapses (no events needed)
    return rows.length;
  }
  return {
    name: WORKTREE_COMPONENT_NAME, poll,
    start() {
      cursor = Number((o.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM events').get() as { s: number }).s);
      timer = setInterval(() => { try { poll(); } catch { stats.errors++; } }, o.pollMs ?? 500);
      timer.unref();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    status() { return { ...stats, cursor }; },
  };
}
