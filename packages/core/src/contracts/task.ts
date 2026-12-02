// packages/core/src/contracts/task.ts — task identity and its resolver (contract m8-ledger.md §1, spec §6). Pure.
// Ambiguity is returned, never guessed: the caller (M9/M10/M13) shows the candidates and the user decides.
import type { SourceLink } from './ledger.ts';
import type { TaskId } from '../types.ts';

export type TicketFrom = 'branch' | 'commit' | 'prompt';
export interface TaskKey { repoId: string; worktree: string; branch: string | null }
export interface TaskIdentityV1 {
  v: 1; id: TaskId; key: TaskKey;
  ticket: { key: string; from: TicketFrom; source: SourceLink | null } | null;
  status: 'active' | 'closed'; openedAt: number; closedAt: number | null;
}
export type AmbiguityReason = 'multiple-tickets' | 'branch-renamed' | 'detached-head' | 'worktree-reused'
  | 'ticket-conflicts-branch' | 'closed-task-matches';
export type TaskResolution =
  | { kind: 'resolved'; task: TaskIdentityV1 }
  | { kind: 'new'; key: TaskKey; ticket: { key: string; from: TicketFrom } | null }
  | { kind: 'ambiguous'; reason: AmbiguityReason; candidates: TaskIdentityV1[]; tickets: string[] };

const TICKET = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,6}(?![0-9])/g;

/** Prefixes that look like ticket keys but are standards, encodings or hashes (UTF-8, SHA-256, RFC-7231, …). */
export const NOT_TICKET_PREFIXES: readonly string[] = Object.freeze(['UTF', 'UCS', 'ISO', 'IEC', 'IEEE', 'RFC', 'SHA', 'MD',
  'HTTP', 'TLS', 'SSL', 'AES', 'RSA', 'DES', 'UTC', 'GMT', 'CVE', 'CWE', 'ECMA', 'ES', 'PEP', 'JSR', 'X', 'TCP', 'UDP', 'IPV']);

/** Ticket keys in a text, distinct, in first-seen order. Branch names: `/`, `_` and `.` count as separators. With
 *  `prefixes` (the project's configured ticket projects) only those count; otherwise the denylist above applies. */
export function ticketKeys(text: string, from: TicketFrom, opts: { prefixes?: readonly string[] } = {}): string[] {
  const t = from === 'branch' ? text.replace(/[/_.]/g, ' ') : text;
  const keep = (k: string) => { const p = k.slice(0, k.indexOf('-'));
    return opts.prefixes ? opts.prefixes.includes(p) : !NOT_TICKET_PREFIXES.includes(p); };
  return [...new Set((t.match(TICKET) ?? []).filter(keep))];
}

/** `tickets` from prompts must be the keys of the CURRENT prompt only (the caller passes them per new prompt), so a
 *  ticket mentioned once in an old prompt never makes the task ambiguous forever. */
export function resolveTask(input: { key: TaskKey; tickets: { key: string; from: TicketFrom }[] },
                            existing: readonly TaskIdentityV1[]): TaskResolution {
  const { key } = input;
  const by = (f: TicketFrom) => [...new Set(input.tickets.filter((t) => t.from === f).map((t) => t.key))];
  const branchKeys = by('branch'), commitKeys = by('commit'), promptKeys = by('prompt');
  const chosenFrom: TicketFrom | null = branchKeys.length ? 'branch' : commitKeys.length ? 'commit' : promptKeys.length ? 'prompt' : null;
  const chosen = chosenFrom === 'branch' ? branchKeys : chosenFrom === 'commit' ? commitKeys : promptKeys;
  const all = [...new Set([...branchKeys, ...commitKeys, ...promptKeys])];
  const active = existing.filter((t) => t.status === 'active' && t.key.worktree === key.worktree);
  const amb = (reason: AmbiguityReason, candidates: TaskIdentityV1[]): TaskResolution => ({ kind: 'ambiguous', reason, candidates, tickets: all });

  const reused = active.filter((t) => t.key.repoId !== key.repoId);
  if (reused.length > 0) return amb('worktree-reused', reused);
  if (chosen.length > 1) return amb('multiple-tickets', active);
  if (branchKeys.length === 1 && commitKeys.length > 0 && !commitKeys.includes(branchKeys[0])) return amb('ticket-conflicts-branch', active);
  const ticket = chosen.length === 1 ? chosen[0] : null;
  if (active.length > 0) {
    const t = active[0];
    if (key.branch === null) return amb('detached-head', active);
    if (t.key.branch !== key.branch) return amb('branch-renamed', active);
    if (ticket !== null && t.ticket !== null && t.ticket.key !== ticket) return amb('ticket-conflicts-branch', active);
    return { kind: 'resolved', task: t };
  }
  const closed = existing.filter((t) => t.status === 'closed' && t.key.worktree === key.worktree && t.key.repoId === key.repoId && t.key.branch === key.branch);
  if (closed.length > 0) return amb('closed-task-matches', closed);
  return { kind: 'new', key, ticket: ticket !== null && chosenFrom !== null ? { key: ticket, from: chosenFrom } : null };
}
