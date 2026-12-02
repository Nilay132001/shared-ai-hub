// packages/daemon/src/takeover/launch.ts — Task 9.7: "open at worktree" per app where a launcher has been verified
// (manual check per app, M13), else a one-line clipboard prompt. M9 verifies no launcher and never runs one: the
// candidates below are UNVERIFIED and only become `command` plans when listed in `verifiedLaunchers`.
import type { App } from '../../../core/src/types.ts';
import type { LaunchPlanV1 } from '../../../core/src/contracts/takeover.ts';

/** Unverified candidates (documented CLIs); each needs Nilay's manual check before it is ever used. */
export const LAUNCHER_CANDIDATES: Readonly<Record<App, { argv: (worktree: string) => string[]; note: string }>> = Object.freeze({
  claude: { argv: (w) => ['open', '-a', 'Terminal', w], note: 'opens Terminal at the worktree; the user starts `claude` there (unverified)' },
  codex: { argv: (w) => ['open', '-a', 'Terminal', w], note: 'opens Terminal at the worktree; the user starts `codex` there (unverified)' },
  cursor: { argv: (w) => ['open', '-a', 'Cursor', w], note: 'opens the folder in Cursor (unverified; Cursor packet delivery is BLOCKED)' },
});

export function clipboardPrompt(worktree: string): string {
  return `In ${worktree}, call the AI Hub takeover_task tool (or run \`aihub takeover\`) before editing.`;
}

export function launchPlan(app: App, worktree: string, verifiedLaunchers: ReadonlySet<App>): LaunchPlanV1 {
  const text = clipboardPrompt(worktree);
  if (verifiedLaunchers.has(app)) {
    const c = LAUNCHER_CANDIDATES[app];
    return { v: 1, app, kind: 'command', verified: true, text, argv: c.argv(worktree), note: c.note };
  }
  return { v: 1, app, kind: 'clipboard', verified: false, text, argv: null,
    note: `no verified launcher for ${app}: copy this prompt into a new ${app} session at the worktree` };
}

/** Edit gate readiness (Task 9.6): enforcement (policy `editGate: true`) is switched on only by Nilay, after these. */
/** `verified-record-scoped` (re-review I4): M2 has scoped the verified record to a worktree + lease epoch, so a session
 *  verified once is not verified everywhere and forever. 9.EG cannot be ready before it. */
export type ReadinessItem = 'm9-acceptance' | 'verify-context-available' | 'resolve-item-available' | 'verified-record-scoped'
  | 'nilay-approval';
export function editGateReadiness(s: { m9Accepted: boolean; verifyContextExposed: boolean; resolveItemExposed: boolean;
  verifiedRecordScoped: boolean; approved: boolean }): { ready: boolean; missing: ReadinessItem[] } {
  const missing: ReadinessItem[] = [];
  if (!s.m9Accepted) missing.push('m9-acceptance');
  if (!s.verifyContextExposed) missing.push('verify-context-available');
  if (!s.resolveItemExposed) missing.push('resolve-item-available');
  if (!s.verifiedRecordScoped) missing.push('verified-record-scoped');
  if (!s.approved) missing.push('nilay-approval');
  return { ready: missing.length === 0, missing };
}
