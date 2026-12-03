// packages/daemon/src/takeover/component.ts — Task 9.10: the `takeover` daemon component (m3-interfaces v5/v6 §1).
// Its only socket method is the wrapped agent-read `takeover.healthCheck` (m10-functions v5 §5a); `functions` are
// bound in-process by M10's `invoke`. It runs the
// InterruptionMonitor (9.2), keeps packets current (9.4) by following the M3 `events` table by `seq`, refreshes the
// lease holder's heartbeat from the holder's own hook events (fix round 1 C1), and on start rebuilds every worktree
// whose events are newer than its last packet build (I8).
import type { DatabaseSync } from 'node:sqlite';
import { APPS, type App } from '../../../core/src/types.ts';
import { DEFAULT_DEBOUNCE_MS, DEFAULT_MAX_WAIT_MS, PacketScheduler, realClock, type Clock } from './packet-builder.ts';
import { refreshPacket, type PacketPorts, type RefreshOutcome } from './packet-service.ts';
import { createInterruptionMonitor, type MonitorOptions } from './monitor.ts';
import { refreshHeartbeat } from './lease-file.ts';
import type { TakeoverPorts, WorktreeRef } from './ports.ts';
import {
  TAKEOVER_COMPONENT_NAME, takeoverFunctions, takeoverSocketMethods, type M9FnContext, type MakeError, type WrappedCaller,
} from './rpc-handlers.ts';
import { worktreesBehind } from './store.ts';

export interface TakeoverComponentOptions<E> {
  db: DatabaseSync;
  ports: TakeoverPorts<E> & PacketPorts<E>;
  makeError: MakeError;
  /** Maps M10's wrapper caller (+ m3 v6 ctx) to M9's context (bound in 9.11). Fail safe default: unknown-agent. */
  toContext?: (ctx: unknown, caller: WrappedCaller) => M9FnContext;
  worktreeOf(worktreeId: string): WorktreeRef | null;     // from M3 `sessions.cwd`/M8 tasks: id → canonical root
  pollMs?: number; clock?: Clock; monitor?: Omit<MonitorOptions, 'db'>;
  heartbeatMinIntervalMs?: number;
  onRefresh?(w: WorktreeRef, r: RefreshOutcome): void;
}

const UNKNOWN_CONTEXT: M9FnContext = { identity: { app: 'unknown-agent', proven: false, sessionId: null, cwd: null, mismatch: false },
  callerProjectRoot: null, surface: 'mcp' };

export function createTakeoverComponent<E>(o: TakeoverComponentOptions<E>) {
  const clock = o.clock ?? realClock;
  const pollMs = o.pollMs ?? 500;
  let cursor = 0;
  let timer: NodeJS.Timeout | null = null;
  const stats = { polls: 0, touched: 0, built: 0, skipped: 0, heartbeats: 0, errors: 0 };
  const monitor = createInterruptionMonitor({ db: o.db, ...o.monitor });
  const scheduler = new PacketScheduler({ debounceMs: DEFAULT_DEBOUNCE_MS, maxWaitMs: DEFAULT_MAX_WAIT_MS, clock,
    build: async (worktreeId) => {
      const w = o.worktreeOf(worktreeId);
      if (w === null) { stats.skipped++; return; }
      const r = await refreshPacket(o.ports, w).catch(() => ({ kind: 'skipped' as const, why: 'invalid' as const }));
      if (r.kind === 'written') stats.built++; else stats.skipped++;
      o.onRefresh?.(w, r);
    } });
  function poll(): number {
    stats.polls++;
    const rows = o.db.prepare('SELECT seq, worktree, app, session_id, event, at FROM events WHERE seq > ? ORDER BY seq LIMIT 5000')
      .all(cursor) as { seq: number; worktree: string | null; app: string; session_id: string; event: string; at: number }[];
    const touched = new Set<string>();
    const lastBySession = new Map<string, { worktree: string; app: App; sessionId: string; at: number }>();
    for (const r of rows) {
      cursor = Math.max(cursor, Number(r.seq));
      if (!r.worktree) continue;
      touched.add(r.worktree);
      // M11 review C1: a SessionEnd never refreshes the holder's heartbeat (M11 releases the lease on it)
      if ((APPS as readonly string[]).includes(r.app) && r.event !== 'SessionEnd') {
        lastBySession.set(`${r.worktree}\0${r.app}\0${r.session_id}`, { worktree: r.worktree, app: r.app as App, sessionId: r.session_id, at: r.at });
      }
    }
    for (const s of lastBySession.values()) {            // only the holder's own session refreshes its lease
      const w = o.worktreeOf(s.worktree);
      if (w === null) continue;
      const res = refreshHeartbeat(o.ports.leaseFile(w), s.worktree, { app: s.app, sessionId: s.sessionId }, s.at, clock.now(),
        o.ports.config.leaseTtlMs, o.heartbeatMinIntervalMs ?? 60_000);
      if (res === 'refreshed') stats.heartbeats++;
    }
    for (const w of touched) scheduler.touch(w);
    stats.touched += touched.size;
    return touched.size;
  }
  return {
    name: TAKEOVER_COMPONENT_NAME,
    // m10 v5 §5a: only the wrapped agent-read `takeover.healthCheck` (no content, no writes).
    rpc: takeoverSocketMethods(o.ports, o.makeError, o.toContext ?? (() => UNKNOWN_CONTEXT)),
    functions: takeoverFunctions(o.ports, o.makeError),     // in-process, for M10's invoke (derived identity)
    poll, scheduler, monitor,
    start() {
      cursor = Number((o.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM events').get() as { s: number }).s);
      for (const w of worktreesBehind(o.db)) scheduler.touch(w);     // backlog ingested while the component was down
      monitor.start();
      timer = setInterval(() => { try { poll(); } catch { stats.errors++; } }, pollMs);
      timer.unref();
    },
    stop() { if (timer) clearInterval(timer); timer = null; monitor.stop(); scheduler.stop(); },
    status() { return { ...stats, cursor, monitor: monitor.status() }; },
  };
}
