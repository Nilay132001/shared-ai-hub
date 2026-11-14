// packages/daemon/src/services.ts — the daemon's components, in start order: db → ingest (stopped in reverse).
// Task 3.4 adds the reconciler and Task 3.5 the disk monitor.
import { userVersion, openDb } from './db.ts';
import type { DaemonComponent, DaemonContext } from './daemon.ts';
import { createIngestService } from './ingest-service.ts';

export interface HubServiceOptions {
  ingestIntervalMs?: number;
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
    return [dbComponent, ingest];
  };
}
