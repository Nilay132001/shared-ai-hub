// packages/daemon/src/worktree/live.ts — binds M11's LeaseService and task lookup to the merged daemon modules:
// - lease files: M9 `takeover/lease-file.ts` (through LeaseService; the only writer), mirrored into the M3 `leases`
//   table with M9's `mirrorLease` after each write (the file stays authoritative);
// - holder lifecycle: M9.2 `classifySession` over the holder's M3 `events` (`spoolEventsOf`), exactly as M9's
//   takeover does; a holder with no events → null (no lifecycle evidence → the M2 verdict decides);
// - idle window: `leaseIdleMs` of the compiled policy (M5 `validateCompiledPolicy`), default 15 min, like M9's wire.ts;
// - active task: the M8 `tasks` table (exactly one `active` task of the worktree → its id, else null);
// - native-command suggestion: parallel.ts for the worktree root found through M3 `sessions.cwd` (as M9's worktreeOf).
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { worktreeIdOfCanonical, worktreeRoot } from '../../../core/src/ids.ts';
import type { HubPaths } from '../../../core/src/paths.ts';
import { validateCompiledPolicy } from '../../../core/src/security/policy.ts';
import type { InterruptReason, Lifecycle } from '../../../core/src/contracts/takeover.ts';
import { classifySession } from '../takeover/interruption.ts';
import { mirrorLease, spoolEventsOf } from '../takeover/store.ts';
import type { TaskLookup } from './discovery.ts';
import { LAB_ROOT } from './labWorktree.ts';
import { LeaseService, type SessionRef } from './lease.ts';
import { suggestedName, worktreeSuggestion } from './parallel.ts';

export const DEFAULT_LEASE_IDLE_MS = 15 * 60_000;

/** `leaseIdleMs` of `config/policy.compiled.json`; the default when the file is missing or invalid. */
export function leaseIdleMsOf(policyCompiled: string): number {
  try {
    const r = validateCompiledPolicy(JSON.parse(readFileSync(policyCompiled, 'utf8')));
    return r.ok ? r.value.leaseIdleMs : DEFAULT_LEASE_IDLE_MS;
  } catch { return DEFAULT_LEASE_IDLE_MS; }
}

export function holderStateOf(db: DatabaseSync, now: () => number) {
  return (ref: SessionRef): { lifecycle: Lifecycle; interrupt: InterruptReason | null } | null => {
    const events = spoolEventsOf(db, ref.app, ref.sessionId);
    if (events.length === 0) return null;
    const v = classifySession(ref.app, events, null, now());
    return { lifecycle: v.lifecycle, interrupt: v.interrupt };
  };
}

export function activeTaskOf(db: DatabaseSync): TaskLookup {
  return {
    activeTask(worktreeId: string): string | null {
      const rows = db.prepare(`SELECT id FROM tasks WHERE worktree = ? AND state = 'active'`).all(worktreeId) as { id: string }[];
      return rows.length === 1 ? rows[0].id : null;
    },
  };
}

/** Canonical worktree root of an id, from the cwd of the sessions seen in it (M9 wire.ts worktreeOf rule). */
export function worktreeRootOf(db: DatabaseSync, worktreeId: string): string | null {
  const rows = db.prepare('SELECT cwd FROM sessions WHERE worktree = ? AND cwd IS NOT NULL ORDER BY last_activity_at DESC LIMIT 5')
    .all(worktreeId) as { cwd: string }[];
  for (const r of rows) {
    const root = worktreeRoot(r.cwd);
    if (root !== null && worktreeIdOfCanonical(root) === worktreeId) return root;
  }
  return null;
}

export interface LiveWorktree { leases: LeaseService; tasks: TaskLookup; idleMs(): number; lifecycle(ref: SessionRef): Lifecycle | null }

export function liveWorktree(o: { db: DatabaseSync; paths: HubPaths; now: () => number; labRoot?: string }): LiveWorktree {
  const holderState = holderStateOf(o.db, o.now);
  const idleMs = () => leaseIdleMsOf(o.paths.policyCompiled);
  const leases = new LeaseService({
    hubHome: o.paths.home, get idleMs() { return idleMs(); }, now: o.now, holderState,
    suggest: (w, app) => {
      const root = worktreeRootOf(o.db, w);
      if (root === null) return null;
      return worktreeSuggestion({ app, repoRoot: root, labRoot: o.labRoot ?? LAB_ROOT, name: suggestedName(app, o.now()) });
    },
    mirror: (w, l) => {
      try {
        mirrorLease(o.db, w, { granted: true, worktreeId: w, previous: null, via: 'own',
          holder: { app: l.app, sessionId: l.sessionId, acquiredAt: l.acquiredAt, heartbeatAt: l.heartbeatAt, expiresAt: l.expiresAt } });
      } catch { /* the lease file is authoritative; the mirror is best effort */ }
    },
  });
  return { leases, tasks: activeTaskOf(o.db), idleMs, lifecycle: (ref) => holderState(ref)?.lifecycle ?? null };
}
