// packages/daemon/test/attribution/helpers.ts — synthetic spool events and the M6 tool-class table for M7 tests.
import { eventId } from '../../../core/src/ids.ts';
import type { App, EventId } from '../../../core/src/types.ts';
import type { BaseToolClassifier, SpoolEventView } from '../../src/attribution/tool-calls.ts';

export const W = '990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad';

/** Mirror of the m6-snapshots.md §7 table (draft v4) for tests; production binds M6's function. */
export const m6ToolClass: BaseToolClassifier = (_app, tool) =>
  ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'edit_file', 'write', 'search_replace'].includes(tool) ? 'edit'
  : ['Bash', 'shell', 'local_shell', 'exec_command', 'run_terminal_cmd'].includes(tool) ? 'shell' : 'none';

export type SpoolEvent = 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure';
let seq = 0;
export function ev(p: { app?: App; session?: string; event: SpoolEvent; tool: string; at: number;
  paths?: string[]; decision?: 'allow' | 'deny'; worktree?: string; flags?: string[]; cwd?: string }): SpoolEventView {
  const app = p.app ?? 'claude', sessionId = p.session ?? 's-1';
  return { id: eventId(app, sessionId, p.event, { recordId: `t${++seq}` }) as EventId, at: p.at, app, session: { sessionId },
    event: p.event, worktree: p.worktree ?? W, cwd: p.cwd ?? '/', tool: p.tool, decision: p.decision ?? 'allow',
    paths: p.paths ?? [], flags: p.flags ?? [] };
}
/** A Pre with its Post (or failure, or nothing when `post` is null). */
export function call(p: { app?: App; session?: string; tool: string; pre: number; post: number | null; paths?: string[];
  decision?: 'allow' | 'deny'; worktree?: string; cwd?: string; failed?: boolean }): SpoolEventView[] {
  const pre = ev({ ...p, event: 'PreToolUse', at: p.pre });
  return p.post === null ? [pre] : [pre, ev({ ...p, event: p.failed ? 'PostToolUseFailure' : 'PostToolUse', at: p.post, paths: [] })];
}
