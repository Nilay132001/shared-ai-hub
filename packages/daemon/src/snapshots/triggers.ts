// packages/daemon/src/snapshots/triggers.ts — map M2 spool events (m2-formats §1) to capture triggers (contract §7).
// The spool has no command text, so the edit/shell class comes from the tool name.
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PinInput, TriggerInput, TriggerKind } from '../../../core/src/contracts/snapshot.ts';

export interface SpoolEventView {
  id: string; at: number; app: 'claude' | 'codex' | 'cursor'; session: { app: string; sessionId: string };
  event: string; worktree: string | null; cwd: string; tool: string | null; decision: string;
  paths: string[]; clone: string | null; flags: string[];
}

export const EDIT_TOOLS: readonly string[] = Object.freeze(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'edit_file', 'write', 'search_replace']);
export const SHELL_TOOLS: readonly string[] = Object.freeze(['Bash', 'shell', 'local_shell', 'exec_command', 'run_terminal_cmd']);

export function toolClass(tool: string | null): 'edit' | 'shell' | 'none' {
  if (tool === null) return 'none';
  if (EDIT_TOOLS.includes(tool)) return 'edit';
  if (SHELL_TOOLS.includes(tool)) return 'shell';
  return 'none';
}

export interface PlannedTrigger { trigger: TriggerInput; pin: PinInput | null; clonePaths: string[] }

/** Pure mapping. `worktreePath` is the canonical root whose id equals `e.worktree` (see `worktreeRootOf`). */
export function triggersFromSpool(e: SpoolEventView, worktreePath: string): PlannedTrigger[] {
  if (e.worktree === null || e.decision === 'deny') return [];
  const cls = toolClass(e.tool);
  const ev = e.event;
  let kind: TriggerKind | null = null;
  let pin: PinInput | null = null;
  let clonePaths: string[] = [];
  if (ev === 'SessionStart' || ev === 'sessionStart') kind = 'session-start';
  else if (ev === 'SessionEnd' || ev === 'sessionEnd') kind = 'session-end';
  else if (ev === 'Stop' || ev === 'stop') kind = 'turn-end';
  else if (ev === 'PreToolUse' || ev === 'preToolUse') {
    if (cls === 'edit') { kind = 'pre-agent-edit'; if (e.clone !== null) clonePaths = e.paths.filter((p) => !p.startsWith('secret:')); }
    else if (cls === 'shell') {
      kind = 'pre-shell';
      if (e.flags.some((f) => f.startsWith('risky:'))) pin = { reason: 'pre-risky-command', task: null };
    }
  } else if (ev === 'PostToolUse' || ev === 'postToolUse') {
    if (cls === 'edit') kind = 'post-agent-edit';
    else if (cls === 'shell') kind = 'post-shell';
  }
  if (kind === null) return [];
  const app = e.session.app as 'claude' | 'codex' | 'cursor';
  return [{
    trigger: { kind, at: e.at, worktree: e.worktree, worktreePath, session: { app, sessionId: e.session.sessionId },
      spoolEventId: e.id, paths: e.paths.filter((p) => !p.startsWith('secret:')), cloneRef: e.clone },
    pin, clonePaths,
  }];
}

/** Canonical worktree root for a spool event: realpath(cwd), nearest ancestor holding `.git`, and its sha256 must equal
 *  the event's worktree id (M2 rule). Anything else → null (the event is skipped and counted). */
export function worktreeRootOf(cwd: string, worktreeId: string | null): string | null {
  if (worktreeId === null || !cwd.startsWith('/')) return null;
  let d: string;
  try { d = realpathSync.native(cwd); } catch { return null; }
  for (;;) {
    if (existsSync(join(d, '.git'))) {
      return createHash('sha256').update(d, 'utf8').digest('hex') === worktreeId ? d : null;
    }
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** Parse the M3 `events.payload` (allow-listed spool projection) into a view; null if a needed field is malformed. */
export function parseSpoolPayload(json: string): SpoolEventView | null {
  let x: Record<string, unknown>;
  try { x = JSON.parse(json) as Record<string, unknown>; } catch { return null; }
  if (typeof x !== 'object' || x === null || x.v !== 1) return null;
  const s = x.session as Record<string, unknown> | undefined;
  const strs = (v: unknown) => Array.isArray(v) && v.every((y) => typeof y === 'string');
  if (typeof x.id !== 'string' || typeof x.at !== 'number' || typeof x.event !== 'string' || typeof x.cwd !== 'string') return null;
  if (!s || typeof s.app !== 'string' || typeof s.sessionId !== 'string') return null;
  if (!(x.worktree === null || typeof x.worktree === 'string') || !(x.tool === null || typeof x.tool === 'string')) return null;
  if (typeof x.decision !== 'string' || !strs(x.paths) || !strs(x.flags) || !(x.clone === null || typeof x.clone === 'string')) return null;
  return { id: x.id, at: x.at, app: x.app as SpoolEventView['app'], session: { app: s.app, sessionId: s.sessionId }, event: x.event,
    worktree: x.worktree as string | null, cwd: x.cwd, tool: x.tool as string | null, decision: x.decision,
    paths: x.paths as string[], clone: x.clone as string | null, flags: x.flags as string[] };
}
