// packages/daemon/src/attribution/watcher-service.ts — wires FsWatchClient → AttributionProcessor and keeps the
// resume state (fswatch_state). Every way a change can go unprocessed sets `rescan_needed` and asks M6 for a capture:
// a must-rescan, a seq gap, a helper restart, a failed batch (git, SQLite, an M6 port, spool ingest lag), a changed
// volume (device UUID), a daemon stop that was not clean, and read-only disk mode. Changes inside such a gap are never
// attributed; M9 freshness reports them as tree-vs-snapshot differences with an unknown source
// (contract m7-attribution.md §1–§3).
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import type { WorktreeId } from '../../../core/src/types.ts';
import { FsWatchClient } from '../fswatch/client.ts';
import type { BatchMessage, ClientRescanReason, FsWatchOptions, WatchingMessage } from '../fswatch/client.ts';
import type { AttributionProcessor } from './processor.ts';
import type { AttributionStore } from './store.ts';

export type ServiceRescanReason = ClientRescanReason | 'batch-failed' | 'device-changed' | 'unclean-stop' | 'no-resume-point' | 'read-only';
export type AttributedListener = (a: AttributionV1, absPath: string | null) => void;

export interface WatcherServiceDeps {
  store: AttributionStore;
  processor: AttributionProcessor;
  notifyFsChange(root: string): void;
  readOnly(): boolean;                      // M3 disk mode `read-only`: nothing written, resume point not advanced
  now?: () => number;
  log?(msg: string, fields: Record<string, unknown>): void;
}

export class WatcherService {
  readonly client: FsWatchClient;
  private readonly d: WatcherServiceDeps;
  private readonly roots = new Map<string, string>();
  private readonly pendingRescan = new Set<string>();   // gaps seen while the DB was read-only
  private readonly listeners: AttributedListener[] = [];
  readonly counters = { batches: 0, attributions: 0, rescans: 0, pausedBatches: 0, failedBatches: 0 };

  constructor(deps: WatcherServiceDeps, clientOpts: FsWatchOptions) {
    this.d = deps;
    this.client = new FsWatchClient({
      onBatch: (m) => this.onBatch(m),
      onRescan: (w, _p, r) => this.flagRescan(w, r),
      onWatching: (m) => this.onWatching(m),
      onError: (m) => deps.log?.('fswatch error', { code: m.code, worktree: m.worktree }),
      log: deps.log,
    }, clientOpts);
  }

  /** Read-only subscription called after each stored attribution (absPath null for secret-pattern paths). Used by
   *  M5's exfil scan (m5-policy §10). A listener that throws is logged and never affects attribution. */
  onAttributed(l: AttributedListener): void { this.listeners.push(l); }

  private now(): number { return (this.d.now ?? Date.now)(); }

  watch(worktree: WorktreeId, root: string): void {
    this.roots.set(worktree, root);
    const prev = this.d.store.getState(worktree);
    const since = prev && prev.root === root ? prev.lastEventId : null;
    const why: ServiceRescanReason | null = since === null ? 'no-resume-point' : !prev!.cleanStop ? 'unclean-stop' : null;
    this.d.store.patchState(worktree, root, { lastEventId: since, lastSeq: 0, cleanStop: false,
      rescanNeeded: (prev?.rescanNeeded ?? false) || why !== null }, this.now());
    if (why !== null) { this.counters.rescans++; this.d.notifyFsChange(root); this.d.log?.('fswatch rescan', { worktree, reason: why }); }
    this.client.watch(worktree, root, since);
  }

  start(): void { this.client.start(); }

  /** Clean stop: the next start may trust the resume point (no `unclean-stop` rescan). */
  async stop(): Promise<void> {
    const tripped = this.client.state === 'tripped';      // nothing observed since the trip: never a clean stop
    await this.client.stop();
    if (this.d.readOnly() || tripped) return;
    this.drainPending();
    for (const [w, root] of this.roots) this.d.store.patchState(w, root, { cleanStop: true }, this.now());
  }

  private async onBatch(m: BatchMessage): Promise<void> {
    const root = this.roots.get(m.worktree);
    if (!root) return;
    if (this.d.readOnly()) {
      this.counters.pausedBatches++; this.pendingRescan.add(m.worktree);
      throw new Error('read-only disk mode: batch not processed');   // the client does not advance the resume point
    }
    this.drainPending();                                            // review I1: persist a refused batch's gap first
    let stored: { attributions: AttributionV1[]; absPaths: (string | null)[] };
    try {
      stored = await this.d.processor.handleBatch(m.worktree, root, m.at, m.changes);
    } catch (e) {
      this.counters.failedBatches++;
      this.flagRescan(m.worktree, 'batch-failed');                  // persisted before the error propagates
      this.d.log?.('fswatch batch failed', { worktree: m.worktree, error: (e as Error).name });
      throw e;
    }
    this.counters.batches++; this.counters.attributions += stored.attributions.length;
    if (m.part === m.parts) this.d.store.patchState(m.worktree, root, { lastEventId: m.eventIdTo, lastSeq: m.seq }, this.now());
    stored.attributions.forEach((a, i) => {
      for (const l of this.listeners) { try { l(a, stored.absPaths[i]); } catch { this.d.log?.('onAttributed listener failed', {}); } }
    });
  }

  private onWatching(m: WatchingMessage): void {
    const root = this.roots.get(m.worktree);
    if (!root || this.d.readOnly()) { if (root) this.pendingRescan.add(m.worktree); return; }
    this.drainPending();
    const prev = this.d.store.getState(m.worktree);
    const changed = prev?.deviceUuid != null && prev.deviceUuid !== m.deviceUuid;
    this.d.store.patchState(m.worktree, root, { deviceUuid: m.deviceUuid }, this.now());
    if (changed) this.flagRescan(m.worktree, 'device-changed');
  }

  private flagRescan(worktree: string, reason: ServiceRescanReason): void {
    const root = this.roots.get(worktree);
    if (!root) return;
    this.counters.rescans++;
    if (this.d.readOnly()) { this.pendingRescan.add(worktree); throw new Error('read-only disk mode: rescan deferred'); }
    this.drainPending();
    this.d.store.patchState(worktree, root, { rescanNeeded: true }, this.now());
    this.d.notifyFsChange(root);
    this.d.log?.('fswatch rescan', { worktree, reason });
  }

  /** M6 calls this after the capture that followed a flagged gap: the snapshot now holds the tree, so the flag clears. */
  rescanDone(worktree: string): void {
    const root = this.roots.get(worktree);
    if (root && !this.d.readOnly()) this.d.store.patchState(worktree, root, { rescanNeeded: false }, this.now());
  }

  /** Stop watching a worktree (idle 24 h): later messages, rescans and state writes for it are ignored. */
  unwatch(worktree: string): void {
    this.client.unwatch(worktree);
    this.roots.delete(worktree);
    this.pendingRescan.delete(worktree);
  }

  /** True while gaps seen in read-only mode are not yet persisted. */
  hasPendingRescan(): boolean { return this.pendingRescan.size > 0; }

  /** Review I1: called before every write once the DB is writable again, so a read-only spell shorter than the
   *  component's poll can never let a later batch advance the resume point past an unflagged gap. */
  private drainPending(): void { if (this.pendingRescan.size > 0 && !this.d.readOnly()) this.afterReadOnly(); }

  /** Call when the disk mode leaves `read-only`: persist the gaps seen meanwhile and ask M6 for a capture. */
  afterReadOnly(): void {
    for (const w of this.pendingRescan) {
      const root = this.roots.get(w);
      if (!root) continue;
      this.d.store.patchState(w, root, { rescanNeeded: true }, this.now());
      this.d.notifyFsChange(root);
    }
    this.pendingRescan.clear();
  }
}
