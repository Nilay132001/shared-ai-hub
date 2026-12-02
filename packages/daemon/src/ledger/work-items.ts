// packages/daemon/src/ledger/work-items.ts — work items for edit/shell tool calls with evidence (contract
// m8-ledger.md §3); the state is classifyWorkItem's. Hub-computed, so `inferred`, with the tool call's records and the
// matched attribution as sources. Consumed by M9.3 recovery. Titles hold only a tool name and a worktree-relative path
// (metadata, spec §7.2), never content: they live in the immutable row.
import { parseAttribution } from '../../../core/src/contracts/attribution.ts';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { eventId } from '../../../core/src/ids.ts';
import { source } from '../../../core/src/contracts/ledger.ts';
import type { LedgerItemV1, SourceLink } from '../../../core/src/contracts/ledger.ts';
import { classifyWorkItem } from '../../../core/src/contracts/work-item.ts';
import type { WorkItemEvidence } from '../../../core/src/contracts/work-item.ts';
import type { ExtractContext, ExtractRecord } from './extract.ts';
import { isTestCommand } from './extract.ts';

export interface ToolCallFacts {
  call: ExtractRecord;                     // kind 'tool_call'
  result: ExtractRecord | null;            // the paired tool_result
  attribution: AttributionV1 | null;       // M7 attribution of the call's file; only used if it belongs to THIS call
  currentSha256: string | null | 'missing';// the file's sha256 now (null: not hashable)
  laterTestExitCode: number | null;        // first test run after the call
  commitContainsChange: boolean;
  risky: boolean;                          // spool `risky:<class>` flag or M5 classifier
  riskyEffectKnown: boolean;               // never derived by M8 (false): only a human resolution settles a risky call
  shell: boolean;
}

/** The M7 attribution counts for this call only if it parses, names this call's session, points at this call's Pre
 *  spool event (eventId of the call's tool_use_id), and is `exact` for an edit tool (`window` for a shell call). */
export function attributionOfCall(f: ToolCallFacts): { a: AttributionV1; how: 'exact' | 'window' } | null {
  const a = f.attribution;
  if (!a || !parseAttribution(a).ok) return null;
  const s = a.source;
  if (!('app' in s) || !('sessionId' in s) || s.app !== f.call.app || s.sessionId !== f.call.sessionId) return null;
  const toolUseId = f.call.tool?.toolUseId ?? null;
  if (toolUseId === null || !('spoolEventId' in s) || s.spoolEventId !== eventId(f.call.app, f.call.sessionId, 'PreToolUse', { recordId: toolUseId })) return null;
  if (!f.shell) return a.confidence === 'exact' && s.kind === 'agent-edit-tool' ? { a, how: 'exact' } : null;
  return a.confidence === 'window' || a.confidence === 'exact' ? { a, how: 'window' } : null;
}

export function evidenceFor(f: ToolCallFacts): WorkItemEvidence {
  const own = attributionOfCall(f);
  const a = own?.a ?? null;
  const files: WorkItemEvidence['filesMatchIntended'] = !a || f.currentSha256 === null ? 'unknown'
    : f.currentSha256 === 'missing' ? (a.change === 'removed' ? 'yes' : 'no')
    : a.contentSha256 === null ? 'unknown'
    : f.currentSha256 === a.contentSha256 ? 'yes' : 'no';
  const res = f.result?.result ?? null;
  return {
    anyRecord: true,
    toolResult: f.result === null || res?.interrupted ? 'missing' : res?.isError ? 'error' : 'success',
    filesMatchIntended: files,
    filesEvidence: own?.how ?? 'none',
    commandExitCode: f.shell ? (res?.exitCode ?? null) : 'n/a',
    testExitCode: f.laterTestExitCode,
    commitContainsChange: f.commitContainsChange,
    risky: f.risky, riskyEffectKnown: f.riskyEffectKnown,
    declaredComplete: false,
  };
}

export function toolCallWorkItem(f: ToolCallFacts, ctx: ExtractContext, relPath: string | null): LedgerItemV1 {
  const e = evidenceFor(f);
  const { state, because } = classifyWorkItem(e);
  const sources: SourceLink[] = [source('record', { app: f.call.app, sessionId: f.call.sessionId, recordId: f.call.id, at: f.call.at })];
  if (f.result) sources.push(source('record', { app: f.result.app, sessionId: f.result.sessionId, recordId: f.result.id, at: f.result.at }));
  if (f.attribution) sources.push(source('attribution', { attribution: f.attribution.id, at: f.attribution.at }));
  const tainted = [f.call, ...(f.result ? [f.result] : [])].filter((r) => r.tainted).map((r) => r.id);
  const what = f.shell ? (f.call.tool?.command && isTestCommand(f.call.tool.command) ? 'test command' : 'shell command') : (f.call.tool?.name ?? 'edit');
  return { v: 1, id: ctx.newId(), task: ctx.task, kind: 'work-item', provenance: 'inferred', sources, createdAt: ctx.now,
    supersedes: null, verifiedAgainst: null, taint: { tainted: tainted.length > 0, fromRecords: tainted },
    body: { kind: 'work-item', title: relPath ? `${what} ${relPath}` : what, state, because, evidence: e, resolution: null } };
}

/** A plan step as a work item: the agent's own status is a declaration, never verification (rule 5). */
export function planStepWorkItem(step: LedgerItemV1, ctx: ExtractContext): LedgerItemV1 {
  if (step.body.kind !== 'plan-step') throw new Error('not a plan step');
  // pending → remaining; in_progress, completed and no status at all (every Claude ExitPlanMode step) → uncertain:
  // a step with no status may have been done, so it is never shown as "not started".
  const e: WorkItemEvidence = { anyRecord: step.body.status !== 'pending', toolResult: 'n/a', filesMatchIntended: 'unknown', filesEvidence: 'none',
    commandExitCode: 'n/a', testExitCode: null, commitContainsChange: false, risky: false, riskyEffectKnown: false,
    declaredComplete: step.body.status === 'completed' };
  const c = classifyWorkItem(e);
  const because = step.body.status === null && c.state === 'uncertain' ? ['no-status', ...c.because.filter((b) => b !== 'no-evidence-of-result')] : c.because;
  const state = c.state;
  return { v: 1, id: ctx.newId(), task: ctx.task, kind: 'work-item', provenance: 'inferred', sources: step.sources.filter((x) => x.kind !== 'declaration'), createdAt: ctx.now,
    supersedes: null, verifiedAgainst: null, taint: step.taint,
    body: { kind: 'work-item', title: `plan step ${step.body.index + 1}`, state, because, evidence: e, resolution: null } };   // never the step text: titles live in the immutable row
}
