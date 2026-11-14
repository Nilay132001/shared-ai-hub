// packages/daemon/src/services.ts — the daemon's components, in start order: db → ingest → reconciler
// (stopped in reverse). M3 registers no real adapters: M4 passes them in (Task 4.7). Task 3.5 adds the disk monitor.
import { userVersion, openDb } from './db.ts';
import type { Adapter } from './adapter.ts';
import type { DaemonComponent, DaemonContext } from './daemon.ts';
import { createIngestService } from './ingest-service.ts';
import { createReconciler } from './reconciler.ts';

export interface HubServiceOptions {
  adapters?: Adapter[];
  ingestIntervalMs?: number;
  reconcileIntervalMs?: number;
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
    const ingest = createIngestService({ db, file: ctx.paths.spoolFile, log: ctx.log, intervalMs: o.ingestIntervalMs });
    const reconciler = createReconciler({ db, adapters: o.adapters ?? [], log: ctx.log, now: ctx.now, intervalMs: o.reconcileIntervalMs });
    return [dbComponent, ingest, reconciler];
  };
}
