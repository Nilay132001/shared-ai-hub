// packages/daemon/src/takeover/interruption.ts — Task 9.2: session lifecycle and interruption from what M0 measured
// (docs/lab/m0-report.md "Recovery and interruption"; contracts/m9-takeover.md §2). `StopFailure` is never used: it
// did not fire on connection loss. Claude: SessionEnd with the turn still open (H6 connection cut, H5a SIGTERM).
// Codex: PostModelRequest carrying an error (spool shape `error:string`) with no later Stop or success (H6: Codex keeps
// retrying and never exits). Both: SIGKILL sends nothing (H5b) → idle timeout. Cursor: BLOCKED (no spool lines in M2).
import type { App } from '../../../core/src/types.ts';
import type { InterruptReason, Lifecycle, SessionVerdict } from '../../../core/src/contracts/takeover.ts';

/** M9's projection of an M3 `events` row (spool record, m2-formats §1); never carries command text or values. */
export interface SpoolEventView {
  id: string; at: number; app: App; sessionId: string; event: string; tool: string | null;
  decision: 'allow' | 'deny' | 'context'; shape: string[]; flags: string[];
}
/** M9's projection of the tail of a session's M4 records (adapter), when available. */
export interface TranscriptTail { lastKind: string | null; lastAt: number | null; openToolCalls: number }

export interface InterruptionConfig { idleTimeoutMs: number; idleAfterMs: number; codexModelErrorGraceMs: number }
export const DEFAULT_INTERRUPTION_CONFIG: InterruptionConfig =
  Object.freeze({ idleTimeoutMs: 30 * 60_000, idleAfterMs: 5 * 60_000, codexModelErrorGraceMs: 60_000 });

const TURN_OPENERS = new Set(['UserPromptSubmit', 'PreToolUse', 'PreModelRequest']);
const OPEN_TAIL_KINDS = new Set(['user_prompt', 'tool_call', 'tool_result']);
/** A PostModelRequest whose payload had a string `error` (M2 §1a keeps the top-level key and its type, never the value). */
export const isModelError = (e: SpoolEventView) => e.event === 'PostModelRequest' && e.shape.includes('error:string');
const isModelSuccess = (e: SpoolEventView) => e.event === 'PostModelRequest' && !e.shape.includes('error:string');

export function classifySession(app: App, events: readonly SpoolEventView[], tail: TranscriptTail | null, now: number,
  cfg: InterruptionConfig = DEFAULT_INTERRUPTION_CONFIG): SessionVerdict {
  // Stable sort by time; equal times keep file order.
  const ev = events.map((e, i) => ({ e, i })).sort((a, b) => a.e.at - b.e.at || a.i - b.i).map((x) => x.e);
  let lastStop = -1, lastOpener = -1, lastEnd = -1, lastSuccess = -1;
  let errorStreakStart = -1;
  ev.forEach((e, i) => {
    if (e.event === 'Stop') { lastStop = i; errorStreakStart = -1; }
    if (TURN_OPENERS.has(e.event)) lastOpener = i;
    if (e.event === 'SessionEnd') lastEnd = i;
    if (isModelSuccess(e)) { lastSuccess = i; errorStreakStart = -1; }
    if (isModelError(e) && errorStreakStart < 0) errorStreakStart = i;
  });
  const lastEventAt = ev.length > 0 ? ev[ev.length - 1].at : (tail?.lastAt ?? null);
  const turnOpen = lastOpener > lastStop;
  const evidence: string[] = [];
  const verdict = (lifecycle: Lifecycle, interrupt: InterruptReason | null): SessionVerdict =>
    ({ lifecycle, interrupt, turnOpen, lastEventAt, evidence });
  const tailOpen = tail !== null && (tail.openToolCalls > 0 || (tail.lastKind !== null && OPEN_TAIL_KINDS.has(tail.lastKind)));

  // Rule 1 (Claude): SessionEnd with the turn open.
  if (lastEnd >= 0) {
    evidence.push(`SessionEnd ${ev[lastEnd].id}`);
    if (app === 'claude' && turnOpen) {
      evidence.push(`turn opened by ${ev[lastOpener].event} ${ev[lastOpener].id} with no later Stop`);
      return verdict('interrupted', 'claude-session-end-without-stop');
    }
    if (app === 'claude' && tailOpen) {           // Rule 3: transcript shows no final result
      evidence.push(`transcript ends with ${tail!.lastKind ?? 'open tool calls'} (${tail!.openToolCalls} open tool calls)`);
      return verdict('interrupted', 'claude-no-final-result');
    }
    return verdict('ended', null);
  }
  // Rule 2 (Codex): model error streak with no Stop and no later success, older than the grace period.
  if (errorStreakStart >= 0 && errorStreakStart > lastStop && errorStreakStart > lastSuccess) {
    const first = ev[errorStreakStart];
    if (now - first.at >= cfg.codexModelErrorGraceMs) {
      const n = ev.slice(errorStreakStart).filter(isModelError).length;
      evidence.push(`PostModelRequest error since ${first.id} (${n} failed requests, no Stop, no success)`);
      return verdict('interrupted', 'codex-model-error-no-stop');
    }
  }
  const quietFor = lastEventAt === null ? Infinity : now - lastEventAt;
  // Rule 3 for a quiet Claude session (no SessionEnd yet) whose transcript has no final result.
  if (app === 'claude' && tailOpen && quietFor >= cfg.idleAfterMs && !turnOpen) {
    evidence.push(`transcript ends with ${tail!.lastKind ?? 'open tool calls'}; quiet ${quietFor} ms`);
    return verdict('interrupted', 'claude-no-final-result');
  }
  // Rule 4: idle timeout (SIGKILL / Codex SIGTERM send nothing).
  if (quietFor >= cfg.idleTimeoutMs) {
    evidence.push(`no hook event for ${quietFor} ms and no SessionEnd`);
    if (turnOpen || tailOpen) return verdict('interrupted', 'idle-timeout');
    return verdict('idle', null);
  }
  if (quietFor >= cfg.idleAfterMs) return verdict('idle', null);
  return verdict('active', null);
}
