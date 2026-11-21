// packages/core/src/types.ts — shared vocabulary (spec §5, §6, §7.1, §8). Types are erased at runtime; the value lists and
// guards are the only runtime exports.
export type App = 'claude' | 'codex' | 'cursor';
export const APPS: readonly App[] = Object.freeze(['claude', 'codex', 'cursor']);
export const isApp = (x: unknown): x is App => typeof x === 'string' && (APPS as readonly string[]).includes(x);

export type AccessLevel = 'restricted' | 'internal' | 'open';
export const ACCESS_LEVELS: readonly AccessLevel[] = Object.freeze(['restricted', 'internal', 'open']);
export const isAccessLevel = (x: unknown): x is AccessLevel =>
  typeof x === 'string' && (ACCESS_LEVELS as readonly string[]).includes(x);

export type WorkItemState = 'done' | 'probably-done' | 'uncertain' | 'remaining';
export const WORK_ITEM_STATES: readonly WorkItemState[] = Object.freeze(['done', 'probably-done', 'uncertain', 'remaining']);

export type ProvenanceKind = 'recorded' | 'declared' | 'inferred';

type Brand<T, B extends string> = T & { readonly __brand: B };
export type TaskId = Brand<string, 'TaskId'>;
export type WorktreeId = Brand<string, 'WorktreeId'>;
export type EventId = Brand<string, 'EventId'>;
export type Ulid = Brand<string, 'Ulid'>;

export interface SessionRef { app: App; sessionId: string; transcriptPath: string | null }

export interface Provenance { kind: ProvenanceKind; source: SessionRef; recordId: string | null; verified: boolean }

export type HookDecision = 'allow' | 'deny' | 'context';
export const HOOK_DECISIONS: readonly HookDecision[] = Object.freeze(['allow', 'deny', 'context']);

// One spool line (spool/events.ndjson), written by the Swift fast path in exactly this key order (M2 Task 2.8;
// testdata/vectors/hubevent.json). Privacy rule (Nilay, 2026-11-13): only classes, hashes, decisions, reason codes and
// paths; never command text, prompts, secret values or tool output.
export interface HubEvent {
  v: 1;
  id: EventId;                 // ids.eventId(app, sessionId, event, source)
  at: number;                  // epoch ms
  app: App;
  session: SessionRef;
  event: string;               // the app's hook event name (from the hook's --event flag)
  worktree: WorktreeId | null;
  cwd: string;
  tool: string | null;
  shape: string[];             // key/type paths only, never values
  decision: HookDecision;
  reason: string | null;       // guard class, 'lease-held', 'stale-not-read', 'stale-changed', 'edit-gate', … (null unless denied)
  paths: string[];             // files the tool call names; a secret-pattern path is stored as 'secret:<sha256 of its path>'
  clone: string | null;        // pre-edit clone directory, relative to the hub home
  flags: string[];             // e.g. 'production-tool:aws', 'tainted', 'stale-stat-only', 'clone-skipped', 'note:<code>'
                               // (full vocabulary: contracts/m2-formats.md §1, mirrored in the M2 plan)
  hook: { pid: number; durMs: number };
  // the agent process this hook call belongs to: its nearest non-shell ancestor (contract m2-formats draft v7, requested
  // by M10 for session binding). Process metadata only — pid and kernel start time in epoch ms — never a command line,
  // executable path, environment or output (decision 5). null when the hook could not determine it.
  agent: { pid: number; startMs: number } | null;
}
