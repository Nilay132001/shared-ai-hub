// packages/daemon/src/ledger/decisions.ts — record_decision (declared), confirm_item (user → recorded) and
// resolve_item (contract m8-ledger.md §5, master plan 8.4). Each writes a NEW item; nothing is edited in place.
import { source } from '../../../core/src/contracts/ledger.ts';
import type { LedgerItemV1 } from '../../../core/src/contracts/ledger.ts';
import type { WorkItemResolution } from '../../../core/src/contracts/work-item.ts';
import type { SessionRef, TaskId, Ulid } from '../../../core/src/types.ts';
import { LedgerError } from './store.ts';
import type { LedgerStore } from './store.ts';

export interface Clock { now(): number; newId(): Ulid }

/** M5 storage decision for free text from a session (bound to `decideRecordStorage` with the session's current taint,
 *  the project's access level and the history gate): the redacted text to store, or null to withhold it. */
export type TextStorage = (text: string, from: SessionRef) => { text: string | null; tainted: boolean };

/** M5's approval token (m5-policy draft v8 §7.3, `packages/core/src/security/approval.ts`, contract `human-approval`
 *  v2): minted only by `requireHumanApproval('confirm')`, which builds its context from the process itself, branded, frozen and tracked by M5 at run time.
 *  M8 never inspects it: it hands it to M5's `consumeHumanApproval(token, 'confirm')`, which accepts a token once and
 *  only for the action it was minted for. Bound in Task 8.6; tests inject a stand-in with the same behaviour. */
export type ConsumeHumanApproval = (token: unknown, action: 'confirm') => boolean;

/** An agent states a decision. Always `declared`; optional supersedes of an earlier decision. The text goes through M5
 *  storage rules: a tainted or restricted session's decision is recorded with `text: null`. */
export function recordDecision(store: LedgerStore, c: Clock, storage: TextStorage,
                               req: { task: TaskId; text: string; by: SessionRef; supersedes?: Ulid | null }): LedgerItemV1 {
  const raw = req.text.trim();
  if (raw === '' || raw.length > 2000) throw new LedgerError('invalid-input', 'decision text must be 1..2000 characters');
  const kept = storage(raw, req.by);
  const at = c.now();
  return store.insert({ v: 1, id: c.newId(), task: req.task, kind: 'decision', provenance: 'declared',
    sources: [source('declaration', { app: req.by.app, sessionId: req.by.sessionId, at })], createdAt: at,
    supersedes: req.supersedes ?? null, verifiedAgainst: null, taint: { tainted: kept.tainted, fromRecords: [] },
    body: { kind: 'decision', text: kept.tainted ? null : kept.text, by: req.by } });
}

/** The USER confirms an inferred or declared item: a recorded copy with a user-confirmation source supersedes it.
 *  Only `aihub confirm` (CLI process) / AIHub.app call this (never MCP or a socket method, m10-functions v5 §5), with a
 *  token from M5's `requireHumanApproval('confirm')`; the token is consumed before anything is written (a plain object, a copy,
 *  a spent token or one minted for another action is refused). Still a best-effort pre-check (m5-policy §7.4). */
export function confirmItem(store: LedgerStore, c: Clock, consume: ConsumeHumanApproval, token: unknown, itemId: Ulid): LedgerItemV1 {
  const prev = store.getItem(itemId);
  if (!prev) throw new LedgerError('not-found', 'no such item');
  if (prev.provenance === 'recorded') throw new LedgerError('already-recorded', 'item is already recorded');
  if (!consume(token, 'confirm')) throw new LedgerError('not-approved', 'confirmation needs a valid, unused human approval for "confirm"');
  return confirmApproved(store, c, prev);
}

function confirmApproved(store: LedgerStore, c: Clock, prev: LedgerItemV1): LedgerItemV1 {
  const at = c.now();
  return store.insert({ ...prev, id: c.newId(), provenance: 'recorded', createdAt: at, supersedes: prev.id,
    sources: [...prev.sources, source('user-confirmation', { at })] });
}

/** Resolve or defer a work item (M9 edit gate). The computed state is unchanged; provenance is kept. */
export function resolveItem(store: LedgerStore, c: Clock, itemId: Ulid, r: { kind: WorkItemResolution['kind']; by: SessionRef | 'user'; note: string | null }): LedgerItemV1 {
  const prev = store.getItem(itemId);
  if (!prev) throw new LedgerError('not-found', 'no such item');
  if (prev.body.kind !== 'work-item') throw new LedgerError('not-a-work-item', 'only work items can be resolved');
  const at = c.now();
  return store.insert({ ...prev, id: c.newId(), createdAt: at, supersedes: prev.id,
    body: { ...prev.body, resolution: { kind: r.kind, by: r.by, at, note: r.note } } });
}
