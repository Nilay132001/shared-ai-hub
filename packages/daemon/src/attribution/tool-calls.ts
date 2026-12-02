// packages/daemon/src/attribution/tool-calls.ts — pair spool PreToolUse with its PostToolUse / PostToolUseFailure into
// tool calls with a time window (contract m7-attribution.md §2.1). Pure. The spool has no tool_use_id (M7-Q1), so
// pairing is FIFO per (app, sessionId, tool): a Pre is closed by the first later Post or failure of the same key.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import type { App, EventId } from '../../../core/src/types.ts';

/** The spool fields attribution reads (m2-formats §1). Rows come from M3's `events` table `payload`. */
export interface SpoolEventView {
  id: EventId; at: number; app: App; session: { sessionId: string };
  event: string; worktree: string | null; cwd: string; tool: string | null;
  decision: 'allow' | 'deny' | 'context'; paths: string[]; flags: string[];
}
export type ToolClass = 'edit' | 'shell' | 'mcp' | 'other';
/** Port bound to M6's tool → class table (m6-snapshots §7: edit / shell / none). M7 adds 'mcp' for `mcp__*` names. */
export type BaseToolClassifier = (app: App, tool: string) => 'edit' | 'shell' | 'none';
export function classifyTool(base: BaseToolClassifier, app: App, tool: string): ToolClass {
  const c = base(app, tool);
  if (c === 'edit' || c === 'shell') return c;
  return tool.startsWith('mcp__') ? 'mcp' : 'other';
}

export interface ToolCall {
  app: App; sessionId: string; tool: string; cls: Exclude<ToolClass, 'other'>; worktree: string;
  pre: SpoolEventView; post: SpoolEventView | null;
  failed: boolean;                     // closed by PostToolUseFailure
  from: number; to: number;            // window, inclusive, epoch ms
  paths: string[];                     // canonical absolute paths named by the Pre event, or 'secret:<sha256>' tokens
}

/** No slack before the Pre (the hook runs before the tool writes); 2 s after the Post for FSEvents latency. A call
 *  without Post/failure (still running, rejected in the app's own prompt, or lost) keeps a short open window. */
export const WINDOW = Object.freeze({ slackMs: 2_000, openEditMs: 30_000, openShellMs: 120_000 });

const PRE = new Set(['PreToolUse', 'preToolUse']);
const POST = new Set(['PostToolUse', 'postToolUse']);
const FAIL = new Set(['PostToolUseFailure', 'postToolUseFailure']);

/** Spool `paths` are "as given" (m2-formats §1): resolve relative to the event cwd, expand `~`, realpath the parent
 *  directory when it exists (so /tmp → /private/tmp). `secret:` tokens pass through unchanged. */
export function canonicalSpoolPath(p: string, cwd: string, home: string = homedir()): string {
  if (p.startsWith('secret:')) return p;
  let abs = p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : isAbsolute(p) ? p : join(cwd || '/', p);
  abs = normalize(abs);
  try { return join(realpathSync.native(dirname(abs)), basename(abs)); } catch { return abs; }
}

export function buildToolCalls(events: readonly SpoolEventView[], base: BaseToolClassifier, home: string = homedir()): ToolCall[] {
  const sorted = [...events].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const open = new Map<string, ToolCall[]>();
  const calls: ToolCall[] = [];
  for (const e of sorted) {
    if (e.tool === null || e.worktree === null) continue;
    const key = `${e.app}\0${e.session.sessionId}\0${e.tool}`;
    if (PRE.has(e.event)) {
      if (e.decision === 'deny') continue;                    // a denied call changed nothing
      const cls = classifyTool(base, e.app, e.tool);
      if (cls === 'other') continue;
      const openMs = cls === 'edit' ? WINDOW.openEditMs : WINDOW.openShellMs;
      const c: ToolCall = { app: e.app, sessionId: e.session.sessionId, tool: e.tool, cls, worktree: e.worktree,
        pre: e, post: null, failed: false, from: e.at, to: e.at + openMs,
        paths: e.paths.map((p) => canonicalSpoolPath(p, e.cwd, home)) };
      calls.push(c);
      const q = open.get(key) ?? []; q.push(c); open.set(key, q);
    } else if (POST.has(e.event) || FAIL.has(e.event)) {
      // A Pre whose open window ended before this Post AND that has a younger open Pre of the same key was never closed
      // (rejected in the app's prompt, or its Post was lost): it must not steal the younger call's Post, so it is
      // dropped and stays Pre-only. A lone long-running call (e.g. a shell command > 2 min) keeps its own Post.
      const q = open.get(key) ?? [];
      while (q.length > 1 && q[0].pre.at + (q[0].cls === 'edit' ? WINDOW.openEditMs : WINDOW.openShellMs) < e.at) q.shift();
      const c = q.shift();
      if (c) { c.post = e; c.failed = FAIL.has(e.event); c.to = Math.max(c.pre.at, e.at) + WINDOW.slackMs; }
    }
  }
  return calls;
}
