// packages/daemon/src/snapshots/scheduler.ts — when to capture (master plan 6.2): one capture at a time per worktree;
// triggers that arrive during a capture coalesce into one follow-up (pins unioned); FS changes debounce 2 s (≤ 10 s
// late); every 60 s a capture for worktrees active in the last 30 min (identical trees are not recorded).
import type { PinInput, Result, TriggerInput } from '../../../core/src/contracts/snapshot.ts';
import type { CaptureError, CaptureResult, SnapshotEngine } from './engine.ts';

export interface SchedulerOptions {
  engine: Pick<SnapshotEngine, 'capture'>;
  now?: () => number;
  debounceMs?: number;        // 2000
  maxDebounceMs?: number;     // 10000
  activityWindowMs?: number;  // 30 min
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}
type Outcome = Result<CaptureResult, CaptureError>;
interface Waiter { resolve: (r: Outcome) => void }
interface Pending { trigger: TriggerInput; pins: PinInput[]; waiters: Waiter[] }
interface WtState { running: boolean; next: Pending | null; cloned: Set<string>; lastActivity: number; worktree: string;
  debounce: { handle: unknown; first: number } | null }

export function createScheduler(o: SchedulerOptions) {
  const now = o.now ?? Date.now;
  const setT = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const debounceMs = o.debounceMs ?? 2000;
  const maxDebounceMs = o.maxDebounceMs ?? 10_000;
  const windowMs = o.activityWindowMs ?? 30 * 60_000;
  const wts = new Map<string, WtState>();
  const stats = { submitted: 0, coalesced: 0, captures: 0, failures: 0, unchanged: 0 };

  const state = (t: TriggerInput): WtState => {
    let s = wts.get(t.worktreePath);
    if (!s) { s = { running: false, next: null, cloned: new Set(), lastActivity: 0, worktree: t.worktree, debounce: null }; wts.set(t.worktreePath, s); }
    return s;
  };

  async function run(s: WtState, p: Pending): Promise<void> {
    s.running = true;
    const pin = p.pins[0] ?? null;
    const cloned = [...s.cloned];
    let r: Outcome;
    try { r = await o.engine.capture({ trigger: p.trigger, pin, deadlineMs: null, clonedPaths: cloned }); }
    catch (e) { r = { ok: false, error: 'git-failed', detail: (e as Error).message }; }
    stats.captures++;
    if (r.ok) {
      if (r.value.unchanged) stats.unchanged++;
      for (const c of cloned) s.cloned.delete(c);
      for (const extra of p.pins.slice(1)) await o.engine.capture({ trigger: p.trigger, pin: extra, deadlineMs: null });   // unchanged → pin lands on the row
    } else stats.failures++;
    for (const w of p.waiters) w.resolve(r);
    s.running = false;
    if (s.next) { const n = s.next; s.next = null; void run(s, n); }
  }

  function submit(trigger: TriggerInput, pin: PinInput | null = null): Promise<Outcome> {
    stats.submitted++;
    const s = state(trigger);
    if (trigger.kind !== 'periodic-dirty') s.lastActivity = Math.max(s.lastActivity, trigger.at);
    return new Promise<Outcome>((resolve) => {
      if (s.running) {
        stats.coalesced++;
        if (!s.next) s.next = { trigger, pins: [], waiters: [] };
        s.next.trigger = trigger;
        if (pin && !s.next.pins.some((x) => x.reason === pin.reason && x.task === pin.task)) s.next.pins.push(pin);
        s.next.waiters.push({ resolve });
        return;
      }
      void run(s, { trigger, pins: pin ? [pin] : [], waiters: [{ resolve }] });
    });
  }

  /** Paths covered by a pre-edit clone since the last capture (worktree-relative or absolute). */
  function noteClone(trigger: TriggerInput, paths: string[]): void {
    const s = state(trigger);
    s.lastActivity = Math.max(s.lastActivity, trigger.at);
    for (const p of paths) s.cloned.add(p);
  }

  function notifyFsChange(base: TriggerInput): void {
    const s = state(base);
    const t = now();
    s.lastActivity = Math.max(s.lastActivity, t);
    const first = s.debounce?.first ?? t;
    if (s.debounce) clearT(s.debounce.handle);
    const wait = Math.max(0, Math.min(debounceMs, first + maxDebounceMs - t));
    s.debounce = { first, handle: setT(() => { s.debounce = null; void submit({ ...base, kind: 'fsevents-debounce', at: now() }); }, wait) };
  }

  /** Periodic tick (every 60 s by the service): capture worktrees active within the window. */
  function tick(): Promise<Outcome>[] {
    const t = now();
    const out: Promise<Outcome>[] = [];
    for (const [path, s] of wts) {
      if (t - s.lastActivity > windowMs || s.running) continue;
      out.push(submit({ kind: 'periodic-dirty', at: t, worktree: s.worktree, worktreePath: path, session: null, spoolEventId: null, paths: [], cloneRef: null }));
    }
    return out;
  }

  return { submit, noteClone, notifyFsChange, tick, stats: () => ({ ...stats, worktrees: wts.size }) };
}
export type Scheduler = ReturnType<typeof createScheduler>;
