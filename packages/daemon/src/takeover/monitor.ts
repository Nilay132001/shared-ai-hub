// packages/daemon/src/takeover/monitor.ts — Task 9.2: InterruptionMonitor daemon component. Every tick it classifies
// each not-ended session that has spool events (classifySession, M0-measured rules) and writes `sessions.state` when it
// changed. Sessions with no spool events keep M3's reconciler rule (idle 5 min / interrupted 30 min) as the fallback.
import type { DatabaseSync } from 'node:sqlite';
import { APPS, type App } from '../../../core/src/types.ts';
import type { Lifecycle } from '../../../core/src/contracts/takeover.ts';
import { classifySession, DEFAULT_INTERRUPTION_CONFIG, type InterruptionConfig, type TranscriptTail } from './interruption.ts';
import { setSessionState, spoolEventsOf } from './store.ts';

export interface MonitorOptions {
  db: DatabaseSync; now?: () => number; intervalMs?: number; config?: InterruptionConfig;
  tail?: (app: App, sessionId: string) => TranscriptTail | null;          // M4 adapter tail (ports-live), optional
  onInterrupted?: (app: App, sessionId: string) => void;                  // M6: pin a snapshot (reason 'interrupted')
  canWrite?: () => boolean;                                               // M3 disk mode: false while read-only
}
export interface MonitorTick { checked: number; changed: number; interrupted: number; skipped: boolean }

export function createInterruptionMonitor(o: MonitorOptions) {
  const now = o.now ?? Date.now;
  const intervalMs = o.intervalMs ?? 30_000;
  let timer: NodeJS.Timeout | null = null;
  let cursor = 0;
  const totals = { ticks: 0, changed: 0, interrupted: 0, errors: 0 };
  function tick(): MonitorTick {
    if (o.canWrite && !o.canWrite()) return { checked: 0, changed: 0, interrupted: 0, skipped: true };
    const t = now();
    // Review M6: only sessions that can change — active/idle ones (time-based moves) and any with events newer than
    // the last tick's cursor; an interrupted session with no new event is not re-read.
    const top = Number((o.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM events').get() as { s: number }).s);
    const rows = o.db.prepare(`SELECT s.app, s.session_id, s.state FROM sessions s WHERE s.state <> 'ended'
      AND EXISTS (SELECT 1 FROM events e WHERE e.app = s.app AND e.session_id = s.session_id
        AND (s.state IN ('active','idle') OR e.seq > ?))`).all(cursor) as { app: string; session_id: string; state: string }[];
    cursor = top;
    const r: MonitorTick = { checked: 0, changed: 0, interrupted: 0, skipped: false };
    for (const row of rows) {
      if (!(APPS as readonly string[]).includes(row.app)) continue;
      const app = row.app as App;
      r.checked++;
      const v = classifySession(app, spoolEventsOf(o.db, app, row.session_id), o.tail?.(app, row.session_id) ?? null, t, o.config ?? DEFAULT_INTERRUPTION_CONFIG);
      if (v.lifecycle !== (row.state as Lifecycle) && setSessionState(o.db, app, row.session_id, v.lifecycle, t)) {
        r.changed++;
        if (v.lifecycle === 'interrupted') { r.interrupted++; o.onInterrupted?.(app, row.session_id); }
      }
    }
    totals.ticks++; totals.changed += r.changed; totals.interrupted += r.interrupted;
    return r;
  }
  return {
    name: 'interruption-monitor',
    tick,
    start() { timer = setInterval(() => { try { tick(); } catch { totals.errors++; } }, intervalMs); timer.unref(); },
    stop() { if (timer) clearInterval(timer); timer = null; },
    status() { return { ...totals, intervalMs }; },
  };
}
