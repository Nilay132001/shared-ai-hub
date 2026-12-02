// packages/core/src/contracts/work-item.ts — work-item state as a pure function of evidence (contract m8-ledger.md
// §3, spec §6.2). M1 names: done [confirmed], probably-done [probably], uncertain, remaining [not started].
import type { SessionRef, WorkItemState } from '../types.ts';

export interface WorkItemEvidence {
  anyRecord: boolean;
  toolResult: 'success' | 'error' | 'missing' | 'n/a';   // 'missing' also for an interrupted call (M4 `interrupted`)
  filesMatchIntended: 'yes' | 'no' | 'unknown';
  filesEvidence: 'exact' | 'window' | 'none';      // how the change was tied to this call (M7 confidence)
  commandExitCode: number | null | 'n/a';           // null = the command ran, no exit code recorded
  testExitCode: number | null;                      // last relevant test run after the change; null = none
  commitContainsChange: boolean;
  risky: boolean; riskyEffectKnown: boolean;        // riskyEffectKnown: never set by M8 (always false), see contract §3a
  declaredComplete: boolean;                        // the agent's plan marked the step completed (a claim only)
}
export interface WorkItemResolution { kind: 'resolved' | 'deferred'; by: SessionRef | 'user'; at: number; note: string | null }

export function classifyWorkItem(e: WorkItemEvidence): { state: WorkItemState; because: string[] } {
  if (!e.anyRecord) return { state: 'remaining', because: ['no-record'] };
  const unsure: string[] = [];
  if (e.toolResult === 'missing') unsure.push('tool-result-missing');
  if (e.toolResult === 'error') unsure.push('tool-error');
  if (e.commandExitCode === null) unsure.push('exit-code-missing');
  if (typeof e.commandExitCode === 'number' && e.commandExitCode !== 0) unsure.push('exit-code-nonzero');
  if (e.filesMatchIntended === 'no') unsure.push('files-differ');
  if (e.risky && !e.riskyEffectKnown) unsure.push('risky-effect-unknown');
  if (unsure.length > 0) return { state: 'uncertain', because: unsure };
  const verified = e.testExitCode === 0 || e.commitContainsChange;
  if (e.toolResult === 'success' && e.filesMatchIntended === 'yes' && e.filesEvidence === 'exact' && verified) {
    return { state: 'done', because: ['tool-success', 'files-match', ...(e.testExitCode === 0 ? ['test-passed'] : []), ...(e.commitContainsChange ? ['commit-contains'] : [])] };
  }
  if (e.filesMatchIntended === 'yes') {
    return { state: 'probably-done', because: ['files-match', ...(e.filesEvidence !== 'exact' ? ['files-window'] : []),
      ...(e.testExitCode !== null && e.testExitCode !== 0 ? ['test-failed'] : []), 'not-verified'] };
  }
  // An agent's "completed" without file evidence is a claim, not "the edit is present in the files" (spec §6.2).
  return { state: 'uncertain', because: e.declaredComplete ? ['declared-complete', 'not-verified'] : ['no-evidence-of-result'] };
}
