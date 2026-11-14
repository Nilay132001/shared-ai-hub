// packages/daemon/src/reconciler.ts — master plan 3.4, spec §8 "missed event": on start and every 30 s, ask each
// adapter for sessions with new activity, read records after the stored offset, and store them with the offset in one
// transaction per batch; then mark quiet sessions idle / interrupted. Records are stored METADATA ONLY (text = NULL):
// content storage waits for M5 policy, taint and redaction (spec §7.2), so nothing here can store unredacted content.
// Gate closed: a 'normal' adapter on a real store root is refused at construction; a 'lab-only' adapter is accepted,
// and each of its sessions is opened only if sessionMeta().cwd is a lab cwd (skipped unopened otherwise).
// The first tick runs unawaited from start(), so the daemon's socket is never held up by a long first sweep.
import type { DatabaseSync } from 'node:sqlite';
import { assertStoreRootAllowed, DEFAULT_LAB_ROOT, historyGateOpen, isLabCwd } from './adapter.ts';
import type { Adapter } from './adapter.ts';
import type { DaemonComponent } from './daemon.ts';
import { tx } from './db.ts';
import type { Logger } from './log.ts';

export interface ReconcilerOptions {
  db: DatabaseSync; adapters: Adapter[]; log: Logger;
  now?: () => number;
  intervalMs?: number;        // default 30 000
  idleAfterMs?: number;       // default 5 min without activity → idle
  interruptAfterMs?: number;  // default 30 min without activity and no end → interrupted (M9.2 refines per app)
  batchLimit?: number;        // records per readRecords call / transaction (default 500)
  maxBatchesPerSession?: number; // per tick (default 20); the rest waits for the next tick
  lookbackMs?: number;        // listSessions overlap between ticks (default 2 × interval)
  canWrite?: () => boolean;
  onWriteError?: (e: unknown) => void;
  storeRootOpts?: { home?: string; gateOpen?: () => boolean };
  labRoot?: string;           // default ~/Developer/aihub-lab
}
export interface TickResult { sessions: number; records: number; idled: number; interrupted: number; skipped: boolean; notLab: number }

export const adapterSource = (app: string, sessionId: string) => `adapter:${app}:${sessionId}`;

export function createReconciler(o: ReconcilerOptions): DaemonComponent & { tick(): Promise<TickResult> } {
  const now = o.now ?? Date.now;
  const intervalMs = o.intervalMs ?? 30_000;
  const idleAfter = o.idleAfterMs ?? 5 * 60_000;
  const interruptAfter = o.interruptAfterMs ?? 30 * 60_000;
  const limit = o.batchLimit ?? 500;
  const maxBatches = o.maxBatchesPerSession ?? 20;
  const lookback = o.lookbackMs ?? 2 * intervalMs;
  const gateOpen = o.storeRootOpts?.gateOpen ?? historyGateOpen;
  const labRoot = o.labRoot ?? DEFAULT_LAB_ROOT;
  for (const a of o.adapters) if ((a.mode ?? 'normal') === 'normal') assertStoreRootAllowed(a.storeRoot, o.storeRootOpts);   // refuse before any read

  const lastListAt = new Map<Adapter, number>();
  const failures = new Map<string, number>();         // consecutive failures per carried session
  const MAX_CARRY_FAILURES = 5;
  const pending = new Map<Adapter, Set<string>>();   // sessions whose backlog hit maxBatchesPerSession; swept again next tick
  let running: Promise<TickResult> | null = null;
  let timer: NodeJS.Timeout | null = null;
  const totals = { ticks: 0, records: 0, errors: 0, notLab: 0, lastTickAt: null as number | null };

  const getOffset = o.db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?');
  const setOffset = o.db.prepare(`INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES (?, NULL, ?, ?)
    ON CONFLICT (source) DO UPDATE SET offset = excluded.offset, updated_at = excluded.updated_at`);
  const insRecord = o.db.prepare(`INSERT OR IGNORE INTO records (app, session_id, record_id, source_offset, at, kind, text, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`);
  const upSession = o.db.prepare(`INSERT INTO sessions (app, session_id, cwd, transcript_path, state, first_seen_at, last_activity_at, ended_at, updated_at)
    VALUES (:app, :sid, :cwd, :tp, :state, :at, :at, :ended, :now)
    ON CONFLICT (app, session_id) DO UPDATE SET
      cwd = coalesce(sessions.cwd, excluded.cwd),
      transcript_path = coalesce(excluded.transcript_path, sessions.transcript_path),
      state = CASE WHEN excluded.ended_at IS NOT NULL THEN 'ended'
                   WHEN excluded.last_activity_at > sessions.last_activity_at THEN 'active' ELSE sessions.state END,
      ended_at = CASE WHEN excluded.ended_at IS NOT NULL THEN excluded.ended_at
                      WHEN excluded.last_activity_at > sessions.last_activity_at THEN NULL ELSE sessions.ended_at END,
      first_seen_at = min(sessions.first_seen_at, excluded.first_seen_at),
      last_activity_at = max(sessions.last_activity_at, excluded.last_activity_at),
      updated_at = excluded.updated_at`);
  const markInterrupted = o.db.prepare(`UPDATE sessions SET state = 'interrupted', updated_at = ?
    WHERE state IN ('active','idle') AND last_activity_at < ?`);
  const markIdle = o.db.prepare(`UPDATE sessions SET state = 'idle', updated_at = ? WHERE state = 'active' AND last_activity_at < ?`);

  async function sweep(a: Adapter, r: TickResult): Promise<void> {
    const t0 = now();
    const since = Math.max(0, (lastListAt.get(a) ?? 0) - lookback);
    const listed = await a.listSessions(lastListAt.has(a) ? since : 0);
    const carry = pending.get(a) ?? new Set<string>();
    pending.set(a, carry);
    const sessions = [...listed.map((l) => ({ ...l, carried: false })),
      ...[...carry].filter((id) => !listed.some((l) => l.sessionId === id)).map((sessionId) => ({ sessionId, updatedAt: 0, carried: true }))];
    for (const s of sessions) {
      const source = adapterSource(a.app, s.sessionId);
      const wasCarried = carry.has(s.sessionId);
      carry.delete(s.sessionId);
      let stage: 'meta' | 'read' = 'meta';
      try {
        const meta = await a.sessionMeta(s.sessionId);
        stage = 'read';
        if (a.mode === 'lab-only' && !gateOpen() && !isLabCwd(meta.cwd, labRoot)) { r.notLab++; continue; }   // never opened
        let offset = (getOffset.get(source) as { offset: number } | undefined)?.offset ?? 0;
        r.sessions++;
        for (let i = 0; i < maxBatches; i++) {
          const batch = await a.readRecords(s.sessionId, offset, limit);
          if (s.carried && i === 0 && batch.records.length === 0) break;   // placeholder updatedAt: nothing new, never upsert it
          const lastAt = batch.records.reduce((m, x) => Math.max(m, x.at), 0);
          const activity = Math.max(lastAt, meta.endedAt ?? 0, batch.records.length === 0 ? s.updatedAt : 0);
          tx(o.db, () => {
            const t = now();
            for (const rec of batch.records) insRecord.run(a.app, s.sessionId, rec.recordId, rec.offset, rec.at, rec.kind, t);
            upSession.run({ app: a.app, sid: s.sessionId, cwd: meta.cwd, tp: meta.transcriptPath, state: meta.endedAt !== null ? 'ended' : 'active',
              at: activity, ended: meta.endedAt, now: t });
            setOffset.run(source, batch.nextOffset, t);
          });
          r.records += batch.records.length;
          offset = batch.nextOffset;
          if (batch.records.length < limit) break;
          if (i === maxBatches - 1) carry.add(s.sessionId);
        }
        failures.delete(source);
      } catch (e) {
        if (wasCarried) {
          if (stage === 'meta') failures.delete(source);               // sessionMeta failed: the session is gone, drop it
          else {
            const n = (failures.get(source) ?? 0) + 1;
            if (n >= MAX_CARRY_FAILURES) { failures.delete(source); o.log.log('warn', 'reconcile dropped carried session after repeated failures', { app: a.app, failures: n }); }
            else { failures.set(source, n); carry.add(s.sessionId); }  // transient: keep the backlog for the next tick
          }
        }
        throw e;
      }
    }
    pending.set(a, carry);
    lastListAt.set(a, t0);
  }

  async function runTick(): Promise<TickResult> {
    const r: TickResult = { sessions: 0, records: 0, idled: 0, interrupted: 0, skipped: false, notLab: 0 };
    if (o.canWrite && !o.canWrite()) return { ...r, skipped: true };
    for (const a of o.adapters) {
      try { await sweep(a, r); } catch (e) {
        totals.errors++;
        o.log.log('error', 'reconcile failed', { app: a.app, error: (e as Error).message });
        o.onWriteError?.(e);
      }
    }
    const t = now();
    try {
      tx(o.db, () => {
        r.interrupted = Number(markInterrupted.run(t, t - interruptAfter).changes);
        r.idled = Number(markIdle.run(t, t - idleAfter).changes);
      });
    } catch (e) { totals.errors++; o.onWriteError?.(e); }
    totals.ticks++;
    totals.records += r.records;
    totals.notLab += r.notLab;
    totals.lastTickAt = t;
    if (r.records + r.idled + r.interrupted > 0) o.log.log('info', 'reconcile', { sessions: r.sessions, records: r.records, idled: r.idled, interrupted: r.interrupted });
    return r;
  }

  const tick = (): Promise<TickResult> => {
    if (running) return running.then(() => ({ sessions: 0, records: 0, idled: 0, interrupted: 0, skipped: true, notLab: 0 }));
    running = runTick()
      .catch((e) => { totals.errors++; o.log.log('error', 'reconcile tick failed', { error: (e as Error).message }); return { sessions: 0, records: 0, idled: 0, interrupted: 0, skipped: true, notLab: 0 }; })
      .finally(() => { running = null; });
    return running;
  };

  return {
    name: 'reconciler',
    tick,
    start() {
      void tick();
      timer = setInterval(() => { void tick(); }, intervalMs);
    },
    async stop() { if (timer) clearInterval(timer); timer = null; if (running) await running; },
    status() { return { ...totals, adapters: o.adapters.map((a) => `${a.app}:${a.mode ?? 'normal'}`), intervalMs }; },
  };
}
