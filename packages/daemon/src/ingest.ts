// packages/daemon/src/ingest.ts — spool ingester (master plan 3.3, spec §8). Reads complete lines after the stored byte
// offset, verifies the CRC frame and the M2 record schema, quarantines bad lines (counted, never parsed as events),
// drops duplicate event ids, and commits events + quarantine rows + the new offset in ONE transaction per batch, so a
// crash at any point either keeps a whole batch or none of it. A trailing partial line (no "\n" yet) is left for the
// next pass. The spool file is opened read-only and never truncated, rotated or deleted here.
// `maxLines` caps one pass (the service then yields to the event loop and continues), so a large backlog never blocks
// the RPC socket. Only the contract keys of each record are stored (allow-listed projection); unknown keys are counted.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { decodeFrame } from '../../core/src/frame.ts';
import { tx } from './db.ts';
import { checkSpoolRecord } from './spool-record.ts';
import type { SpoolRecordV1 } from './spool-record.ts';

export interface IngestOptions {
  batchLines?: number;      // lines per transaction (default 1000)
  maxLineBytes?: number;    // longer lines are quarantined as too-long (default 1 MiB)
  readBytes?: number;       // read size (default 4 MiB, must exceed maxLineBytes)
  maxLines?: number;        // stop after this many lines (at a commit boundary) and report more = true (default: no cap)
  now?: () => number;
  onCommit?: (offset: number) => void;   // called after each committed batch (crash harness)
}
export interface IngestStats {
  lines: number; inserted: number; duplicates: number; quarantined: number;
  offset: number; size: number; reset: boolean; more: boolean; unknownKeys: number;
}
export type QuarantineReason = 'truncated' | 'bad-crc' | 'bad-json' | 'not-object' | 'unknown-version' | 'bad-schema' | 'too-long';

export const spoolSource = (file: string) => `spool:${basename(file)}`;
const SAMPLE_BYTES = 4096;
const NL = 0x0a;

type Bad = { kind: 'bad'; offset: number; length: number; sha256: string; sample: string; reason: QuarantineReason };
type Item = { kind: 'event'; offset: number; rec: SpoolRecordV1; unknownKeys: number } | Bad | { kind: 'skip' };

const bad = (bytes: Buffer, offset: number, reason: QuarantineReason): Bad => ({
  kind: 'bad', offset, length: bytes.length, reason,
  sha256: createHash('sha256').update(bytes).digest('hex'), sample: bytes.subarray(0, SAMPLE_BYTES).toString('utf8'),
});

function classify(bytes: Buffer, offset: number, maxLineBytes: number): Item {
  if (bytes.length > maxLineBytes) return bad(bytes, offset, 'too-long');
  const d = decodeFrame<Record<string, unknown>>(bytes.toString('utf8'));
  if (!d.ok) return d.reason === 'empty' ? { kind: 'skip' } : bad(bytes, offset, d.reason);
  const c = checkSpoolRecord(d.value);
  return c.ok ? { kind: 'event', offset, rec: c.record, unknownKeys: c.unknownKeys.length } : bad(bytes, offset, c.reason);
}

export function ingestSpool(db: DatabaseSync, file: string, opts: IngestOptions = {}): IngestStats {
  const batchLines = opts.batchLines ?? 1000;
  const maxLineBytes = opts.maxLineBytes ?? 1024 * 1024;
  const readBytes = Math.max(opts.readBytes ?? 4 * 1024 * 1024, maxLineBytes + 1);
  const now = opts.now ?? Date.now;
  const source = spoolSource(file);
  const maxLines = opts.maxLines ?? Number.POSITIVE_INFINITY;
  const stats: IngestStats = { lines: 0, inserted: 0, duplicates: 0, quarantined: 0, offset: 0, size: 0, reset: false, more: false, unknownKeys: 0 };

  let fd: number;
  try { fd = openSync(file, 'r'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return stats;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    stats.size = st.size;
    const row = db.prepare('SELECT inode, offset FROM ingest_offsets WHERE source = ?').get(source) as { inode: number | null; offset: number } | undefined;
    let offset = row?.offset ?? 0;
    if (row && (row.inode !== st.ino || st.size < row.offset)) { offset = 0; stats.reset = true; }   // replaced file: re-read, dedupe covers it
    const inode = st.ino;

    const insEvent = db.prepare(`INSERT OR IGNORE INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const upSession = db.prepare(`INSERT INTO sessions (app, session_id, worktree, cwd, transcript_path, state, first_seen_at, last_activity_at, ended_at, updated_at)
      VALUES (:app, :sid, :wt, :cwd, :tp, :state, :at, :at, :ended, :now)
      ON CONFLICT (app, session_id) DO UPDATE SET
        worktree = CASE WHEN excluded.last_activity_at >= sessions.last_activity_at THEN coalesce(excluded.worktree, sessions.worktree) ELSE sessions.worktree END,
        cwd = CASE WHEN excluded.last_activity_at >= sessions.last_activity_at THEN coalesce(excluded.cwd, sessions.cwd) ELSE sessions.cwd END,
        transcript_path = coalesce(excluded.transcript_path, sessions.transcript_path),
        state = CASE WHEN excluded.last_activity_at >= sessions.last_activity_at THEN excluded.state ELSE sessions.state END,
        ended_at = CASE WHEN excluded.last_activity_at >= sessions.last_activity_at THEN excluded.ended_at ELSE sessions.ended_at END,
        first_seen_at = min(sessions.first_seen_at, excluded.first_seen_at),
        last_activity_at = max(sessions.last_activity_at, excluded.last_activity_at),
        updated_at = excluded.updated_at`);
    const insBad = db.prepare(`INSERT OR IGNORE INTO quarantine (source, inode, offset, length, reason, sha256, sample, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const setOffset = db.prepare(`INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (source) DO UPDATE SET inode = excluded.inode, offset = excluded.offset, updated_at = excluded.updated_at`);

    const commit = (items: Item[], newOffset: number) => {
      tx(db, () => {
        const t = now();
        for (const it of items) {
          if (it.kind === 'event') {
            const r = it.rec;
            const res = insEvent.run(r.id, r.at, r.app, r.session.sessionId, r.event, r.worktree, r.tool, JSON.stringify(r), source, it.offset, t);
            if (res.changes === 0) { stats.duplicates++; continue; }
            stats.inserted++;
            stats.unknownKeys += it.unknownKeys;
            const ended = r.event === 'SessionEnd';
            upSession.run({ app: r.app, sid: r.session.sessionId, wt: r.worktree, cwd: r.cwd === '' ? null : r.cwd, tp: r.session.transcriptPath,
              state: ended ? 'ended' : 'active', at: r.at, ended: ended ? r.at : null, now: t });
          } else if (it.kind === 'bad') {
            const res = insBad.run(source, inode, it.offset, it.length, it.reason, it.sha256, it.sample, t);
            if (res.changes > 0) stats.quarantined++;
          }
        }
        setOffset.run(source, inode, newOffset, t);
      });
      offset = newOffset;
      opts.onCommit?.(newOffset);
    };

    if (stats.reset) commit([], 0);
    const buf = Buffer.allocUnsafe(readBytes);
    let pending: Item[] = [];
    let pendingEnd = offset;
    let capped = false;
    for (;;) {
      const n = readSync(fd, buf, 0, readBytes, pendingEnd);
      if (n === 0) break;
      const chunk = buf.subarray(0, n);
      let start = 0;
      let nl: number;
      while ((nl = chunk.indexOf(NL, start)) >= 0) {
        const it = classify(chunk.subarray(start, nl), pendingEnd + start, maxLineBytes);
        if (it.kind !== 'skip') { stats.lines++; pending.push(it); }
        start = nl + 1;
        if (pending.length >= batchLines || stats.lines >= maxLines) { commit(pending, pendingEnd + start); pending = []; }
        if (stats.lines >= maxLines) { capped = true; break; }
      }
      if (capped) { stats.more = pendingEnd + start < stats.size; break; }
      if (start === 0 && n === readBytes) {
        // a line longer than readBytes (> maxLineBytes): stream to its newline, quarantine it whole as too-long.
        const h = createHash('sha256').update(chunk);
        const sample = Buffer.from(chunk.subarray(0, SAMPLE_BYTES)).toString('utf8');
        let scan = pendingEnd + n;
        let end = -1;
        for (;;) {
          const m = readSync(fd, buf, 0, readBytes, scan);
          if (m === 0) break;
          const i = buf.subarray(0, m).indexOf(NL);
          h.update(buf.subarray(0, i >= 0 ? i : m));
          if (i >= 0) { end = scan + i; break; }
          scan += m;
        }
        if (end < 0) break;                     // still being written: wait for its newline
        stats.lines++;
        pending.push({ kind: 'bad', offset: pendingEnd, length: end - pendingEnd, sha256: h.digest('hex'), sample, reason: 'too-long' });
        pendingEnd = end + 1;
        commit(pending, pendingEnd);
        pending = [];
        continue;
      }
      if (start === 0) break;                   // only a partial line remains
      pendingEnd += start;
      if (pending.length > 0) { commit(pending, pendingEnd); pending = []; }
    }
    if (pending.length > 0) commit(pending, pendingEnd);
    stats.offset = offset;
    return stats;
  } finally {
    closeSync(fd);
  }
}
