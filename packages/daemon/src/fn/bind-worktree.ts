// packages/daemon/src/fn/bind-worktree.ts — M11's two rows through M10 (m10-functions v6 rows 10, 11). `invoke` has
// already validated the input, defaulted `repo`/`worktree` to the DERIVED cwd and checked it is in the caller's project;
// a write row (`request_lease`) only reaches here for a proven app/user identity, and `ctx.identity.sessionId` is the
// session BOUND to the agent process (never a claim). With M10's production `sessionOf` (no binding until M2 records
// the agent pid) every agent gets `no-session`: the lease never moves through a function call yet.
// Lease refusals are results (m10 §3), not errors. Metadata only: no file content, no audit items.
import { worktreeIdOfCanonical, worktreeRoot } from '../../../core/src/ids.ts';
import { isApp } from '../../../core/src/types.ts';
import type { LeaseResult } from '../../../core/src/contracts/takeover.ts';
import { listWorktrees } from '../worktree/discovery.ts';
import { GitFailed, GitRefused } from '../worktree/git.ts';
import type { LiveWorktree } from '../worktree/live.ts';
import { DEFAULT_STATUS_BUDGET_MS, worktreeStatus } from '../worktree/status.ts';
import type { FnHandler, HandlerResult } from './invoke.ts';

/** M9's `no-session` text (lease-file.ts `transferLeaseForTakeover`), for callers without an app session. */
export const NO_SESSION_SUGGESTION = 'call takeover_task from the agent session that will edit';

const ok = (data: unknown): HandlerResult => ({ ok: true, data, items: [], redactions: 0 });

export function worktreeHandlers(d: LiveWorktree): { worktree_status: FnHandler; request_lease: FnHandler } {
  return {
    worktree_status: (ctx, input) => {
      const root = typeof input.repo === 'string' ? worktreeRoot(input.repo) : null;
      if (root === null) return { ok: false, code: 'not-found' };
      try {
        const until = Date.now() + DEFAULT_STATUS_BUDGET_MS;          // impl-review I2: budget covers discovery too
        const list = listWorktrees(root, { until });                 // fetched once, passed on (review I2)
        // overlap base: the main worktree's branch, else its HEAD sha (detached; review M3), else nothing to compare
        const base = list[0]?.branch ?? list[0]?.head ?? 'HEAD';
        return ok(worktreeStatus(root, { leases: d.leases, tasks: d.tasks, now: ctx.now, idleMs: d.idleMs(), baseRef: base, lifecycle: d.lifecycle, list, until }));
      } catch (e) {
        if (e instanceof GitRefused) return { ok: false, code: 'not-found', reason: 'repo-refused' };
        if (e instanceof GitFailed) return { ok: false, code: 'not-found' };
        throw e;
      }
    },
    request_lease: (ctx, input) => {
      const root = typeof input.worktree === 'string' ? worktreeRoot(input.worktree) : null;
      if (root === null) return { ok: false, code: 'not-found' };
      // review I1: only the caller's OWN worktree (invoke checks the project, which all worktrees of a repo share)
      const own = ctx.identity.cwd !== null ? worktreeRoot(ctx.identity.cwd) : null;
      if (own !== root) { ctx.audit('denied', [], 0, null); return { ok: false, code: 'not-found' }; }
      const w = worktreeIdOfCanonical(root);
      const app = ctx.identity.app;
      const sessionId = ctx.identity.sessionId;
      if (!isApp(app) || sessionId === null) {                       // `user` or no bound session: a user never moves a lease
        const cur = d.leases.read(w);
        const holder = cur.kind === 'ok' ? { app: cur.lease.app, sessionId: cur.lease.sessionId, acquiredAt: cur.lease.acquiredAt,
          heartbeatAt: cur.lease.heartbeatAt, expiresAt: cur.lease.expiresAt } : null;
        const r: LeaseResult = { granted: false, reason: 'no-session', holder, suggestion: NO_SESSION_SUGGESTION };
        return ok(r);
      }
      return ok(d.leases.acquire(w, root, { app, sessionId }, 'request_lease'));
    },
  };
}
