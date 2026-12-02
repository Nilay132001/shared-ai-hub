// packages/daemon/src/attribution/engine.ts — match one observed change to tool calls (contract m7-attribution.md
// §2.1). Pure. Never guesses between candidates of different sources; never attributes to the user.
import type { AttributionSource, Confidence } from '../../../core/src/contracts/attribution.ts';
import { sourceKey } from '../../../core/src/contracts/attribution.ts';
import type { EventId } from '../../../core/src/types.ts';
import type { ToolCall } from './tool-calls.ts';

export interface ObservedChange {
  worktree: string;
  at: number;
  absPath: string;            // canonical absolute path of the changed file
  secretRef: string | null;   // 'secret:<sha256 of absPath>' when the path matches a secret pattern
  restoreSnapshot: string | null;   // M6 restore mark for this path (CLI restore in progress / within 15 s)
}
export interface Match { source: AttributionSource; confidence: Confidence; candidates: AttributionSource[]; evidence: EventId[] }

function sourceOf(c: ToolCall): AttributionSource {
  const base = { app: c.app, sessionId: c.sessionId, spoolEventId: c.pre.id, tool: c.tool };
  if (c.cls === 'edit') return { kind: 'agent-edit-tool', ...base };
  if (c.cls === 'mcp') return { kind: 'agent-mcp', ...base };
  return { kind: 'agent-shell-window', ...base };
}
const evidenceOf = (c: ToolCall): EventId[] => (c.post ? [c.pre.id, c.post.id] : [c.pre.id]);
const distinctSources = (cs: readonly ToolCall[]) => new Set(cs.map((c) => sourceKey(sourceOf(c)))).size;
const newestFirst = (a: ToolCall, b: ToolCall) => b.pre.at - a.pre.at;

/**
 * 1. exact  — an edit call that completed (Post, not a failure), names the path and whose window holds the change;
 *             candidates from several distinct sources → none + candidates (never a guess).
 * 2. hub-restore — the path carries an M6 restore mark and no exact agent match exists.
 * 3. window — exactly one source among: shell/MCP calls whose window holds the change, and edit calls naming the path
 *             that have no Post yet (rejected, running or lost). Failed edit calls are never candidates.
 * 4. none   — `unknown`, all window candidates listed.
 */
export function matchChange(ch: ObservedChange, calls: readonly ToolCall[]): Match {
  const inWindow = calls.filter((c) => c.worktree === ch.worktree && c.from <= ch.at && ch.at <= c.to);
  const names = (c: ToolCall) => c.paths.includes(ch.absPath) || (ch.secretRef !== null && c.paths.includes(ch.secretRef));
  const exact = inWindow.filter((c) => c.cls === 'edit' && c.post !== null && !c.failed && names(c)).sort(newestFirst);
  if (exact.length > 0) {
    if (distinctSources(exact) > 1) return { source: { kind: 'unknown' }, confidence: 'none', candidates: exact.map(sourceOf), evidence: [] };
    const [win, ...rest] = exact;
    const restore: AttributionSource[] = ch.restoreSnapshot !== null ? [{ kind: 'hub-restore', snapshot: ch.restoreSnapshot as never }] : [];
    return { source: sourceOf(win), confidence: 'exact', candidates: [...rest.map(sourceOf), ...restore], evidence: evidenceOf(win) };
  }
  if (ch.restoreSnapshot !== null) {
    return { source: { kind: 'hub-restore', snapshot: ch.restoreSnapshot as never }, confidence: 'exact', candidates: [], evidence: [] };
  }
  const windows = inWindow.filter((c) => c.cls === 'shell' || c.cls === 'mcp' || (c.cls === 'edit' && c.post === null && names(c)))
    .sort(newestFirst);
  if (windows.length > 0 && distinctSources(windows) === 1) {
    return { source: sourceOf(windows[0]), confidence: 'window', candidates: windows.slice(1).map(sourceOf), evidence: evidenceOf(windows[0]) };
  }
  return { source: { kind: 'unknown' }, confidence: 'none', candidates: windows.map(sourceOf), evidence: [] };
}
