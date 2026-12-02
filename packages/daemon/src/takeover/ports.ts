// packages/daemon/src/takeover/ports.ts — everything M9 needs from M3/M4/M5/M6/M7/M8/M10, as M9's own projections
// (contracts/m9-takeover.md, intro). One adapter module (`ports-live.ts`, Task 9.10) fills these from the real
// milestones once their contracts are frozen; tests fill them with fakes. Nothing here imports another milestone.
import type { AccessLevel, App } from '../../../core/src/types.ts';
import type { FreshnessResultV1, IsolationLabel, LeaseResult, RecoveryReportV1 } from '../../../core/src/contracts/takeover.ts';
import type { BriefingModel } from './briefing.ts';
import type { FreshnessBaseline, FreshnessObserved } from './freshness.ts';
import type { HealthInputs } from './health.ts';
import type { RecoveryInput } from './recovery.ts';

/** The EFFECTIVE caller after M9's trust decision (contract §4a). `projectRoot` is the caller's DERIVED project
 *  (M10 v3 §1), passed to M5 decideAccess as `caller.projectRoot` so cross-project rules apply (review C3). */
export interface Caller {
  app: App; sessionId: string | null; surface: 'mcp' | 'cli' | 'app' | 'auto';
  trust?: 'agent' | 'user' | 'unknown'; projectRoot?: string | null;
}
export interface WorktreeRef { worktree: string; worktreeId: string }
export interface TaskRef { id: string; title: string; ticket: string | null; branch?: string | null }   // branch: M8 TaskKey.branch
export type TaskLookup = { kind: 'resolved'; task: TaskRef } | { kind: 'none' } | { kind: 'ambiguous'; candidates: number };

/** One audit record per briefing (M5 §5 AuditRecordV1 is built by ports-live from this; ids and counts only). */
export interface AuditRequest {
  operation: 'takeover_task' | 'verify_context' | 'build_packet';
  caller: Caller | 'hub'; worktreeId: string; items: { ref: string; decision: 'content' | 'metadata-only' | 'none' }[];
  bytes: number; note: 'handoff-complete' | 'handoff-incomplete' | 'output-invalid' | null;
}
export interface HandoffRow {
  id: string; at: number; worktreeId: string; taskId: string | null; to: Caller; from: { app: App; sessionId: string } | null;
  status: 'complete' | 'degraded' | 'refused'; handoff: 'complete' | 'incomplete'; failedChecks: string[]; auditId: string | null;
}

export interface TakeoverPorts<E> {
  now(): number;
  newId(): string;                                                    // ULID
  resolveWorktree(path: string): WorktreeRef | null;                   // ids.worktreeRoot + worktreeIdOfCanonical
  /** M5 PolicyView for the worktree; `root` = the M5 project root (null = unknown project). */
  project(w: WorktreeRef): { access: AccessLevel; known: boolean; providers: App[]; root: string | null };
  healthInputs(w: WorktreeRef, caller: Caller): Promise<HealthInputs>; // M3 events/socket, packet file, git HEAD, M5 layers
  /** Non-ended sessions of `app` with a hook event in this worktree since `since` (M3 events; trust check, C2). */
  recentSessions(w: WorktreeRef, app: App, since: number): string[];
  resolveTask(w: WorktreeRef): Promise<TaskLookup>;                    // M8 resolveTask
  freshnessInputs(w: WorktreeRef, task: TaskRef | null, caller: Caller | null):   // null: daemon packet build
    Promise<{ baseline: FreshnessBaseline | null; observed: FreshnessObserved }>;   // git, M6, M7, M4, lease file
  recoveryInput(w: WorktreeRef, task: TaskRef | null): Promise<RecoveryInput<E>>;   // M4 records, M3 events, M8 items
  briefingModel(w: WorktreeRef, task: TaskRef | null, recovery: RecoveryReportV1, freshness: FreshnessResultV1,
    caller: Caller): Promise<BriefingModel>;                          // entries redacted + access-decided for the CALLER (M5)
  leaseFile(w: WorktreeRef): string;
  verifiedFile(app: App, sessionId: string): string;
  mirrorLease(w: WorktreeRef, r: LeaseResult): void;                  // M3 `leases` row, after the file rename
  pinSnapshot(w: WorktreeRef, caller: Caller, deadlineMs: number): Promise<{ ok: true; id: string } | { ok: false; error: string }>;  // M6
  isolation(w: WorktreeRef): IsolationLabel;                          // M5 isolationLabel
  editGateEnforced(): boolean;                                        // policy.compiled.json `editGate`
  audit(a: AuditRequest): { ok: true; id: string } | { ok: false; error: string };   // M5 appendAudit (fsync) BEFORE return
  logHandoff(row: HandoffRow): void;                                  // M9 `handoffs` table
  config: { leaseIdleMs: number; leaseTtlMs: number; maxBytes: number; snapshotDeadlineMs: number; hookFreshMs?: number };
}
