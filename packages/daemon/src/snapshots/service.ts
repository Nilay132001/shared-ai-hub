// packages/daemon/src/snapshots/service.ts — the `snapshots` daemon component: follows M3's `events` table (spool
// events already ingested) by `seq`, feeds the scheduler, runs periodic captures, hourly thinning, nightly integrity,
// optional nightly bundle backup, and serves the socket methods of m10-functions v5 §5a (`snapshots.list|report|capture|
// sync`, wrapped by M10 with the caller derived from the m3 v6 `ctx`). Human-only actions live in human.ts (CLI process).
import type { DatabaseSync } from 'node:sqlite';
import { parseTriggerInput } from '../../../core/src/contracts/snapshot.ts';
import type { Result } from '../../../core/src/contracts/snapshot.ts';
import { worktreeId } from '../../../core/src/ids.ts';
import { RpcError } from '../rpc.ts';
import type { RpcContext } from '../rpc.ts';

/** What M10's `wrapComponentMethod` passes as the third argument (m10-functions v5 §5a). Minimal view: M6 reads only
 *  these fields of M10's `CallerIdentity`. */
export interface SnapshotCaller {
  identity: { app: string; proven: boolean; sessionId: string | null };
  callerProject: string | null;      // RepoId of the derived caller project
}
export type SnapshotRpcHandler = (params: Record<string, unknown>, ctx: RpcContext, caller?: SnapshotCaller) => unknown | Promise<unknown>;
/** The socket methods of this component, exactly m10-functions v5 §5a. */
export const SNAPSHOT_SOCKET_METHODS = Object.freeze(['snapshots.list', 'snapshots.report', 'snapshots.capture', 'snapshots.sync'] as const);
import type { SnapshotEngine } from './engine.ts';
import { restoreCompare } from './integrity.ts';
import { createScheduler } from './scheduler.ts';
import type { Scheduler } from './scheduler.ts';
import { repoInfo } from './store.ts';
import { parseSpoolPayload, triggersFromSpool, worktreeRootOf } from './triggers.ts';

export const EVENTS_OFFSET_SOURCE = 'snapshots:events';
export const SYNC_DEADLINE_MS = 1400;     // hook waits ≤ 1500 ms in total (contract §9)

export interface SnapshotServiceOptions {
  engine: SnapshotEngine;
  db: DatabaseSync;
  now?: () => number;
  pollMs?: number; periodicMs?: number; thinMs?: number; integrityMs?: number;
  backupDir?: () => string | null;
  keepBundles?: number;
  /** Enable `snapshots.sync` (risky snapshot-then-allow). It is always registered; until this is true (Nilay's switch)
   *  every call is refused `policy-denied: not-enabled` (m10-functions v5 §5a, contract §9). */
  riskySync?: boolean;
  syncPinsPerDay?: number;
  log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  scheduler?: Scheduler;
}

/** Structural match of M3's DaemonComponent plus the requested `rpc` map (contract §8). */
export interface SnapshotService {
  name: 'snapshots';
  start(): void; stop(): Promise<void>; status(): Record<string, unknown>;
  rpc: Record<string, SnapshotRpcHandler>;
  pollOnce(limit?: number): { events: number; triggers: number; skipped: number };
  scheduler: Scheduler;
}

function unwrap<T>(r: Result<T, string>): T {
  if (r.ok) return r.value;
  throw new RpcError(r.error as never, r.detail);
}
const str = (x: unknown, name: string): string => { if (typeof x !== 'string' || x === '') throw new RpcError('bad-request', `${name} must be a non-empty string`); return x; };

export function createSnapshotService(o: SnapshotServiceOptions): SnapshotService {
  const now = o.now ?? Date.now;
  const engine = o.engine;
  const scheduler = o.scheduler ?? createScheduler({ engine, now });
  const timers: ReturnType<typeof setInterval>[] = [];
  const st = { events: 0, triggers: 0, skipped: 0, lastPollAt: 0, thinned: 0, integrityFailed: 0, backups: 0, backupErrors: 0, orphansDropped: 0 };

  const readOffset = (): number => {
    const r = o.db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(EVENTS_OFFSET_SOURCE) as { offset: number } | undefined;
    return r?.offset ?? 0;
  };
  const writeOffset = (n: number) => o.db.prepare(`INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES (?, NULL, ?, ?)
    ON CONFLICT (source) DO UPDATE SET offset = excluded.offset, updated_at = excluded.updated_at`).run(EVENTS_OFFSET_SOURCE, n, now());

  function pollOnce(limit = 500): { events: number; triggers: number; skipped: number } {
    // m3-interfaces v4 §3: `events` is append-only and `seq` (AUTOINCREMENT) is the consumer cursor
    const rows = o.db.prepare('SELECT seq AS r, payload FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(readOffset(), limit) as { r: number; payload: string }[];
    let triggers = 0; let skipped = 0;
    for (const row of rows) {
      const e = parseSpoolPayload(row.payload);
      const root = e ? worktreeRootOf(e.cwd, e.worktree) : null;
      if (!e || !root) { skipped++; continue; }
      for (const p of triggersFromSpool(e, root)) {
        triggers++;
        if (p.clonePaths.length > 0) scheduler.noteClone(p.trigger, p.clonePaths);
        if (p.trigger.kind === 'pre-agent-edit') continue;        // the pre-edit clone is the pre-image; capture after the edit
        void scheduler.submit(p.trigger, p.pin);
      }
    }
    if (rows.length > 0) writeOffset(rows[rows.length - 1].r);
    st.events += rows.length; st.triggers += triggers; st.skipped += skipped; st.lastPollAt = now();
    return { events: rows.length, triggers, skipped };
  }

  async function nightlyIntegrity(): Promise<void> {
    for (const repoId of engine.allRepoIds()) {
      const r = await engine.fsck(repoId);
      st.integrityFailed += r.failed.length;
      if (!r.ok || r.orphans.length > 0) o.log?.('error', 'snapshot store integrity', { repoId, failed: r.failed.length, orphans: r.orphans.length });
      const rows = engine.list({ repoId, limit: 1_000_000 });
      if (rows.length > 0) {
        const pick = rows[Math.floor(Math.random() * rows.length)];
        const good = await engine.withStore(repoId, async () => restoreCompare(engine.storeDir(repoId), pick));   // review I9
        if (!good) { engine.catalog.setIntegrity(pick.id, 'failed'); st.integrityFailed++; }
      }
      await engine.thin(now(), { full: true });              // nightly full repack (review I4)
      const dir = o.backupDir?.() ?? null;
      if (dir) {
        try { await engine.backup(repoId, dir, o.keepBundles ?? 7); st.backups++; }
        catch (e) { st.backupErrors++; o.log?.('error', 'snapshot bundle backup failed', { repoId, error: (e as Error).message.slice(0, 200) }); }
      }
    }
  }

  /** The caller as M10's `wrapComponentMethod` passes it (m10-functions v5 §5a): identity derived from the m3 v6 `ctx`
   *  (kernel peer credentials), never from params, and the derived caller project (RepoId). A handler called without it
   *  (not wrapped) fails closed: reads → `not-found`, writes → `policy-denied`. */
  const callerOf = (x: unknown): SnapshotCaller | null => {
    const c = x as SnapshotCaller | undefined;
    if (!c || typeof c !== 'object' || !c.identity || typeof c.identity !== 'object') return null;
    return c;
  };
  const projectOrHide = (c: SnapshotCaller | null): string => {
    if (!c || typeof c.callerProject !== 'string' || !/^[0-9a-f]{64}$/.test(c.callerProject)) throw new RpcError('not-found' as never, 'not found');
    return c.callerProject;
  };
  const provenWriter = (c: SnapshotCaller | null): SnapshotCaller => {
    if (!c || !c.identity.proven || c.identity.app === 'unknown-agent') throw new RpcError('policy-denied' as never, 'identity-unproven');
    return c;
  };
  /** A worktree path of the caller's project that the hub has seen (M3 `sessions` or `events`); else `not-found`
   *  (never read). An optional `worktreeId` must match the canonical root. */
  const ownWorktree = (worktreePath: string, project: string, id?: unknown) => {
    let info;
    try { info = repoInfo(worktreePath, engine.o.gitEnv); } catch { throw new RpcError('not-found' as never, 'not found'); }
    const wt = worktreeId(info.worktreePath);
    if (info.repoId !== project) throw new RpcError('not-found' as never, 'not found');
    if (id !== undefined && id !== wt) throw new RpcError('not-found' as never, 'not found');
    const seen = o.db.prepare('SELECT 1 FROM sessions WHERE worktree = ? UNION ALL SELECT 1 FROM events WHERE worktree = ? LIMIT 1').get(wt, wt);
    if (!seen) throw new RpcError('not-found' as never, 'not found');
    return { info, wt };
  };
  /** The session recorded on a row is the caller's BOUND session (M10 `identity.sessionId`), never a claimed one. */
  const boundSession = (c: SnapshotCaller): { app: 'claude' | 'codex' | 'cursor'; sessionId: string } | null =>
    ['claude', 'codex', 'cursor'].includes(c.identity.app) && typeof c.identity.sessionId === 'string' && c.identity.sessionId !== ''
      ? { app: c.identity.app as 'claude' | 'codex' | 'cursor', sessionId: c.identity.sessionId } : null;
  const CLASS_RE = /^[a-z][a-z0-9-]{0,63}$/;

  // Socket surface = m10-functions v5 §5a (single source of truth, enforced by M10's guardComponents / assertHandlerSet).
  // Every method is registered through M10's `wrapComponentMethod`, which calls it as (params, ctx, caller).
  // Restore, pin and unpin are human-only (human.ts, CLI process) and never here.
  const rpc: Record<string, SnapshotRpcHandler> = {
    // agent-read: metadata only, filtered to the caller's project
    'snapshots.list': async (p, _ctx, c0) => {
      const project = projectOrHide(callerOf(c0));
      if (p.repoId !== undefined && p.repoId !== project) throw new RpcError('not-found' as never, 'not found');
      const lim = typeof p.limit === 'number' && Number.isSafeInteger(p.limit) && p.limit > 0 ? Math.min(p.limit, 1000) : 100;
      return engine.list({ repoId: project, worktree: typeof p.worktree === 'string' ? p.worktree : undefined,
        since: typeof p.since === 'number' ? p.since : undefined, limit: lim }).filter((r) => r.repoId === project);
    },
    'snapshots.report': async (p, _ctx, c0) => {
      const project = projectOrHide(callerOf(c0));
      const row = engine.catalog.get(str(p.id, 'id'));
      if (!row || row.repoId !== project) throw new RpcError('not-found' as never, 'not found');    // no existence oracle
      const r = await engine.report(row.id);
      if (!r) throw new RpcError('not-found' as never, 'not found');
      return r;
    },
    // agent-write: proven caller only, attributed to the derived identity; never pins; quota-bounded
    'snapshots.capture': async (p, _ctx, c0) => {
      const received = Date.now();
      const c = provenWriter(callerOf(c0));
      const project = projectOrHide(c);
      const { info, wt } = ownWorktree(str(p.worktreePath, 'worktreePath'), project, p.worktreeId);
      const t = parseTriggerInput({ kind: 'user', at: now(), worktree: wt, worktreePath: info.worktreePath,
        session: boundSession(c), spoolEventId: null, paths: [], cloneRef: null });
      if (!t) throw new RpcError('bad-request', 'bad trigger');
      const v = unwrap(await engine.capture({ trigger: t, pin: null, deadlineMs: null, startedAt: received, agent: true,
        detail: `by:${c.identity.app}` }));
      return { snapshot: v.row.id, unchanged: v.unchanged };
    },
    // hub-internal: always registered; refused for every caller until Nilay approves snapshot-then-allow (contract §9)
    'snapshots.sync': async (p, _ctx, c0) => {
      const received = Date.now();
      if (o.riskySync !== true) throw new RpcError('policy-denied' as never, 'not-enabled');
      const c = provenWriter(callerOf(c0));            // after the switch M10's wrapper also requires the aihub-hook peer exe
      const project = projectOrHide(c);
      const { info, wt } = ownWorktree(str(p.worktreePath, 'worktreePath'), project, str(p.worktreeId, 'worktreeId'));
      const cls = str(p.class, 'class');
      if (!CLASS_RE.test(cls)) throw new RpcError('bad-request', 'bad class');
      if (engine.syncPinsToday(info.repoId) >= (o.syncPinsPerDay ?? 50)) throw new RpcError('quota' as never, 'daily risky-sync pin cap reached');
      const t = parseTriggerInput({ kind: 'risky-sync', at: now(), worktree: wt, worktreePath: info.worktreePath,
        session: boundSession(c), spoolEventId: null, paths: [], cloneRef: null });
      if (!t) throw new RpcError('bad-request', 'bad trigger');
      const v = unwrap(await engine.capture({ trigger: t, pin: { reason: 'pre-risky-command', task: null }, deadlineMs: SYNC_DEADLINE_MS,
        startedAt: received, agent: true, detail: `risky:${cls}` }));
      return { snapshot: v.row.id, unchanged: v.unchanged, durationMs: v.durationMs };
    },
  };

  return {
    name: 'snapshots', rpc, pollOnce, scheduler,
    start() {
      timers.push(setInterval(() => { try { pollOnce(); } catch (e) { o.log?.('error', 'snapshot poll failed', { error: (e as Error).message.slice(0, 200) }); } }, o.pollMs ?? 1000));
      timers.push(setInterval(() => { void scheduler.tick(); }, o.periodicMs ?? 60_000));
      timers.push(setInterval(() => { void engine.thin().then((r) => { st.thinned += r.dropped; st.orphansDropped += r.orphans; }); }, o.thinMs ?? 3_600_000));
      timers.push(setInterval(() => { void nightlyIntegrity(); }, o.integrityMs ?? 24 * 3_600_000));
      for (const t of timers) t.unref();
    },
    async stop() { for (const t of timers) clearInterval(t); },
    status: () => ({ ...st, offset: readOffset(), quotaPct: engine.quotaUsage(), scheduler: scheduler.stats() }),
  };
}
