// packages/daemon/src/worktree/parallel.ts — 11.2 sequential vs parallel policy (spec §9). Sequential switching keeps
// the worktree and moves the lease with Take Over; a second ACTIVE editor is denied (by the M2 fast path reading the
// lease file) and told to continue in a separate worktree. The hub never creates worktrees outside the disposable lab:
// for any other repo it only prints the app's native command. Codex/Cursor native commands are UNVERIFIED (shown as a
// plain `git worktree add` line the user runs themselves).
import { basename, dirname, join } from 'node:path';
import type { App } from '../../../core/src/types.ts';
import { isInsideRoot, NAME, shellQuote } from './names.ts';

export function suggestedName(app: App, now: number): string {
  return `${app}-${new Date(now).toISOString().slice(0, 16).replace(/[-:T]/g, '').toLowerCase()}`;
}

/** The text shown in the deny / `request_lease` refusal. Never executed by the hub. */
export function worktreeSuggestion(o: { app: App; repoRoot: string; labRoot: string; name: string }): string {
  if (!NAME.test(o.name)) throw new Error(`bad worktree name: ${o.name}`);
  if (isInsideRoot(o.labRoot, o.repoRoot)) return `aihub worktree create --repo ${shellQuote(o.repoRoot)} --name ${o.name}`;
  if (o.app === 'claude') return `claude --worktree ${o.name}`;
  const target = join(dirname(o.repoRoot), `${basename(o.repoRoot)}-${o.name}`);
  return `git -C ${shellQuote(o.repoRoot)} worktree add -b ${o.name} ${shellQuote(target)}`;
}

export type EditDecision = { allow: true; flag: string | null } | { allow: false; message: string; suggestion: string };

/** What the M2 fast path decides for an edit, given the M9/M2 verdict (TS twin for tests and AIHub.app previews). */
export function editDecision(v: 'missing' | 'own' | 'expired' | 'idle' | 'held' | 'invalid', holder: App | null, suggestion: string): EditDecision {
  if (v === 'held') return { allow: false, message: `AI Hub: this worktree is in use by ${holder!}; continue in a separate worktree.`, suggestion };
  if (v === 'idle') return { allow: true, flag: `lease-idle:${holder!}` };
  if (v === 'invalid') return { allow: true, flag: 'note:lease-invalid' };
  return { allow: true, flag: null };
}
