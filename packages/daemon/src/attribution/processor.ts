// packages/daemon/src/attribution/processor.ts — turn one helper batch into AttributionV1 rows (contract
// m7-attribution.md §2–§4): wait until M3 has ingested the spool up to the batch, drop gitignored paths and
// directories, collect git-meta paths for M9, hash files (never secret-pattern files; a per-batch byte budget), match
// against spool tool calls, detect reverts and conflicts, persist the whole batch in ONE transaction.
// Hashes are "as of processing": a backlog can see later content than the write that FSEvents reported.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { AttributionV1, ChangeKind } from '../../../core/src/contracts/attribution.ts';
import type { FsChange } from '../../../core/src/contracts/fswatch.ts';
import { ulid } from '../../../core/src/ids.ts';
import type { Ulid, WorktreeId } from '../../../core/src/types.ts';
import { DEFAULT_CONFLICT_WINDOW_MS, detectConflict } from './conflict.ts';
import { matchChange } from './engine.ts';
import { fileState } from './hash.ts';
import type { PathVersion } from './revert.ts';
import { detectRevert } from './revert.ts';
import type { AttributionStore } from './store.ts';
import { buildToolCalls, WINDOW } from './tool-calls.ts';
import type { BaseToolClassifier, SpoolEventView } from './tool-calls.ts';

export interface ProcessorPorts {
  /** Spool tool events of this worktree with `at` in [from, to] (bound to `SpoolWindow`: M3 `events` read by `seq`). */
  spoolEvents(worktree: string, from: number, to: number): SpoolEventView[];
  /** True when M3's ingest has consumed every spool line written up to `at` (status `ingest.lastPassAt ≥ at` and
   *  `lagBytes == 0`). Attribution never runs ahead of the spool. */
  spoolCaughtUp(at: number): boolean;
  /** M6 tool → class table (edit / shell / none). */
  toolClass: BaseToolClassifier;
  /** Subset of worktree-relative paths that git ignores (`git check-ignore`). */
  ignored(root: string, relPaths: string[]): Promise<Set<string>>;
  /** M2/M5 secret-pattern matcher on a canonical absolute path. */
  isSecret(absPath: string): boolean;
  /** M6 `blobsOf`: versions of a path in snapshots, oldest first. */
  snapshotVersions(worktree: string, relPath: string): PathVersion[];
  /** M6 `pendingRestore`: the snapshot id while a CLI restore mark for this path is valid, else null. */
  pendingRestore(worktree: string, relPath: string): string | null;
  /** M6 `notifyFsChange(worktreePath)` (fsevents-debounce trigger). */
  notifyFsChange(root: string): void;
}
export interface ProcessorOptions {
  maxHashBytes: number;                 // per file (policy staleMaxBytes)
  maxHashBytesPerBatch?: number;        // default 256 MiB; files beyond the budget are recorded without a hash
  conflictWindowMs?: number; historyMs?: number;
  ingestWaitMs?: number;                // default 10 000: longest wait for the spool to catch up
  ingestPollMs?: number;                // default 100
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  newId?: (at: number) => Ulid;
}
export interface BatchResult {
  attributions: AttributionV1[]; absPaths: (string | null)[];   // absPaths[i] null for secret-pattern paths
  gitMeta: string[]; ignored: number; skipped: number; unhashedOverBudget: number;
}

/** The spool did not catch up in time: nothing of the batch is stored; the caller flags a rescan. */
export class IngestLagError extends Error {}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export class AttributionProcessor {
  private readonly store: AttributionStore;
  private readonly ports: ProcessorPorts;
  private readonly opts: ProcessorOptions;
  constructor(store: AttributionStore, ports: ProcessorPorts, opts: ProcessorOptions) { this.store = store; this.ports = ports; this.opts = opts; }

  private async waitForSpool(until: number): Promise<void> {
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const now = this.opts.now ?? Date.now;
    const deadline = now() + (this.opts.ingestWaitMs ?? 10_000);
    while (!this.ports.spoolCaughtUp(until)) {
      if (now() >= deadline) throw new IngestLagError('spool ingest did not catch up');
      await sleep(this.opts.ingestPollMs ?? 100);
    }
  }

  async handleBatch(worktree: WorktreeId, root: string, at: number, changes: readonly FsChange[]): Promise<BatchResult> {
    const gitMeta = changes.filter((c) => c.flags.includes('git-meta')).map((c) => c.path);
    const work = changes.filter((c) => !c.flags.includes('git-meta'));
    const empty = { attributions: [], absPaths: [], gitMeta, ignored: 0, skipped: 0, unhashedOverBudget: 0 };
    if (work.length === 0) return empty;
    this.ports.notifyFsChange(root);
    await this.waitForSpool(at);
    const ign = await this.ports.ignored(root, work.map((c) => c.path));
    const calls = buildToolCalls(this.ports.spoolEvents(worktree, at - WINDOW.openShellMs - WINDOW.slackMs, at + WINDOW.slackMs), this.ports.toolClass);

    // Everything below is synchronous and lands in one transaction.
    const kept = work.filter((c) => !ign.has(c.path));
    const pathOf = new Map<string, { abs: string; secret: boolean; path: string }>();
    for (const c of kept) {
      const abs = join(root, c.path), secret = this.ports.isSecret(abs);
      pathOf.set(c.path, { abs, secret, path: secret ? `secret:${sha256(abs)}` : c.path });
    }
    const history = this.store.historyMany(worktree, [...pathOf.values()].map((p) => p.path), at - (this.opts.historyMs ?? 30 * 24 * 3_600_000));
    const out: AttributionV1[] = [], absPaths: (string | null)[] = [];
    let skipped = 0, budget = this.opts.maxHashBytesPerBatch ?? 256 * 1024 * 1024, unhashed = 0;
    this.store.transaction(() => {
      for (const c of kept) {
        const { abs, secret, path } = pathOf.get(c.path)!;
        const st = fileState(abs, { maxBytes: Math.min(this.opts.maxHashBytes, Math.max(budget, -1)), secret });
        if (st.kind === 'dir' || (st.kind !== 'missing' && c.flags.includes('is-dir'))) { skipped++; continue; }
        if (st.kind === 'file' && !secret) {
          if (st.sha256 !== null) budget -= st.size;
          else if (st.size <= this.opts.maxHashBytes) unhashed++;          // only the batch budget prevented the hash
        }
        const change: ChangeKind = st.kind === 'missing' ? 'removed'
          : c.flags.includes('renamed') ? 'renamed' : c.flags.includes('created') ? 'created' : 'modified';
        const hashes = st.kind === 'file' && !secret ? { sha: st.sha256, blob: st.blob } : { sha: null, blob: null };
        const m = matchChange({ worktree, at, absPath: abs, secretRef: secret ? path : null,
          restoreSnapshot: secret ? null : this.ports.pendingRestore(worktree, c.path) }, calls);
        const prior = history.get(path) ?? [];
        const versions: PathVersion[] = [
          ...(secret ? [] : this.ports.snapshotVersions(worktree, c.path)),
          ...prior.map((p) => ({ at: p.at, blob: p.blob, snapshot: null, snapshotAt: null, source: p.source })),
        ];
        const revertOf = detectRevert({ at, blob: hashes.blob, source: m.source }, versions);
        const conflict = detectConflict({ at, source: m.source }, prior, this.opts.conflictWindowMs ?? DEFAULT_CONFLICT_WINDOW_MS);
        const a: AttributionV1 = {
          v: 1, id: (this.opts.newId ?? ulid)(at), worktree, path, at, change,
          contentSha256: change === 'removed' ? null : hashes.sha, blob: change === 'removed' ? null : hashes.blob,
          source: m.source, confidence: m.confidence, candidates: m.candidates, evidence: m.evidence,
          revertOf: revertOf as AttributionV1['revertOf'], conflict,
        };
        this.store.insert(a);
        out.push(a); absPaths.push(secret ? null : abs);
      }
    });
    return { attributions: out, absPaths, gitMeta, ignored: ign.size, skipped, unhashedOverBudget: unhashed };
  }
}
