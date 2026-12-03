// packages/daemon/src/worktree/status.ts — the `worktree_status` data (owner M11), shaped exactly as the M10 table pins it
// (m10-functions.md v3 row 10; M10 plan `functions.ts`: strict
// `{v:1, worktrees:[{path, worktreeId, branch, head, dirty, task, lease, overlaps: string[]}]}`; fix round 1, M11-I3).
// Metadata only, never file content. Worktrees without an id (prunable, bare) are omitted (the schema needs a string
// id). Lease state uses the holder's lifecycle like `acquire` does (M11-M4). A worktree whose git call fails or is
// refused by the config gate is reported conservatively — `dirty: true`, no overlaps — instead of failing the whole
// call (M11-M5). Plan review I2: git here is synchronous (it blocks the daemon), so the whole change scan has a time
// budget: once `budgetMs` is spent (measured with `clock`), the remaining worktrees get the conservative row, and each
// git call's timeout is capped by what is left. The caller may pass the worktree list it already fetched (`list`).
import type { App } from '../../../core/src/types.ts';
import type { Lifecycle } from '../../../core/src/contracts/takeover.ts';
import { leaseVerdict } from '../takeover/lease-file.ts';
import { listWorktrees, type TaskLookup, type WorktreeInfo } from './discovery.ts';
import type { LeaseService, SessionRef } from './lease.ts';
import { changesOf, findOverlaps, type WorktreeChanges } from './overlap.ts';

/** Total time for the change scan of one `worktree_status` call (review I2). */
export const DEFAULT_STATUS_BUDGET_MS = 3_000;

export type LeaseState = 'held' | 'idle' | 'expired' | 'ended' | 'interrupted' | 'invalid';
export interface WorktreeLeaseView { state: LeaseState; app: App | null }
export interface WorktreeRowV1 {
  path: string; worktreeId: string; branch: string | null; head: string | null; dirty: boolean;
  task: string | null; lease: WorktreeLeaseView | null; overlaps: string[];
}
export interface WorktreeStatusV1 { v: 1; worktrees: WorktreeRowV1[] }

export function worktreeStatus(repo: string, d: {
  leases: LeaseService; tasks: TaskLookup; now: number; idleMs: number; baseRef: string;
  lifecycle(ref: SessionRef): Lifecycle | null;
  list?: WorktreeInfo[]; budgetMs?: number; clock?: () => number;
  /** Deadline already started by a caller that listed first (impl-review I2); else clock() + budgetMs. */
  until?: number;
}): WorktreeStatusV1 {
  const clock = d.clock ?? Date.now;
  // impl-review I2: the deadline starts BEFORE discovery, so listing is inside the budget too
  const until = d.until ?? clock() + (d.budgetMs ?? DEFAULT_STATUS_BUDGET_MS);
  const ws = (d.list ?? listWorktrees(repo, { until, clock })).filter((w) => !w.bare && w.worktreeId !== null && w.prunable === null);
  const observer = { app: 'claude' as const, sessionId: '' };   // never a holder: lease session ids are non-empty
  const changes = new Map<string, WorktreeChanges | null>();
  for (const w of ws) {
    const left = until - clock();
    if (left <= 0) { changes.set(w.worktreeId!, null); continue; }            // budget spent → conservative row
    try { changes.set(w.worktreeId!, changesOf(w.path, w.worktreeId!, d.baseRef, Math.min(10_000, left), { until, clock })); } catch { changes.set(w.worktreeId!, null); }
  }
  const overlaps = findOverlaps([...changes.values()].filter((c): c is WorktreeChanges => c !== null));
  const rows = ws.map((w): WorktreeRowV1 => {
    const id = w.worktreeId!;
    const r = d.leases.read(id);
    let lease: WorktreeLeaseView | null = null;
    if (r.kind === 'invalid') lease = { state: 'invalid', app: null };
    else if (r.kind === 'ok') {
      const v = leaseVerdict(r, observer, d.now, d.idleMs);
      const life = d.lifecycle({ app: r.lease.app, sessionId: r.lease.sessionId });
      const state: LeaseState = v === 'held' && (life === 'ended' || life === 'interrupted') ? life : v as LeaseState;
      lease = { state, app: r.lease.app };
    }
    const c = changes.get(id) ?? null;
    return { path: w.path, worktreeId: id, branch: w.branch, head: w.head, dirty: c === null ? true : [...c.paths.values()].includes('uncommitted'),
      task: d.tasks.activeTask(id), lease, overlaps: overlaps.filter((o) => o.worktrees.some((x) => x.worktreeId === id)).map((o) => o.path) };
  });
  return { v: 1, worktrees: rows };
}
