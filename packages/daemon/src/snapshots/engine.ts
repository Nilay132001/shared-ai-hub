// packages/daemon/src/snapshots/engine.ts — the snapshot engine (contract m6-snapshots.md §4): capture with deadlines,
// disk modes and quotas, catalog, pins, retention thinning, integrity, restore. One capture at a time per store.
import type { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { err, ok } from '../../../core/src/contracts/snapshot.ts';
import type {
  CoverageReportV1, PinInput, PinReason, Result, SnapshotRow, TriggerInput,
} from '../../../core/src/contracts/snapshot.ts';
import { MAX_STORED_BYTES, parseCoverageReport } from '../../../core/src/contracts/snapshot.ts';
import { ulid } from '../../../core/src/ids.ts';
import { Catalog } from './catalog.ts';
import { DeadlineError, QuotaExceededError, treeMap, verifyTree, writeSnapshot } from './capture.ts';
import type { StatCache } from './capture.ts';
import { GitError } from './git.ts';
import { DAY, NORMAL_SCHEDULE, PIN_GRACE_MS, THIN_SCHEDULE, pinActive, planRetention } from './retention.ts';
import type { TaskState } from './retention.ts';
import { secretMatcher } from './secret-match.ts';
import { StoreRefusedError, ensureStore, repoInfo, storeGit, storePath } from './store.ts';
import { fsckStore, verifySnapshot } from './integrity.ts';
import { LockTimeoutError, acquireStoreLock, storeLockFile } from './lock.ts';
import { previewRestore, applyRestore } from './restore.ts';
import { backupStore, exportCatalog, readCatalogExport, storeFromBundle } from './bundle.ts';
import type { RestorePreview, RestoreResult, RestoreTarget } from './restore.ts';
import { applyCloneRestore, previewClone, pruneClones } from './clones.ts';
import type { ClonePreview } from './clones.ts';

export type DiskMode = 'normal' | 'thin' | 'pinned-only' | 'read-only';
export type CaptureError = 'timeout' | 'degraded-paused' | 'pinned-only' | 'quota' | 'worktree-missing' | 'not-a-repo'
  | 'git-failed' | 'store-refused' | 'policy-invalid';
export interface CaptureResult { row: SnapshotRow; report: CoverageReportV1; unchanged: boolean; durationMs: number }
export interface CaptureRequest {
  trigger: TriggerInput; pin: PinInput | null; deadlineMs: number | null; clonedPaths?: string[];
  /** Wall-clock start of the deadline (e.g. RPC receipt); default: now (review I3). */
  startedAt?: number;
  /** Agent-originated (socket): quota-bounded even when pinned (review I5). */
  agent?: boolean;
  /** Free-form detail kept on the row, e.g. `risky:git-reset-hard` (review I6). */
  detail?: string | null;
}
export class PolicyInvalidError extends Error {}

export const DEFAULT_QUOTA_REPO_BYTES = 5 * 1024 ** 3;
export const DEFAULT_QUOTA_TOTAL_BYTES = 20 * 1024 ** 3;

export interface EngineOptions {
  db: DatabaseSync;
  snapshotsDir: string;
  hubHome: string;
  now?: () => number;
  diskMode?: () => DiskMode;
  secretPatterns?: () => readonly string[];
  gitEnv?: Record<string, string>;            // extra env for source-repo git commands (tests pin global config)
  quotaRepoBytes?: number;
  quotaTotalBytes?: number;
  maxStoredBytes?: number;
  tasks?: (id: string) => TaskState | undefined;
  bytesOf?: (dir: string) => number;          // store size source (tests inject); default: `git count-objects -v`
  log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  afterRead?: (rel: string) => void;          // test hook
  beforeThinRemove?: (repoId: string) => void;   // test hook (pin vs thinning race, review I1)
}

/** Store size without walking every object file (review I4): loose + packed + garbage, from `git count-objects -v`. */
export function storeBytesOf(dir: string): number {
  if (!existsSync(dir)) return 0;
  const kv = new Map(storeGit(dir, ['count-objects', '-v']).toString('utf8').trim().split('\n').map((l) => l.split(': ') as [string, string]));
  return (Number(kv.get('size') ?? 0) + Number(kv.get('size-pack') ?? 0) + Number(kv.get('size-garbage') ?? 0)) * 1024;
}

export const ORPHAN_GRACE_MS = 10 * 60_000;

/** Absolute path (possibly via a symlinked prefix such as /var → /private/var) → worktree-relative; relative kept. */
function relToRoot(p: string, root: string): string {
  if (!p.startsWith('/')) return p;
  let abs = p;
  try { abs = join(realpathSync.native(dirname(p)), basename(p)); } catch { /* keep as given */ }
  return abs.startsWith(root + '/') ? abs.slice(root.length + 1) : p;
}

const worktreeIdOf = (canonicalRoot: string) => createHash('sha256').update(canonicalRoot, 'utf8').digest('hex');

export class SnapshotEngine {
  readonly catalog: Catalog;
  private readonly now: () => number;
  private readonly caches = new Map<string, StatCache>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly sizes = new Map<string, number>();
  readonly previews = new Map<string, { preview: RestorePreview; worktreePath: string }>();
  readonly clonePreviews = new Map<string, { preview: ClonePreview; paths: string[] | undefined }>();
  /** `ref reason` pairs already logged by pruneClones (log once). */
  readonly cloneKeepLogged = new Set<string>();

  readonly o: EngineOptions;
  constructor(o: EngineOptions) {
    this.o = o;
    this.catalog = new Catalog(o.db);
    this.now = o.now ?? Date.now;
  }

  get time(): number { return this.now(); }
  log(level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>): void { this.o.log?.(level, msg, fields); }

  /** Serialise work per store (captures, thinning, gc, restore): in this process by a promise chain, across processes
   *  (aihubd vs the `aihub` CLI running a human-only action) by the store lock file. */
  withStore<T>(repoId: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = async () => {
      const lock = await acquireStoreLock(storeLockFile(this.storeDir(repoId)), { signal });
      try { return await fn(); } finally { lock.release(); }
    };
    const prev = this.locks.get(repoId) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.locks.set(repoId, next.catch(() => undefined));
    return next;
  }

  storeDir(repoId: string): string { return storePath(this.o.snapshotsDir, repoId); }

  /** Every repo with catalog rows or a store directory (a store whose rows are all gone still holds orphans/bytes). */
  allRepoIds(): string[] {
    const ids = new Set(this.catalog.repoIds());
    try { for (const f of readdirSync(this.o.snapshotsDir)) { const m = /^([0-9a-f]{64})\.git$/.exec(f); if (m) ids.add(m[1]); } } catch { /* none yet */ }
    return [...ids].sort();
  }

  private storeBytes(repoId: string): number {
    const v = this.sizes.get(repoId);
    if (v !== undefined) return v;
    const n = (this.o.bytesOf ?? storeBytesOf)(this.storeDir(repoId));
    this.sizes.set(repoId, n);
    return n;
  }

  /** Forget cached store sizes (after an external change; tests). */
  refreshUsage(): void { this.sizes.clear(); }

  /** Percent of the tighter quota in use (M3 disk monitor `quotaUsage`). */
  quotaUsage(): number {
    let total = 0;
    let worst = 0;
    for (const id of this.allRepoIds()) {
      const b = this.storeBytes(id);
      total += b;
      worst = Math.max(worst, (b / (this.o.quotaRepoBytes ?? DEFAULT_QUOTA_REPO_BYTES)) * 100);
    }
    return Math.max(worst, (total / (this.o.quotaTotalBytes ?? DEFAULT_QUOTA_TOTAL_BYTES)) * 100);
  }

  private repoQuotaPct(repoId: string): number {
    return Math.max((this.storeBytes(repoId) / (this.o.quotaRepoBytes ?? DEFAULT_QUOTA_REPO_BYTES)) * 100, this.quotaUsage());
  }

  private quotaFits(repoId: string, addBytes: number): boolean {
    const repoMax = this.o.quotaRepoBytes ?? DEFAULT_QUOTA_REPO_BYTES;
    const totalMax = this.o.quotaTotalBytes ?? DEFAULT_QUOTA_TOTAL_BYTES;
    let total = 0;
    for (const id of new Set([...this.allRepoIds(), repoId])) total += this.storeBytes(id);
    return this.storeBytes(repoId) + addBytes < repoMax && total + addBytes < totalMax;
  }

  async capture(req: CaptureRequest): Promise<Result<CaptureResult, CaptureError>> {
    const t0 = this.now();
    const started = req.startedAt ?? Date.now();
    const deadlineAt = req.deadlineMs === null ? null : started + req.deadlineMs;
    const late = () => deadlineAt !== null && Date.now() > deadlineAt;
    const mode = this.o.diskMode?.() ?? 'normal';
    if (mode === 'read-only') return err('degraded-paused', 'disk mode read-only: captures paused');
    if (mode === 'pinned-only' && !req.pin) return err('pinned-only', 'disk mode pinned-only: unpinned capture skipped');
    let patterns: readonly string[];
    try { patterns = this.o.secretPatterns?.() ?? []; }
    catch (e) {                         // fail closed: never fall back silently to the floor list (review C2)
      this.log('error', 'secret patterns unavailable; capture refused', { error: (e as Error).message.slice(0, 200) });
      return err('policy-invalid', 'policy secretPatterns unreadable or invalid');
    }
    let info;
    try { info = repoInfo(req.trigger.worktreePath, this.o.gitEnv); }
    catch (e) {
      try { realpathSync.native(req.trigger.worktreePath); } catch { return err('worktree-missing', 'worktree path does not exist'); }
      return err('not-a-repo', e instanceof GitError ? 'not a git worktree' : String((e as Error).message).slice(0, 200));
    }
    const quotaBounded = !req.pin || req.agent === true;
    if (quotaBounded && this.repoQuotaPct(info.repoId) >= 100) return err('quota', 'snapshot quota reached');
    if (late()) return err('timeout', `deadline of ${req.deadlineMs} ms passed before the capture started`);
    const ac = new AbortController();
    const timer = deadlineAt !== null ? setTimeout(() => ac.abort(), Math.max(0, deadlineAt - Date.now())) : null;
    try {
      return await this.withStore(info.repoId, async () => {
        if (ac.signal.aborted || late()) return err('timeout', 'deadline passed before the store was free');
        let storeDir: string;
        try { storeDir = ensureStore(this.o.snapshotsDir, info.repoId); }
        catch (e) { return err(e instanceof StoreRefusedError ? 'store-refused' : 'git-failed', (e as Error).message.slice(0, 200)); }
        const worktree = worktreeIdOf(info.worktreePath);
        if (worktree !== req.trigger.worktree) this.log('warn', 'trigger worktree id differs from the canonical root; using the root', { worktree });
        const { row: prevRow, tree: prevTree } = this.newestReadable(storeDir, worktree);   // review I2
        const cache = this.caches.get(worktree) ?? new Map();
        this.caches.set(worktree, cache);
        const staged = new Map(cache);
        const id = ulid(this.now());
        const at = this.now();
        let w;
        try {
          w = await writeSnapshot({ worktreePath: info.worktreePath, storeDir, secret: secretMatcher(patterns),
            gitEnv: this.o.gitEnv ?? {}, cache, staged, prev: prevTree ? { paths: prevTree } : null, now: this.now,
            maxStoredBytes: this.o.maxStoredBytes ?? MAX_STORED_BYTES, signal: ac.signal, deadlineAt,
            hashTooLarge: deadlineAt === null, afterRead: this.o.afterRead,
            quotaCheck: quotaBounded ? (est) => this.quotaFits(info.repoId, est) : undefined,
            clonedPaths: req.clonedPaths ? new Set(req.clonedPaths.map((p) => relToRoot(p, info.worktreePath))) : null,
          }, id, worktree, req.trigger.kind, at);
        } catch (e) {
          if (e instanceof QuotaExceededError) return err('quota', e.message);
          if (e instanceof DeadlineError || ac.signal.aborted || late()) return err('timeout', `capture exceeded ${req.deadlineMs} ms`);
          return err('git-failed', (e as Error).message.slice(0, 200));
        }
        const refs = [`refs/snap/${worktree}/${id}`, `refs/snap-report/${worktree}/${id}`];
        if (late()) { this.dropRefs(storeDir, refs); return err('timeout', `capture exceeded ${req.deadlineMs} ms`); }
        if (!verifyTree(storeDir, w.write.commit, w.scan.stored)) {
          this.dropRefs(storeDir, refs);
          return err('git-failed', 'verify on write failed: stored tree differs from the scan');
        }
        this.caches.set(worktree, staged);                   // stat cache only from verified writes (review M12)
        this.sizes.delete(info.repoId);
        const pinRows = req.pin ? [{ reason: req.pin.reason, task: req.pin.task, until: null }] : [];
        if (prevRow && prevRow.tree === w.write.tree) {       // identical content: keep one row, add the pin to it
          this.dropRefs(storeDir, refs);
          if (req.pin) this.catalog.pin(prevRow.id, req.pin.reason, req.pin.task, at);
          return ok({ row: this.catalog.get(prevRow.id)!, report: (await this.report(prevRow.id)) ?? w.report, unchanged: true, durationMs: this.now() - t0 });
        }
        const row: SnapshotRow = { v: 1, id, repoId: info.repoId, worktree, worktreePath: info.worktreePath, ref: refs[0],
          commit: w.write.commit, tree: w.write.tree, reportRef: refs[1], capturedAt: at, trigger: req.trigger.kind,
          session: req.trigger.session, spoolEventId: req.trigger.spoolEventId, head: info.head, branch: info.branch,
          counts: w.report.counts, status: w.report.counts.partial > 0 ? 'partial' : 'ok', integrity: 'ok', pins: pinRows,
          detail: req.detail ?? null };
        this.catalog.insert(row, at);
        return ok({ row: this.catalog.get(id)!, report: w.report, unchanged: false, durationMs: this.now() - t0 });
      }, ac.signal);
    } catch (e) {
      if (e instanceof LockTimeoutError) return err('timeout', 'store locked by another process (restore or maintenance in progress)');
      throw e;
    } finally { if (timer) clearTimeout(timer); }
  }

  /** The newest snapshot of a worktree whose tree can still be read; unreadable ones are marked `failed` and skipped,
   *  so one corrupt or missing object never stops later captures (review I2). */
  private newestReadable(storeDir: string, worktree: string): { row: SnapshotRow | null; tree: Map<string, string> | null } {
    for (const r of this.catalog.list({ worktree, limit: 20 })) {
      if (r.integrity === 'failed') continue;
      try { return { row: r, tree: treeMap(storeDir, r.commit) }; }
      catch (e) {
        this.catalog.setIntegrity(r.id, 'failed');
        this.log('error', 'snapshot unreadable; marked failed', { id: r.id, error: (e as Error).message.slice(0, 200) });
      }
    }
    return { row: null, tree: null };
  }

  private dropRefs(storeDir: string, refs: string[]): void {
    storeGit(storeDir, ['update-ref', '--stdin'], refs.map((r) => `delete ${r}\n`).join(''));
  }

  /** M7 revert detection: the blob id of one path in every snapshot of a worktree, oldest first (null = absent or not
   *  stored). Read-only `git ls-tree`; synchronous, so it never interleaves with a gc in this process. */
  blobsOf(worktree: string, relPath: string): { snapshot: string; capturedAt: number; blob: string | null }[] {
    const rows = this.catalog.list({ worktree, limit: 1_000_000 }).reverse();
    return rows.map((r) => {
      let blob: string | null = null;
      try {
        const out = storeGit(this.storeDir(r.repoId), ['ls-tree', '-z', '--full-tree', r.commit, '--', relPath]).toString('utf8');
        if (out) { const meta = out.slice(0, out.indexOf('\t')).split(' '); if (meta[1] === 'blob') blob = meta[2]; }
      } catch { blob = null; }
      return { snapshot: r.id, capturedAt: r.capturedAt, blob };
    });
  }

  /** M7: the snapshot a `files` restore is writing (or wrote < RESTORE_MARK_MS ago) to this path, else null. The marks
   *  live in the catalog because restores run in the `aihub` CLI process, not in aihubd. */
  pendingRestore(worktree: string, relPath: string): string | null {
    return this.catalog.restoreMark(worktree, relPath, this.now());
  }

  list(q: { worktree?: string; repoId?: string; since?: number; limit?: number } = {}): SnapshotRow[] { return this.catalog.list(q); }

  async report(id: string): Promise<CoverageReportV1 | null> {
    const row = this.catalog.get(id);
    if (!row) return null;
    try {
      const raw = storeGit(this.storeDir(row.repoId), ['cat-file', 'blob', `${row.reportRef}:report.json`]).toString('utf8');
      return parseCoverageReport(JSON.parse(raw));
    } catch { return null; }
  }

  pin(id: string, p: PinInput): Result<SnapshotRow, 'not-found'> {
    return this.catalog.pin(id, p.reason, p.task, this.now()) ? ok(this.catalog.get(id)!) : err('not-found', 'no such snapshot');
  }

  unpin(id: string, reason: PinReason, task: string | null): Result<SnapshotRow, 'not-found'> {
    return this.catalog.unpin(id, reason, task) ? ok(this.catalog.get(id)!) : err('not-found', 'no such snapshot');
  }

  releaseTaskPins(task: string, closedAt: number): number { return this.catalog.releaseTaskPins(task, closedAt + PIN_GRACE_MS); }

  /** Refs under refs/snap* with no catalog row, older than ORPHAN_GRACE_MS (a crash between fast-import and the
   *  catalog insert). Listed by fsck, dropped by thin (review I11). */
  orphanRefs(repoId: string, now: number = this.now()): string[] {
    const dir = this.storeDir(repoId);
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    const lines = storeGit(dir, ['for-each-ref', '--format=%(refname) %(committerdate:unix)', 'refs/snap/', 'refs/snap-report/']).toString('utf8').trim();
    for (const line of lines ? lines.split('\n') : []) {
      const [ref, sec] = line.split(' ');
      const id = ref.slice(ref.lastIndexOf('/') + 1);
      if (!this.catalog.get(id) && now - Number(sec) * 1000 > ORPHAN_GRACE_MS) out.push(ref);
    }
    return out;
  }

  /** Retention thinning (spec §5); thin schedule in disk mode `thin`. Never drops a snapshot with an active pin: the
   *  plan is re-checked inside the delete transaction (review I1). Maintenance is incremental (geometric repack + prune
   *  of unreachable loose objects); `full: true` (nightly) repacks everything (review I4). */
  async thin(now: number = this.now(), o: { full?: boolean } = {}): Promise<{ dropped: number; kept: number; orphans: number }> {
    const schedule = (this.o.diskMode?.() ?? 'normal') === 'thin' ? THIN_SCHEDULE : NORMAL_SCHEDULE;
    let dropped = 0;
    let kept = 0;
    let orphans = 0;
    this.catalog.dropExpiredMarks(now);
    for (const repoId of this.allRepoIds()) {
      await this.withStore(repoId, async () => {
        const plan = planRetention(this.catalog.retentionRows(repoId), now, schedule, this.o.tasks);
        this.o.beforeThinRemove?.(repoId);
        const dir = this.storeDir(repoId);
        const removed = plan.drop.length === 0 ? [] : this.catalog.removeIfUnpinned(plan.drop, (p) => pinActive(p, now, this.o.tasks));
        kept += plan.keep.length + (plan.drop.length - removed.length);
        const refs = removed.flatMap((r) => [r.ref, r.reportRef]);
        const orphanList = this.orphanRefs(repoId, now).filter((r) => !refs.includes(r));
        if (refs.length + orphanList.length > 0) this.dropRefs(dir, [...refs, ...orphanList]);
        if (refs.length + orphanList.length > 0 || o.full) {
          if (o.full) storeGit(dir, ['repack', '-a', '-d', '-q']);
          else storeGit(dir, ['repack', '-d', '-q', '--geometric=2']);
          storeGit(dir, ['prune', '--expire=now']);
          for (const c of this.caches.values()) c.clear();      // cached blob ids may have been pruned
          this.sizes.delete(repoId);
        }
        dropped += removed.length;
        orphans += orphanList.length;
      });
    }
    try { await this.pruneClones({ now }); }
    catch (e) { this.log('error', 'clone retention failed', { error: (e as Error).message.slice(0, 200) }); }
    return { dropped, kept, orphans };
  }

  async verify(id: string): Promise<'ok' | 'failed'> {
    const row = this.catalog.get(id);
    if (!row) return 'failed';
    const v = await this.withStore(row.repoId, async () => verifySnapshot(this.storeDir(row.repoId), row));
    this.catalog.setIntegrity(id, v);
    return v;
  }

  /** git fsck, then every snapshot; each unique blob is re-hashed once, and the store lock is released between
   *  snapshots so captures interleave (review I4). */
  async fsck(repoId: string): Promise<{ ok: boolean; failed: string[]; orphans: string[] }> {
    const ok0 = await this.withStore(repoId, async () => fsckStore(this.storeDir(repoId)));
    const failed: string[] = [];
    const seen = new Set<string>();
    for (const r of this.catalog.list({ repoId, limit: 1_000_000 })) {
      const v = await this.withStore(repoId, async () => verifySnapshot(this.storeDir(repoId), r, seen));
      this.catalog.setIntegrity(r.id, v);
      if (v === 'failed') failed.push(r.id);
    }
    const orphans = this.orphanRefs(repoId);
    return { ok: ok0 && failed.length === 0, failed, orphans };
  }

  /** Nightly bundle backup under the store lock (review I7): catalog export into the store, bundle, verify, keep N. */
  async backup(repoId: string, destDir: string, keep = 7): Promise<string> {
    return this.withStore(repoId, async () => {
      const dir = this.storeDir(repoId);
      exportCatalog(dir, repoId, this.catalog.list({ repoId, limit: 1_000_000 }), this.now());
      return backupStore(dir, destDir, repoId, this.now(), keep);
    });
  }

  /** Disaster recovery (fresh hub home): rebuild the store of `repoId` from a bundle and import its catalog rows.
   *  Rows already present are kept. Returns the number of rows imported. */
  async importBundle(bundle: string, repoId: string): Promise<number> {
    return this.withStore(repoId, async () => {
      const dir = this.storeDir(repoId);
      if (!existsSync(dir)) storeFromBundle(bundle, dir);
      const exp = readCatalogExport(dir);
      if (!exp || exp.repoId !== repoId) throw new Error('bundle has no catalog export for this repo');
      let n = 0;
      for (const r of exp.rows) { if (!this.catalog.get(r.id)) { this.catalog.insert({ ...r, integrity: 'unverified' }, this.now()); n++; } }
      return n;
    });
  }

  /** Pins taken through the agent-reachable `snapshots.sync` in the last 24 h for one repo (review I5). */
  syncPinsToday(repoId: string): number { return this.catalog.pinsSince(repoId, 'pre-risky-command', this.now() - DAY); }

  preview(req: { snapshot: string; target: RestoreTarget }) { return previewRestore(this, req); }
  restore(req: { previewToken: string }): Promise<Result<RestoreResult, 'preview-stale' | 'not-found' | 'io-error' | 'target-exists' | 'git-failed'>> {
    return applyRestore(this, req);
  }
  /** Human-only (human.ts): restore from an M2 pre-edit clone (Nilay Q8). */
  previewClone(req: { cloneRef: string; worktreePath: string; paths?: string[] }) { return previewClone(this, req); }
  restoreClone(req: { previewToken: string }) { return applyCloneRestore(this, req); }
  /** `clones/` retention (gap I8); also run at the end of every thin. */
  pruneClones(o: { now: number }) { return pruneClones(this, o); }
}

export { DAY };
