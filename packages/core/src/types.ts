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

export interface HubEvent {
  v: 1;
  id: EventId;                 // ids.eventId(app, sessionId, event, source)
  at: number;                  // epoch ms
  app: App;
  session: SessionRef;
  event: string;               // the app's hook event name
  worktree: WorktreeId | null;
  cwd: string;
  tool: string | null;
  shape: string[];             // key/type paths only, never values
}
