// packages/daemon/src/snapshots/retention.ts — which snapshots survive thinning (spec §5). Pure.
import type { Pin, PinReason } from '../../../core/src/contracts/snapshot.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const PIN_GRACE_MS = 30 * DAY;
/** `user` pins without a task expire 90 d after creation (Nilay, m6-plan Q9; the app warns 7 d before). */
export const USER_PIN_MS = 90 * DAY;
export const USER_PIN_WARN_MS = 7 * DAY;

export interface Schedule { allMs: number; hourlyMs: number; dailyMs: number }
export const NORMAL_SCHEDULE: Schedule = Object.freeze({ allMs: DAY, hourlyMs: 7 * DAY, dailyMs: 30 * DAY });
export const THIN_SCHEDULE: Schedule = Object.freeze({ allMs: 6 * HOUR, hourlyMs: 2 * DAY, dailyMs: 7 * DAY });

export interface RetentionPin { reason: PinReason; task: string | null; until: number | null; createdAt: number }
export interface RetentionRow { id: string; worktree: string; capturedAt: number; pins: RetentionPin[] }
export interface TaskState { closedAt: number | null }   // open task → closedAt null

/** A pin is active: with a task → until the task closed + 30 d (open → active; `until` set by releaseTaskPins wins);
 *  `user` without a task → created + 90 d (Q9); any other reason without a task → created + 30 d. */
export function pinActive(p: RetentionPin, now: number, tasks: (id: string) => TaskState | undefined = () => undefined): boolean {
  if (p.until !== null) return now < p.until;
  if (p.task !== null) {
    const t = tasks(p.task);
    if (t === undefined || t.closedAt === null) return true;
    return now < t.closedAt + PIN_GRACE_MS;
  }
  if (p.reason === 'user') return now < p.createdAt + USER_PIN_MS;
  return now < p.createdAt + PIN_GRACE_MS;
}

/** Keep set per worktree: all younger than allMs; newest per UTC hour below hourlyMs; newest per UTC day below
 *  dailyMs; plus every snapshot with an active pin. Future-dated rows (clock steps) are kept. */
export function planRetention(rows: RetentionRow[], now: number, schedule: Schedule = NORMAL_SCHEDULE,
  tasks?: (id: string) => TaskState | undefined): { keep: string[]; drop: string[] } {
  const keep = new Set<string>();
  const byWt = new Map<string, RetentionRow[]>();
  for (const r of rows) { const l = byWt.get(r.worktree) ?? []; l.push(r); byWt.set(r.worktree, l); }
  for (const list of byWt.values()) {
    const seen = new Set<string>();
    for (const r of [...list].sort((a, b) => b.capturedAt - a.capturedAt || (a.id < b.id ? 1 : -1))) {
      const age = now - r.capturedAt;
      if (r.pins.some((p) => pinActive(p, now, tasks))) { keep.add(r.id); continue; }
      if (age < schedule.allMs) { keep.add(r.id); continue; }
      let bucket: string | null = null;
      if (age < schedule.hourlyMs) bucket = `h${Math.floor(r.capturedAt / HOUR)}`;
      else if (age < schedule.dailyMs) bucket = `d${Math.floor(r.capturedAt / DAY)}`;
      if (bucket !== null && !seen.has(bucket)) { seen.add(bucket); keep.add(r.id); }
    }
  }
  return { keep: rows.filter((r) => keep.has(r.id)).map((r) => r.id), drop: rows.filter((r) => !keep.has(r.id)).map((r) => r.id) };
}

export const toPin = (p: RetentionPin): Pin => ({ reason: p.reason, task: p.task, until: p.until });
