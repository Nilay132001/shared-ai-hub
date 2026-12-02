// packages/daemon/src/takeover/freshness.ts — Task 9.1: freshness check (spec §6.1; contracts/m9-takeover.md §1).
// Pure: the caller gathers observations (git, M6 snapshot diff, M7 changes, M4 records, lease file) and passes them in.
// Rule: `fresh` only if all six checks ran and found nothing. A check that could not run makes the result `changed`.
import type { App } from '../../../core/src/types.ts';
import {
  FRESHNESS_CHECKS, type ChangeKind, type ChangeSource, type FreshnessCheckId, type FreshnessChange,
  type FreshnessConflict, type FreshnessResultV1, type NotRunReason,
} from '../../../core/src/contracts/takeover.ts';

export type Probe<T> = { ok: true; value: T } | { ok: false; reason: NotRunReason };
export interface LeaseView { app: App; sessionId: string; heartbeatAt: number }

/** What the stored task state was verified against (last packet build / ledger update / caller's own verify). */
export interface FreshnessBaseline {
  head: string | null; branch: string | null; snapshot: string | null; ledgerAt: number | null;
  branchKnown?: boolean;                      // false: no recorded branch (no task) → the branch check does not run
  callerVerifiedAt: number | null;            // the CALLING session's own last verify (verify_context), else null
  lease: LeaseView | null;
}
export interface FreshnessObserved {
  caller: { app: App; sessionId: string | null } | null;   // null for daemon packet builds (no calling session)
  head: Probe<string | null>;
  branch: Probe<string | null>;
  dirty: boolean | null;
  headDescendsFromBaseline: boolean | null;   // `git merge-base --is-ancestor <baseline> HEAD`; null = unknown
  treeVsSnapshot: Probe<string[]>;            // worktree-relative paths that differ from baseline.snapshot (M6)
  filesSinceLedger: Probe<{ path: string; source: ChangeSource }[]>;   // M7 attributions after baseline.ledgerAt
  newRecords: Probe<{ app: App; sessionId: string; count: number; lastAt: number }[]>;  // M4 records after ledgerAt
  lease: Probe<LeaseView | null>;
  leaseIdleMs: number;
}

export const MAX_CHANGES = 200;

const sourceKey = (s: ChangeSource | null) => (s === null ? '-' : `${s.kind}/${s.app ?? '-'}/${s.sessionId ?? '-'}`);

export function checkFreshness(base: FreshnessBaseline | null, obs: FreshnessObserved, now: number): FreshnessResultV1 {
  const ran: FreshnessCheckId[] = [];
  const notRun: { check: FreshnessCheckId; reason: NotRunReason }[] = [];
  const raw: FreshnessChange[] = [];
  const conflicts: FreshnessConflict[] = [];
  const change = (kind: ChangeKind, path: string | null, source: ChangeSource | null, count = 1) =>
    raw.push({ kind, path, source, count });
  // A check runs only when its baseline exists and its probe succeeded.
  function attempt<T>(check: FreshnessCheckId, hasBaseline: boolean, probe: Probe<T>, body: (v: T) => void) {
    if (!hasBaseline) { notRun.push({ check, reason: 'no-baseline' }); return; }
    if (!probe.ok) { notRun.push({ check, reason: probe.reason }); return; }
    ran.push(check);
    body(probe.value);
  }

  attempt('head', base !== null && base.head !== null, obs.head, (head) => {
    if (head !== base!.head) change('head-moved', null, null);
  });
  attempt('branch', base !== null && base.head !== null && base.branchKnown !== false, obs.branch, (branch) => {
    if (branch !== base!.branch) {
      change('branch-changed', null, null);
      if (obs.headDescendsFromBaseline === false) {
        conflicts.push({ kind: 'branch-mismatch', detail: `branch ${base!.branch ?? '(detached)'} -> ${branch ?? '(detached)'}, HEAD does not descend from ${base!.head}` });
      }
    }
  });
  const explained = new Set<string>();
  if (obs.filesSinceLedger.ok) for (const f of obs.filesSinceLedger.value) explained.add(f.path);
  attempt('tree-vs-snapshot', base !== null && base.snapshot !== null, obs.treeVsSnapshot, (paths) => {
    for (const p of [...new Set(paths)].sort()) {
      change('tree-differs-from-snapshot', p, null);
      // The tree differs from the verified snapshot, and no recorded change explains it.
      if (obs.filesSinceLedger.ok && !explained.has(p)) {
        conflicts.push({ kind: 'ledger-vs-tree', detail: `${p}: differs from snapshot ${base!.snapshot} with no recorded change` });
      }
    }
  });
  attempt('files-since-ledger', base !== null && base.ledgerAt !== null, obs.filesSinceLedger, (files) => {
    const byPath = new Map<string, Set<string>>();
    for (const f of files) {
      change('file-changed', f.path, f.source);
      const s = byPath.get(f.path) ?? new Set<string>();
      s.add(sourceKey(f.source));
      byPath.set(f.path, s);
    }
    for (const [p, s] of [...byPath].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (s.size > 1) conflicts.push({ kind: 'two-sources-one-file', detail: `${p}: ${[...s].sort().join(', ')}` });
    }
  });
  attempt('new-records', base !== null && base.ledgerAt !== null, obs.newRecords, (sessions) => {
    for (const s of sessions) {
      if (s.count <= 0) continue;
      change('new-records', null, { kind: 'unknown', app: s.app, sessionId: s.sessionId }, s.count);
      const other = obs.caller === null || s.app !== obs.caller.app || s.sessionId !== obs.caller.sessionId;
      if (other && base!.callerVerifiedAt !== null && s.lastAt > base!.callerVerifiedAt) {
        conflicts.push({ kind: 'records-after-verify', detail: `${s.app} session ${s.sessionId}: ${s.count} records after this session verified` });
      }
    }
  });
  attempt('lease', base !== null, obs.lease, (lease) => {
    const before = base!.lease;
    if ((before === null) !== (lease === null)
      || (before !== null && lease !== null && (before.app !== lease.app || before.sessionId !== lease.sessionId))) {
      change('lease-changed', null, lease === null ? null : { kind: 'unknown', app: lease.app, sessionId: lease.sessionId });
    }
    if (lease !== null && now - lease.heartbeatAt >= obs.leaseIdleMs) {
      change('lease-stale', null, { kind: 'unknown', app: lease.app, sessionId: lease.sessionId });
    }
  });

  // Group identical (kind, path, source) entries, keep order of first appearance, cap the list.
  const grouped = new Map<string, FreshnessChange>();
  for (const c of raw) {
    const k = `${c.kind}\0${c.path ?? ''}\0${sourceKey(c.source)}`;
    const g = grouped.get(k);
    if (g) g.count += c.count; else grouped.set(k, { ...c });
  }
  let changes = [...grouped.values()];
  if (changes.length > MAX_CHANGES) {
    const rest = changes.slice(MAX_CHANGES - 1).reduce((n, c) => n + c.count, 0);
    changes = [...changes.slice(0, MAX_CHANGES - 1), { kind: 'file-changed', path: null, source: null, count: rest }];
  }
  const status = conflicts.length > 0 ? 'conflicting'
    : changes.length > 0 || notRun.length > 0 ? 'changed' : 'fresh';
  // Belt and braces for the §6.1 guarantee: never `fresh` unless every check ran.
  if (status === 'fresh' && ran.length !== FRESHNESS_CHECKS.length) throw new Error('freshness invariant violated');
  return {
    v: 1, status, checkedAt: now,
    against: { head: base?.head ?? null, branch: base?.branch ?? null, snapshot: base?.snapshot ?? null, ledgerAt: base?.ledgerAt ?? null },
    current: { head: obs.head.ok ? obs.head.value : null, branch: obs.branch.ok ? obs.branch.value : null, dirty: obs.dirty },
    changes, conflicts, checksRun: ran, checksNotRun: notRun,
  };
}
