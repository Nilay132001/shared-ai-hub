// packages/daemon/src/reconciler.ts — master plan 3.4, spec §8 "missed event": on start and every 30 s, ask each
// adapter for sessions with new activity, read records after the stored offset, and store them with the offset in one
// transaction per batch; then mark quiet sessions idle / interrupted. Records are stored METADATA ONLY (text = NULL):
// content storage waits for M5 policy, taint and redaction (spec §7.2), so nothing here can store unredacted content.
// Gate closed: a 'normal' adapter on a real store root is refused at construction; a 'lab-only' adapter is accepted,
// and each of its sessions is opened only if sessionMeta().cwd is a lab cwd (skipped unopened otherwise).
// The first tick runs unawaited from start(), so the daemon's socket is never held up by a long first sweep.
// Sessions are isolated: a failing session (meta, read or write) is counted, retried next tick and dropped after 5
// consecutive failures (until it shows newer activity); it never blocks the adapter's other sessions or lastListAt.
// M5 (Task 5.12), only when `security` is passed: every tick re-reads the per-app gate from the trusted approvals store
// and runs enforceGate first (busy → retried next tick, status `security.purgePending`); a never-ingest session (by id, or
// by import source) and a real-store session of an app whose gate is not open are skipped BEFORE anything is read; an
// adapter with M4's readItems has its items passed through ingestSessionContent (taint, storage decision, redaction,
// retroactive taint, content sinks) instead of the metadata-only insert. Without `security`, M3 behaviour is unchanged.
import type { DatabaseSync } from 'node:sqlite';
import { assertStoreRootAllowed, DEFAULT_LAB_ROOT, historyGateOpen, isLabCwd } from './adapter.ts';
import type { Adapter } from './adapter.ts';
import type { DaemonComponent } from './daemon.ts';
import { tx } from './db.ts';
import type { Logger } from './log.ts';
import type { AdapterItem, HubSessionMeta, ItemBatch } from './adapters/record.ts';
import type { StoreKind } from '../../core/src/security/policy.ts';
// Type-only: the M5 functions arrive through `security` (SecurityState), so the M3 daemon's static import graph does not
// pull in redact.ts and its vendored tree, which the installed copy (launchd.ts) does not carry.
import type { SecurityState } from './security/reconcile.ts';

type ItemReader = { readItems(sessionId: string, fromOffset: number, limit: number): Promise<ItemBatch> };
const hasReadItems = (a: Adapter): a is Adapter & ItemReader => typeof (a as Partial<ItemReader>).readItems === 'function';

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
  security?: SecurityState;   // M5 content path (Task 5.12); absent → M3 metadata-only behaviour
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
  const sec = o.security ?? null;
  const gateOpen = o.storeRootOpts?.gateOpen ?? historyGateOpen;
  const gateOpenFor = (a: Adapter): boolean => (sec ? sec.gateOpen(a.app) : gateOpen());
  const secStatus = { purgePending: false, checkpointPending: false, skippedNeverIngest: 0, skippedGate: 0, contentSessions: 0 };
  const labRoot = o.labRoot ?? DEFAULT_LAB_ROOT;
  for (const a of o.adapters) if ((a.mode ?? 'normal') === 'normal') assertStoreRootAllowed(a.storeRoot, o.storeRootOpts);   // refuse before any read

  const lastListAt = new Map<Adapter, number>();
  // Failure state (failures, dropped) is in memory only: a restart forgets strikes and retries dropped sessions. Any
  // error counts as a strike today, including SQLITE_FULL / read-only; M4 should decide whether disk-full and read-only
  // errors are excluded from the strike count (review m6).
  const failures = new Map<string, number>();         // consecutive failures per session (reset by a success)
  const MAX_SESSION_FAILURES = 5;
  const dropped = new Map<string, number>();          // sessions given up on → their updatedAt then; retried on newer activity
  // Sessions swept again next tick even if not listed: a backlog that hit maxBatchesPerSession (updatedAt unknown →
  // null, a placeholder that must never reach the session upsert) or a failed session (its listed updatedAt, if any).
  const pending = new Map<Adapter, Map<string, number | null>>();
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
    const carry = pending.get(a) ?? new Map<string, number | null>();
    pending.set(a, carry);
    const sessions = [...listed.map((l) => ({ ...l, carried: false })),
      ...[...carry].filter(([id]) => !listed.some((l) => l.sessionId === id))
        .map(([sessionId, at]) => ({ sessionId, updatedAt: at ?? 0, carried: at === null }))];
    for (const s of sessions) {
      const source = adapterSource(a.app, s.sessionId);
      carry.delete(s.sessionId);
      const gaveUpAt = dropped.get(source);
      if (gaveUpAt !== undefined) {
        if (s.updatedAt <= gaveUpAt) continue;                       // dropped and no new activity since: not retried
        dropped.delete(source);
      }
      // Each session is isolated: a failure (meta, read or write) is counted and the session is retried on the next
      // tick; the other sessions of this adapter still run and lastListAt still advances.
      try {
        if (sec && sec.neverIngest(a.app, s.sessionId)) { secStatus.skippedNeverIngest++; failures.delete(source); continue; }   // never opened
        const meta = await a.sessionMeta(s.sessionId);
        if (a.mode === 'lab-only' && !gateOpenFor(a) && !isLabCwd(meta.cwd, labRoot)) { r.notLab++; failures.delete(source); continue; }   // never opened
        let storeKind: StoreKind | null = null;
        if (sec) {
          const hm = meta as Partial<HubSessionMeta>;
          const ext = hm.imported?.externalSessionId ?? null;
          if (ext !== null && sec.never !== null && sec.never.hasImportSource(ext)) { secStatus.skippedNeverIngest++; failures.delete(source); continue; }
          if (hm.access !== undefined && !hm.access.allow) { r.notLab++; failures.delete(source); continue; }   // M4 denied: not read
          // unknown store kind (an adapter without M4 metadata) counts as real: fail closed
          storeKind = hm.storeKind === 'synthetic' ? 'synthetic' : hm.access?.allow && hm.access.reason === 'lab-session' ? 'lab' : 'real';
          if (storeKind === 'real' && !sec.gateOpen(a.app)) { secStatus.skippedGate++; failures.delete(source); continue; }
          if (sec.never === null && storeKind !== 'synthetic') { secStatus.skippedNeverIngest++; failures.delete(source); continue; }
        }
        if (sec && storeKind !== null && hasReadItems(a)) {
          await sweepContent(a, s, source, meta as HubSessionMeta, storeKind, r);
          failures.delete(source);
          continue;
        }
        let offset = (getOffset.get(source) as { offset: number } | undefined)?.offset ?? 0;
        r.sessions++;
        for (let i = 0; i < maxBatches; i++) {
          const batch = await a.readRecords(s.sessionId, offset, limit);
          if (s.carried && batch.records.length === 0) break;   // placeholder updatedAt: nothing new, never upsert it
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
          if (i === maxBatches - 1) carry.set(s.sessionId, null);
        }
        failures.delete(source);
      } catch (e) {
        totals.errors++;
        o.log.log('error', 'reconcile session failed', { app: a.app, error: (e as Error).message });
        try { o.onWriteError?.(e); } catch { /* the error sink must not break the sweep */ }
        const n = (failures.get(source) ?? 0) + 1;
        if (n >= MAX_SESSION_FAILURES) {
          failures.delete(source);
          dropped.set(source, s.updatedAt);
          o.log.log('warn', 'reconcile dropped session after repeated failures', { app: a.app, failures: n });
        } else {
          failures.set(source, n);
          carry.set(s.sessionId, s.carried ? null : s.updatedAt);  // retried next tick, listed or not
        }
      }
    }
    pending.set(a, carry);
    lastListAt.set(a, t0);
  }

  /** M5 content path for one session: readItems → ingestSessionContent (which stores the rows), then the offset. */
  async function sweepContent(a: Adapter & ItemReader, s: { sessionId: string; updatedAt: number; carried: boolean }, source: string,
    meta: HubSessionMeta, store: StoreKind, r: TickResult): Promise<void> {
    const st = sec!;
    let offset = (getOffset.get(source) as { offset: number } | undefined)?.offset ?? 0;
    r.sessions++;
    secStatus.contentSessions++;
    for (let i = 0; i < maxBatches; i++) {
      const batch = await a.readItems(s.sessionId, offset, limit);
      if (s.carried && batch.items.length === 0) break;
      const lastAt = batch.items.reduce((m, x: AdapterItem) => Math.max(m, x.record.at ?? 0), 0);
      const activity = Math.max(lastAt, meta.endedAt ?? 0, batch.items.length === 0 ? s.updatedAt : 0);
      // the session row first (ingestSessionContent records its store kind on it), then the content, then the offset:
      // a crash in between re-reads the batch and INSERT OR IGNORE dedupes it
      tx(o.db, () => {
        upSession.run({ app: a.app, sid: s.sessionId, cwd: meta.cwd, tp: meta.transcriptPath, state: meta.endedAt !== null ? 'ended' : 'active',
          at: activity, ended: meta.endedAt, now: now() });
      });
      const res = st.ingest(o.db, { app: a.app, sessionId: s.sessionId, projectRoot: meta.cwd, store,
        drift: batch.drift.length > 0,
        importedFrom: meta.imported ? { app: meta.imported.from, externalSessionId: meta.imported.externalSessionId } : null,
        items: batch.items.map(st.toTaintInput), spool: st.deps.spool?.(a.app, s.sessionId) ?? [], marker: st.deps.marker?.(a.app, s.sessionId) ?? null,
        hookFlagsWired: st.deps.spool !== undefined && st.deps.marker !== undefined },
      now());
      if (!res.read) throw new Error(`content path refused the session (${res.why})`);   // pre-checked above; never expected
      if (!res.durable) secStatus.checkpointPending = true;
      tx(o.db, () => { setOffset.run(source, batch.nextOffset, now()); });
      r.records += batch.items.length;
      offset = batch.nextOffset;
      if (batch.items.length < limit) break;
      if (i === maxBatches - 1) (pending.get(a) ?? new Map()).set(s.sessionId, null);
    }
  }

  async function runTick(): Promise<TickResult> {
    const r: TickResult = { sessions: 0, records: 0, idled: 0, interrupted: 0, skipped: false, notLab: 0 };
    if (o.canWrite && !o.canWrite()) return { ...r, skipped: true };
    if (sec) {
      sec.refresh();
      if (secStatus.checkpointPending) secStatus.checkpointPending = !sec.checkpointDurable(o.db);
      try {
        const wasPending = secStatus.purgePending;
        const g = sec.enforceGate(o.db);
        // impl review I2: a busy purge already cleared `records`, so enforceGate finds nothing and skips the checkpoint;
        // keep the purge pending until a durable (non-busy) checkpoint has truncated the WAL that still holds the text
        secStatus.purgePending = !g.ok || (wasPending && !sec.checkpointDurable(o.db));
        if (!g.ok) o.log.log('warn', 'gate enforcement incomplete; retried next tick', { error: g.error });
        else if (g.value.purgedApps.length > 0) o.log.log('info', 'gate enforcement purged real-store content', { apps: g.value.purgedApps.join(',') });
      } catch (e) {
        secStatus.purgePending = true;
        totals.errors++;
        o.log.log('error', 'gate enforcement failed', { error: (e as Error).message });
      }
    }
    for (const a of o.adapters) {
      try { await sweep(a, r); } catch (e) {                         // listSessions failed: lastListAt is not advanced
        totals.errors++;
        o.log.log('error', 'reconcile failed', { app: a.app, error: (e as Error).message });
        try { o.onWriteError?.(e); } catch { /* the error sink must not break the tick */ }
      }
    }
    const t = now();
    try {
      tx(o.db, () => {
        r.interrupted = Number(markInterrupted.run(t, t - interruptAfter).changes);
        r.idled = Number(markIdle.run(t, t - idleAfter).changes);
      });
    } catch (e) { totals.errors++; try { o.onWriteError?.(e); } catch { /* ignore */ } }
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
    status() {
      return { ...totals, adapters: o.adapters.map((a) => `${a.app}:${a.mode ?? 'normal'}`), intervalMs,
        ...(sec ? { security: { gate: sec.gate.state, ...secStatus } } : {}) };
    },
  };
}
