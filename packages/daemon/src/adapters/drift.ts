// packages/daemon/src/adapters/drift.ts — the daemon side of format drift (master plan 4.5, spec §8 "transcript format
// change"): every DriftSignal raises an alert (warn log line with ids and kinds only, never a value) and marks the
// session drift-restricted. The registry is DURABLE (review I4): each signal is appended as one JSON line to an
// append-only file (`<hub home>/drift/drift.v1.ndjson`, 0600 in a 0700 dir) and reloaded on start, so a restart never
// forgets drift on lines that were already ingested. Sessions are 'restricted' by default (M3 sessions.access); M5's
// access writer and content release must treat `isDriftRestricted` as `drift: true` (contract m4-records.md §5). The
// RPC `drift.check {app, sessionId}` → `{restricted}` exposes it to other processes (m3-interfaces v4 component RPC).
import { appendFileSync, chmodSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { App } from '../../../core/src/types.ts';
import { isApp } from '../../../core/src/types.ts';
import type { DaemonComponent } from '../daemon.ts';
import type { Logger } from '../log.ts';
import { RpcError } from '../rpc.ts';
import type { DriftSignal } from './record.ts';

export interface DriftMonitor {
  component: DaemonComponent;
  sink(s: DriftSignal): void;
  isDriftRestricted(app: App, sessionId: string): boolean;
  storeDrift(app: App): boolean;
}

/** `file` absent = memory only (unit tests). A line that does not parse is skipped and counted (`badLines`).
 *  Fails closed (review N1): if the file cannot be read (any error but ENOENT) or an append fails, the registry may be
 *  missing signals, so EVERY session of every app counts as drift-restricted (`degraded`) for the rest of this
 *  process's life. A restart with a readable file and no failed append clears it. */
export function createDriftMonitor(log: Logger, file?: string): DriftMonitor {
  const sessions = new Set<string>();
  const stores = new Set<App>();
  const byKind: Record<string, number> = {};
  let signals = 0;
  let loaded = 0;
  let badLines = 0;
  let writeErrors = 0;
  let lastAt: number | null = null;
  let degraded: 'load-error' | 'write-error' | null = null;
  const note = (s: Pick<DriftSignal, 'app' | 'sessionId' | 'kind' | 'at'>) => {
    lastAt = s.at;
    byKind[s.kind] = (byKind[s.kind] ?? 0) + 1;
    if (s.sessionId === null) stores.add(s.app); else sessions.add(`${s.app}:${s.sessionId}`);
  };
  if (file) {
    let text = '';
    // Modes on mkdir/append apply only on creation (review Minor 2): narrow an existing dir/file to at most 0700/0600 on load
    // (a failure other than ENOENT counts as degraded).
    for (const [p, mode] of [[dirname(file), 0o700], [file, 0o600]] as const) {
      try { const cur = statSync(p).mode & 0o777; if (cur & ~mode) chmodSync(p, cur & mode); }  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') degraded = 'load-error'; }
    }
    try { text = readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') degraded = 'load-error'; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as DriftSignal;
        if (o?.v !== 1 || !isApp(o.app) || (o.sessionId !== null && typeof o.sessionId !== 'string') || typeof o.kind !== 'string') { badLines++; continue; }
        note(o);
        loaded++;
      } catch { badLines++; }
    }
  }
  return {
    sink(s) {
      signals++;
      note(s);
      if (file) {
        try {
          mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
          appendFileSync(file, JSON.stringify(s) + '\n', { mode: 0o600 });
        } catch { writeErrors++; degraded ??= 'write-error'; }
      }
      log.log('warn', 'format drift', { app: s.app, sessionId: s.sessionId, kind: s.kind, recordType: s.recordType, keypath: s.keypath,
        file: s.source?.file ?? null, offset: s.source?.offset ?? null, action: s.action });
    },
    isDriftRestricted: (app, sessionId) => degraded !== null || stores.has(app) || sessions.has(`${app}:${sessionId}`),
    storeDrift: (app) => degraded !== null || stores.has(app),
    component: {
      name: 'drift',
      start() {},
      stop() {},
      status: () => ({ signals, loaded, sessions: sessions.size, stores: [...stores].sort(), byKind: { ...byKind }, lastAt, badLines, writeErrors, degraded }),
      rpc: {
        'drift.check': (p) => {
          if (!isApp(p.app) || typeof p.sessionId !== 'string') throw new RpcError('bad-request', 'drift.check needs {app, sessionId}');
          return { restricted: degraded !== null || stores.has(p.app) || sessions.has(`${p.app}:${p.sessionId}`) };
        },
      },
    },
  };
}
