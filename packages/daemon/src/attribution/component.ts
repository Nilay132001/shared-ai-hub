// packages/daemon/src/attribution/component.ts — the `fswatch` daemon component (M7 Task 7.5 Step 7): binds the
// AttributionProcessor ports to M3 (events via SpoolWindow, ingest status), M6 (tool table, blobsOf, pendingRestore)
// and the policy secret patterns, and watches the worktrees of active/idle sessions. No RPC methods (M10 exposes
// timeline/explain_change later through its wrapper). `status()` reports {state, counters}.
//
// Deviation from the plan (recorded in the M7 report): M6's change scheduler (`notifyFsChange`) is not wired into the
// daemon on main, so `notifyFsChange` here only logs; the gap is still persisted as `fswatch_state.rescan_needed`,
// which is what M9 reads. Secret patterns that cannot be read make every path count as secret (fail closed).
import type { ChildProcess } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import type { DaemonComponent } from '../daemon.ts';
import type { WorktreeId } from '../../../core/src/types.ts';
import { AttributionProcessor } from './processor.ts';
import { AttributionStore } from './store.ts';
import { SpoolWindow } from './spool-window.ts';
import { gitIgnored } from './git-ignore.ts';
import { WatcherService } from './watcher-service.ts';
import { toolClass, worktreeRootOf } from '../snapshots/triggers.ts';
import { secretMatcher } from '../snapshots/secret-match.ts';

export interface FsWatchComponentDeps {
  db: DatabaseSync;
  spawn: () => ChildProcess;
  /** M3 ingest status (`lastPassAt`, `lagBytes`), read in-process. */
  ingestStatus: () => Record<string, unknown>;
  diskMode: () => string;
  /** Policy secretPatterns; throws when the policy is unreadable/invalid (then every path is treated as secret). */
  secretPatterns: () => readonly string[];
  /** M6 engine ports, or null when the snapshot component is off. */
  snapshots: {
    blobsOf(w: string, p: string): { snapshot: string; capturedAt: number; blob: string | null }[];
    pendingRestore(w: string, p: string): string | null;
  } | null;
  maxHashBytes: number;
  now: () => number;
  log: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  pollMs?: number;            // worktree discovery interval (default 5 s)
  idleUnwatchMs?: number;     // unwatch after this long without session activity (default 24 h)
}

export function createFsWatchComponent(d: FsWatchComponentDeps): DaemonComponent & { service: WatcherService } {
  const store = new AttributionStore(d.db);
  const window = new SpoolWindow(d.db, { now: d.now });
  let lastPats: readonly string[] | null = null;
  let matcher: ReturnType<typeof secretMatcher> | null = null;
  const processor = new AttributionProcessor(store, {
    spoolEvents: (w, from, to) => { window.advance(); return window.events(w, from, to); },
    spoolCaughtUp: (at) => {
      const s = d.ingestStatus();
      return typeof s.lastPassAt === 'number' && s.lastPassAt >= at && s.lagBytes === 0;
    },
    toolClass: (_app, tool) => toolClass(tool),
    ignored: (root, rel) => gitIgnored(root, rel),
    isSecret: (abs) => {
      try {
        const pats = d.secretPatterns();     // the same array while the policy file is unchanged
        if (pats !== lastPats || matcher === null) { matcher = secretMatcher(pats); lastPats = pats; }
        return matcher(abs, abs);
      } catch { return true; }               // fail closed: an unreadable policy makes every path secret
    },
    snapshotVersions: (w, p) => (d.snapshots?.blobsOf(w, p) ?? [])
      .filter((v) => v.blob !== null)
      .map((v) => ({ at: v.capturedAt, blob: v.blob as string, snapshot: v.snapshot, snapshotAt: v.capturedAt, source: null })),
    pendingRestore: (w, p) => d.snapshots?.pendingRestore(w, p) ?? null,
    notifyFsChange: (root) => d.log('info', 'fswatch: change capture requested (M6 scheduler not wired)', { root }),
  }, { maxHashBytes: d.maxHashBytes, now: d.now });
  const readOnly = () => d.diskMode() === 'read-only';
  let wasReadOnly = false;
  const service = new WatcherService({
    store, processor, readOnly, now: d.now,
    notifyFsChange: (root) => d.log('info', 'fswatch: rescan requested (M6 scheduler not wired)', { root }),
    log: (msg, fields) => d.log('info', msg, fields),
  }, { spawn: d.spawn, now: d.now });

  const watched = new Map<string, number>();   // worktree -> last activity
  let timer: NodeJS.Timeout | null = null;
  const discover = () => {
    try {
      if (readOnly()) { wasReadOnly = true; return; }
      if (wasReadOnly) { wasReadOnly = false; service.afterReadOnly(); }
      const rows = d.db.prepare(`SELECT worktree, cwd, MAX(last_activity_at) AS last FROM sessions
        WHERE worktree IS NOT NULL AND cwd IS NOT NULL AND state IN ('active','idle') GROUP BY worktree`).all() as
        { worktree: string; cwd: string; last: number }[];
      for (const r of rows) {
        if (!watched.has(r.worktree)) {
          const root = worktreeRootOf(r.cwd, r.worktree);
          if (root === null) continue;
          service.watch(r.worktree as WorktreeId, root);
        }
        watched.set(r.worktree, r.last);
      }
      const cutoff = d.now() - (d.idleUnwatchMs ?? 24 * 3600_000);
      for (const [w, last] of watched) if (last < cutoff) { service.client.unwatch(w as WorktreeId); watched.delete(w); }
    } catch (e) { d.log('error', 'fswatch: worktree discovery failed', { error: (e as Error).message.slice(0, 200) }); }
  };

  return {
    name: 'fswatch',
    service,
    start() {
      service.start();
      discover();
      timer = setInterval(discover, d.pollMs ?? 5000);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await service.stop();
    },
    status() {
      return { state: service.client.state, watched: watched.size, counters: { ...service.client.counters, ...service.counters } };
    },
  };
}
