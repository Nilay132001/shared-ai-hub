// packages/daemon/src/services.ts — the daemon's components, in start order: db → disk → ingest → reconciler
// (stopped in reverse). M3 registers no real adapters: M4 passes them in (Task 4.7).
import { userVersion, openDb } from './db.ts';
import type { Adapter } from './adapter.ts';
import type { DaemonComponent, DaemonContext } from './daemon.ts';
import { createDiskMonitor, statfsSource } from './disk.ts';
import type { DiskThresholds, FreeSpaceSource } from './disk.ts';
import { createIngestService } from './ingest-service.ts';
import { createReconciler } from './reconciler.ts';
import type { SecurityState } from './security/reconcile.ts';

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
    const disk = createDiskMonitor({ source: o.freeSpace ?? statfsSource(ctx.paths.home), log: ctx.log, thresholds: o.thresholds,
      quotaUsage: o.quotaUsage, intervalMs: o.diskIntervalMs, now: ctx.now });
    const ingest = createIngestService({ db, file: ctx.paths.spoolFile, log: ctx.log, intervalMs: o.ingestIntervalMs,
      canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
    const reconciler = createReconciler({ db, adapters: o.adapters ?? [], log: ctx.log, now: ctx.now, intervalMs: o.reconcileIntervalMs,
      canWrite: disk.canWrite, onWriteError: disk.reportWriteError, security: o.security });
    return [dbComponent, disk, ingest, reconciler];
  };
}
