// packages/daemon/src/ingest-service.ts — runs ingestSpool shortly after start and every intervalMs; never overlaps
// itself; each pass is capped (maxLinesPerPass) and a backlog continues on the next event-loop turn (setImmediate), so
// RPC calls are answered between passes. Pauses while the disk monitor forbids writes; reports write failures
// (e.g. SQLITE_FULL) so the monitor can enter read-only. Never throws out of a timer callback.
import type { DatabaseSync } from 'node:sqlite';
import type { DaemonComponent } from './daemon.ts';
import { ingestSpool } from './ingest.ts';
import type { IngestStats } from './ingest.ts';
import type { Logger } from './log.ts';

export interface IngestServiceOptions {
  db: DatabaseSync; file: string; log: Logger; intervalMs?: number; maxLinesPerPass?: number;
  canWrite?: () => boolean; onWriteError?: (e: unknown) => void;
}

export function createIngestService(o: IngestServiceOptions): DaemonComponent & { runOnce(): IngestStats | null } {
  const totals = { inserted: 0, duplicates: 0, quarantined: 0, unknownKeys: 0, passes: 0, skippedReadOnly: 0, errors: 0 };
  let last: IngestStats | null = null;
  let lastAt: number | null = null;
  let timer: NodeJS.Timeout | null = null;
  let pending: NodeJS.Immediate | null = null;
  let stopped = false;
  const runOnce = (): IngestStats | null => {
    try {
      if (o.canWrite && !o.canWrite()) { totals.skippedReadOnly++; return null; }
      const s = ingestSpool(o.db, o.file, { maxLines: o.maxLinesPerPass ?? 2000 });
      totals.passes++;
      totals.inserted += s.inserted; totals.duplicates += s.duplicates; totals.quarantined += s.quarantined; totals.unknownKeys += s.unknownKeys;
      if (s.inserted + s.quarantined + s.duplicates > 0 || s.reset) {
        o.log.log('info', 'ingest', { inserted: s.inserted, duplicates: s.duplicates, quarantined: s.quarantined, offset: s.offset, reset: s.reset });
      }
      last = s;
      lastAt = Date.now();
      return s;
    } catch (e) {
      totals.errors++;
      o.log.log('error', 'ingest failed', { error: (e as Error).message });
      try { o.onWriteError?.(e); } catch { /* never escape */ }
      return null;
    }
  };
  // run passes back to back while a backlog remains, yielding to the event loop between passes
  const drain = () => {
    pending = null;
    if (stopped) return;
    const s = runOnce();
    if (s?.more && !stopped) pending = setImmediate(drain);
  };
  return {
    name: 'ingest',
    runOnce,
    start() {
      pending = setImmediate(drain);
      timer = setInterval(() => { if (!pending) drain(); }, o.intervalMs ?? 1000);
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (pending) clearImmediate(pending);
      timer = null; pending = null;
    },
    status() {
      return { ...totals, offset: last?.offset ?? 0, lagBytes: last ? last.size - last.offset : 0, backlog: pending !== null, lastPassAt: lastAt };
    },
  };
}
