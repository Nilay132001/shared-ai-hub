// packages/daemon/src/services.ts — the daemon's components, in start order: db → disk → ingest → reconciler
// → snapshots (M6) → fswatch (M7, opt-in) → takeover (M9, opt-in) → worktree (M11, opt-in)
// (stopped in reverse). M3 registers no real adapters: M4 passes them in (Task 4.7).
import { userVersion, openDb } from './db.ts';
import type { Adapter } from './adapter.ts';
import type { DaemonComponent, DaemonContext } from './daemon.ts';
import { createDiskMonitor, statfsSource } from './disk.ts';
import type { DiskThresholds, FreeSpaceSource } from './disk.ts';
import { createIngestService } from './ingest-service.ts';
import { createReconciler } from './reconciler.ts';
import type { SecurityState } from './security/reconcile.ts';
import type { LogFields } from './log.ts';
import { join } from 'node:path';
import { validateCompiledPolicy } from '../../core/src/security/policy.ts';
import { loadSnapshotConfig } from './snapshots/config.ts';
import { SnapshotEngine } from './snapshots/engine.ts';
import { policySecretPatterns } from './snapshots/policy.ts';
import { createSnapshotService } from './snapshots/service.ts';
import { createFsWatchComponent } from './attribution/component.ts';
import type { ChildProcess } from 'node:child_process';
import { createWiredTakeoverComponent } from './takeover/wire.ts';
import { createMcpSeen, fnComponent } from './fn/invoke.ts';
import { liveFnDeps } from './fn/bind.ts';
import { toM9Context } from './fn/bind-takeover.ts';
import type { TakeoverFns } from './fn/bind-takeover.ts';
import { guardComponents } from './fn/socket-allowlist.ts';
import type { PeerInfoReader } from './fn/peer-info.ts';
import { createWorktreeComponent } from './worktree/component.ts';
import { liveWorktree } from './worktree/live.ts';

export interface HubServiceOptions {
  adapters?: Adapter[];
  freeSpace?: FreeSpaceSource;
  thresholds?: DiskThresholds;
  quotaUsage?: () => number;
  ingestIntervalMs?: number;
  reconcileIntervalMs?: number;
  diskIntervalMs?: number;
  /** M5 content path (Task 5.12). Absent → M3 metadata-only reconciler. aihubd's main.ts does not pass it yet. */
  security?: SecurityState;
  /** M6 snapshots component (Task 6.11). Default on; tests may turn it off. */
  snapshots?: boolean;
  /** Socket-registered methods Nilay approved (m10 v5 §5a). `snapshots.sync` stays refused until listed. Default: none. */
  approvedInfra?: ReadonlySet<string>;
  /** M7 change watcher (Task 7.5 Step 7). Opt-in: absent → no fswatch component. main.ts does not pass it yet (no
   *  installed app dir / helper path exists before M12). `maxHashBytes` defaults to the policy default staleMaxBytes. */
  fswatch?: { spawn: () => ChildProcess; maxHashBytes?: number; pollMs?: number };
  /** M9 takeover component (Task 9.11). Opt-in: main.ts does not pass it. Its socket caller is derived by M10's
   *  wrapper (toM9Context); `pollMs` for tests. */
  takeover?: { pollMs?: number };
  /** M11 worktree component (lease acquire / acquire-on-edit / release from hook events). Opt-in: main.ts does not pass
   *  it (switching the lease on for real agents is a Nilay gate); `pollMs` for tests. */
  worktree?: { pollMs?: number };
  /** M10 `fn` component (always on) and its PeerInfo reader (default NO_PEER_INFO: gated helper). */
  fn?: { peerInfo?: PeerInfoReader };
  /** Components added after the hub's own (M4 drift), guarded with them (m10 v6 §5a). */
  extra?: (ctx: DaemonContext) => DaemonComponent[];
}

export function hubComponents(o: HubServiceOptions = {}): (ctx: DaemonContext) => DaemonComponent[] {
  return (ctx) => {
    const db = openDb(ctx.paths.dbFile);
    const dbComponent: DaemonComponent = {
      name: 'db',
      start() {},
      stop() { db.close(); },
      status() { return { schemaVersion: userVersion(db), file: ctx.paths.dbFile }; },
    };
    let engine: SnapshotEngine | null = null;
    const disk = createDiskMonitor({ source: o.freeSpace ?? statfsSource(ctx.paths.home), log: ctx.log, thresholds: o.thresholds,
      quotaUsage: o.quotaUsage ?? (() => engine?.quotaUsage() ?? 0), intervalMs: o.diskIntervalMs, now: ctx.now });
    const ingest = createIngestService({ db, file: ctx.paths.spoolFile, log: ctx.log, intervalMs: o.ingestIntervalMs,
      canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
    const reconciler = createReconciler({ db, adapters: o.adapters ?? [], log: ctx.log, now: ctx.now, intervalMs: o.reconcileIntervalMs,
      canWrite: disk.canWrite, onWriteError: disk.reportWriteError, security: o.security });
    const components: DaemonComponent[] = [dbComponent, disk, ingest, reconciler];
    // M10 (m10-functions v6 §5a): every component goes through guardComponents; `fn` is added last.
    const finish = (list: DaemonComponent[]): DaemonComponent[] => {
      if (o.worktree) {
        // review I3: holder heartbeats come only from M9's takeover component; without it an active reading-only holder
        // goes idle, the hook allows a second editor and onEdit refuses it (two editors in one worktree)
        if (!list.some((c) => c.name === 'takeover')) throw new Error('worktree component needs the takeover component (lease heartbeats)');
        list.push(createWorktreeComponent({ db, live: liveWorktree({ db, paths: ctx.paths, now: ctx.now }), pollMs: o.worktree.pollMs, log }));
      }
      list.push(...(o.extra?.(ctx) ?? []));
      const tk = list.find((c) => c.name === 'takeover') as (DaemonComponent & { inner?: { functions: TakeoverFns } }) | undefined;
      const deps = liveFnDeps({ db, paths: ctx.paths, now: ctx.now, diskMode: () => disk.mode(), peerInfo: o.fn?.peerInfo,
        takeover: tk?.inner?.functions ?? null });
      const fn = fnComponent(deps, createMcpSeen(ctx.now));
      list.push({ ...fn, start: async () => { await deps.ready(); } });
      const syncApproved = o.approvedInfra?.has('snapshots.sync') ?? false;
      return guardComponents(list, deps, { open: (g) => g === 'risky-snapshot-then-allow' && syncApproved });
    };
    const log = (l: 'info' | 'warn' | 'error', m: string, f?: Record<string, unknown>) => ctx.log.log(l, m, f as LogFields | undefined);
    const secretPatterns = policySecretPatterns(ctx.paths.config, validateCompiledPolicy);
    const addFsWatch = () => {
      if (!o.fswatch) return;
      components.push(createFsWatchComponent({ db, spawn: o.fswatch.spawn, ingestStatus: () => ingest.status(),
        diskMode: () => disk.mode(), secretPatterns, snapshots: engine, maxHashBytes: o.fswatch.maxHashBytes ?? 5_242_880,
        now: ctx.now, log, pollMs: o.fswatch.pollMs }));
    };
    const addTakeover = () => {
      if (!o.takeover) return;
      components.push(createWiredTakeoverComponent({ db, paths: ctx.paths, now: ctx.now, engine, pollMs: o.takeover.pollMs, toContext: toM9Context,
        spoolBacklog: () => (ingest.status() as { backlog?: boolean }).backlog === true }));
    };
    if (o.snapshots === false) { addFsWatch(); addTakeover(); return finish(components); }
    // A bad config/snapshots.json stops only the snapshot component, never the daemon (Task 6.11 step 3).
    let cfg;
    try { cfg = loadSnapshotConfig(join(ctx.paths.config, 'snapshots.json')); } catch (e) {
      ctx.log.log('error', 'snapshots: config invalid; snapshot component not started', { error: (e as Error).message });
      addFsWatch();
      addTakeover();
      return finish(components);
    }
    engine = new SnapshotEngine({ db, snapshotsDir: ctx.paths.snapshots, hubHome: ctx.paths.home, now: ctx.now,
      diskMode: () => disk.mode(), quotaRepoBytes: cfg.quotaRepoBytes, quotaTotalBytes: cfg.quotaTotalBytes,
      secretPatterns, log });   // fail closed (D21)
    const backupDir = cfg.backupDir;
    // Socket methods are wrapped by M10's guardComponents (finish below): caller derived from the m3 v7 ctx.
    components.push(createSnapshotService({ engine, db, now: ctx.now, backupDir: () => backupDir,
      riskySync: o.approvedInfra?.has('snapshots.sync') ?? false, log }));
    addFsWatch();
    addTakeover();
    return finish(components);
  };
}
