// packages/daemon/src/log.ts — structured logs: one JSON object per line, appended synchronously (a crash loses nothing
// already logged). Callers log ids, counts and reasons only — never spool payloads, record text or secrets.
// Logging never throws: on a full disk (or any write error) the line is dropped and counted, so a failing log can
// never crash the daemon (spec §8 "disk full → degraded", not "crash-loop").
// Size cap (Nilay 2026-11-13: no excessive logs): once the file reaches `maxBytes` (default 10 MiB), one final
// "log size cap reached" line is written and every later line is dropped and counted. Nothing is rotated or deleted;
// rotation is decided before M15.
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, string | number | boolean | null>;
export interface Logger { log(level: LogLevel, msg: string, fields?: LogFields): void; dropped(): number; capped(): boolean }

export const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;

export function createLogger(file: string, now: () => number = Date.now, maxBytes: number = DEFAULT_LOG_MAX_BYTES): Logger {
  let dropped = 0;
  let size = 0;
  let capped = false;
  try { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); } catch { /* counted on first write */ }
  try { size = statSync(file).size; } catch { size = 0; }
  if (size >= maxBytes) capped = true;
  const append = (obj: Record<string, unknown>): boolean => {
    try {
      const line = JSON.stringify(obj) + '\n';
      appendFileSync(file, line, { mode: 0o600 });
      size += Buffer.byteLength(line);
      return true;
    } catch {
      return false;
    }
  };
  return {
    log(level, msg, fields = {}) {
      if (capped) { dropped++; return; }
      const entry = { at: new Date(now()).toISOString(), level, msg, pid: process.pid, ...fields };
      if (size + Buffer.byteLength(JSON.stringify(entry)) + 1 > maxBytes) {
        capped = true;
        dropped++;
        append({ at: new Date(now()).toISOString(), level: 'warn', msg: 'log size cap reached; further lines are dropped and counted', pid: process.pid, maxBytes });
        return;
      }
      if (!append(entry)) dropped++;
    },
    dropped: () => dropped,
    capped: () => capped,
  };
}

export const nullLogger: Logger = { log() {}, dropped: () => 0, capped: () => false };
