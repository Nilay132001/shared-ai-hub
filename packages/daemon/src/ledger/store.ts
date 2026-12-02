// packages/daemon/src/ledger/store.ts — tasks and ledger items (contract m8-ledger.md §1, §2, §2a, §4). Enforces
// P1–P10 (via parseLedgerItem) plus P5 (supersede/promotion) before every insert. Item rows and their sources are
// immutable (DB triggers); free text lives in `item_text`, the one place M5's retroactive taint and purge may remove
// (`ledgerRetroTaint`, `ledgerPurgeText`). Readers always get the item with its CURRENT text (null once removed).
import type { DatabaseSync } from 'node:sqlite';
import { parseLedgerItem, TEXT_FIELDS } from '../../../core/src/contracts/ledger.ts';
import type { LedgerItemV1, SourceLink } from '../../../core/src/contracts/ledger.ts';
import type { TaskIdentityV1, TaskKey, TicketFrom } from '../../../core/src/contracts/task.ts';
import type { App, TaskId } from '../../../core/src/types.ts';
import { tx } from '../db.ts';

export class LedgerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

interface TaskRow { id: string; repo: string; worktree: string; branch: string | null; ticket: string | null; state: 'active' | 'closed';
  created_at: number; updated_at: number; ticket_from: TicketFrom | null; ticket_source: string | null; closed_at: number | null }

export interface LedgerPorts { releaseTaskPins(task: string, closedAt: number): void }   // M6 engine

/** Idempotency key of an extracted item: the same source record never yields the same item twice. */
export function dedupeKey(item: LedgerItemV1): string | null {
  if (item.supersedes !== null) return null;
  const s0 = item.sources[0];
  const rec = `${s0.app ?? ''}:${s0.sessionId ?? ''}:${s0.recordId ?? ''}`;
  switch (item.body.kind) {
    case 'user-request': case 'plan': case 'test-run': return s0.recordId ? `${item.kind}:${rec}` : null;
    case 'plan-step': return s0.recordId ? `plan-step:${rec}:${item.body.index}` : null;
    case 'commit': return `commit:${item.body.sha}`;
    default: return null;
  }
}

/** M5 hook (inside `applyTaint`'s transaction, after `records.tainted` is set): remove the text of every ledger item
 *  that rests on a now-tainted record of the session, or on a declaration/spool event of the session at or after
 *  `fromAt` (any time when `fromAt` is null). Returns the number of items newly marked. */
export function ledgerRetroTaint(db: DatabaseSync, app: App, sessionId: string, fromAt: number | null, now: number): number {
  const ids = (db.prepare(`SELECT DISTINCT s.item_id AS id FROM item_sources s WHERE s.app = ? AND s.session_id = ? AND (
      (s.kind = 'record' AND EXISTS (SELECT 1 FROM records r WHERE r.app = s.app AND r.session_id = s.session_id
         AND r.record_id = s.record_id AND r.tainted = 1))
      OR (s.kind IN ('declaration', 'spool-event') AND (? IS NULL OR s.at IS NULL OR s.at >= ?)))`)
    .all(app, sessionId, fromAt, fromAt) as { id: string }[]).map((r) => r.id);
  let marked = 0;
  for (const id of ids) {
    db.prepare('DELETE FROM item_text WHERE item_id = ?').run(id);
    marked += Number(db.prepare("INSERT OR IGNORE INTO item_taint (item_id, at, reason) VALUES (?, ?, 'retro-taint')").run(id, now).changes);
  }
  return marked;
}

/** M5 hook (inside `purgeContent`, before its secure_delete / VACUUM / wal_checkpoint(TRUNCATE) tail): delete the
 *  ledger text in scope. Items, provenance and sources stay; their text reads back as null. */
export function ledgerPurgeText(db: DatabaseSync, scope: 'all' | { app: App; sessionId: string }, now: number): number {
  const ids = scope === 'all'
    ? (db.prepare('SELECT DISTINCT item_id AS id FROM item_text').all() as { id: string }[]).map((r) => r.id)
    : (db.prepare('SELECT DISTINCT item_id AS id FROM item_sources WHERE app = ? AND session_id = ?').all(scope.app, scope.sessionId) as { id: string }[]).map((r) => r.id);
  let n = 0;
  for (const id of ids) {
    n += Number(db.prepare('DELETE FROM item_text WHERE item_id = ?').run(id).changes);
    db.prepare("INSERT OR IGNORE INTO item_taint (item_id, at, reason) VALUES (?, ?, 'purge')").run(id, now);
  }
  return n;
}

export class LedgerStore {
  private readonly db: DatabaseSync;
  private readonly ports: LedgerPorts;
  constructor(db: DatabaseSync, ports: LedgerPorts) { this.db = db; this.ports = ports; }

  private task(r: TaskRow): TaskIdentityV1 {
    return { v: 1, id: r.id as TaskId, key: { repoId: r.repo, worktree: r.worktree, branch: r.branch },
      ticket: r.ticket && r.ticket_from ? { key: r.ticket, from: r.ticket_from, source: r.ticket_source ? JSON.parse(r.ticket_source) as SourceLink : null } : null,
      status: r.state, openedAt: r.created_at, closedAt: r.closed_at };
  }

  /** Tasks of a worktree (active and closed): the `existing` input of resolveTask. */
  tasksOf(worktree: string): TaskIdentityV1[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE worktree = ? ORDER BY created_at, id').all(worktree) as unknown as TaskRow[]).map((r) => this.task(r));
  }

  getTask(id: string): TaskIdentityV1 | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as unknown as TaskRow | undefined;
    return r ? this.task(r) : null;
  }

  /** Open a task the resolver called `new` (or the user chose). Fails if the worktree already has an active task. */
  openTask(id: TaskId, key: TaskKey, ticket: { key: string; from: TicketFrom; source: SourceLink | null } | null, at: number): TaskIdentityV1 {
    try {
      this.db.prepare(`INSERT INTO tasks (id, repo, worktree, branch, ticket, state, created_at, updated_at, ticket_from, ticket_source, closed_at)
        VALUES (?,?,?,?,?,'active',?,?,?,?,NULL)`).run(id, key.repoId, key.worktree, key.branch, ticket?.key ?? null, at, at,
        ticket?.from ?? null, ticket?.source ? JSON.stringify(ticket.source) : null);
    } catch (e) {
      if (/UNIQUE/.test(String((e as Error).message))) throw new LedgerError('active-task-exists', 'this worktree already has an active task');
      throw e;
    }
    return this.getTask(id)!;
  }

  /** Close a task; its snapshot pins then expire 30 days later (M6 releaseTaskPins). */
  closeTask(id: string, at: number): void {
    const r = this.db.prepare("UPDATE tasks SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND state = 'active'").run(at, at, id);
    if (r.changes !== 1) throw new LedgerError('not-active', 'no such active task');
    this.ports.releaseTaskPins(id, at);
  }

  /** Stored item with its current text (null where removed) and current taint. */
  private hydrate(r: { id: string; body: string }): LedgerItemV1 {
    const item = JSON.parse(r.body) as LedgerItemV1;
    const body = item.body as unknown as Record<string, unknown>;
    for (const t of this.db.prepare('SELECT field, text FROM item_text WHERE item_id = ?').all(r.id) as { field: string; text: string }[]) body[t.field] = t.text;
    if (this.db.prepare('SELECT 1 FROM item_taint WHERE item_id = ?').get(r.id)) item.taint = { ...item.taint, tainted: true };
    return item;
  }

  getItem(id: string): LedgerItemV1 | null {
    const r = this.db.prepare('SELECT id, body FROM items WHERE id = ?').get(id) as { id: string; body: string } | undefined;
    return r ? this.hydrate(r) : null;
  }

  /** All items of a task, oldest first (superseded ones included). */
  items(task: string): LedgerItemV1[] {
    return (this.db.prepare('SELECT id, body FROM items WHERE task_id = ? ORDER BY created_at, id').all(task) as { id: string; body: string }[]).map((r) => this.hydrate(r));
  }

  /** Current items: those no other item supersedes. */
  current(task: string): LedgerItemV1[] {
    return (this.db.prepare(`SELECT id, body FROM items i WHERE task_id = ? AND NOT EXISTS (SELECT 1 FROM items j WHERE j.supersedes = i.id)
      ORDER BY created_at, id`).all(task) as { id: string; body: string }[]).map((r) => this.hydrate(r));
  }

  /** Time of the newest item (M9 freshness `ledgerAt`). */
  lastUpdate(task: string): number | null {
    return (this.db.prepare('SELECT max(created_at) AS t FROM items WHERE task_id = ?').get(task) as { t: number | null }).t;
  }

  insert(item: LedgerItemV1): LedgerItemV1 {
    const p = parseLedgerItem(item);
    if (!p.ok) throw new LedgerError(p.error, `invalid ledger item: ${p.error}`);
    if (!this.getTask(item.task)) throw new LedgerError('no-task', 'unknown task');
    if (item.supersedes !== null) {
      const prev = this.getItem(item.supersedes);
      if (!prev) throw new LedgerError('supersedes', 'superseded item does not exist');
      if (prev.task !== item.task || prev.kind !== item.kind) throw new LedgerError('supersedes', 'superseding item must keep task and kind');
      if (this.db.prepare('SELECT 1 FROM items WHERE supersedes = ?').get(prev.id)) throw new LedgerError('supersedes', 'item already superseded');
      const promoted = prev.provenance !== 'recorded' && item.provenance === 'recorded';                     // P5
      if (promoted && !item.sources.some((s) => s.kind === 'user-confirmation')) {
        throw new LedgerError('promotion-needs-user', `${prev.provenance} → recorded needs a user confirmation`);
      }
    }
    // Split: the immutable row gets the body with every free-text field null; the text goes to item_text.
    const body = { ...(item.body as unknown as Record<string, unknown>) };
    const texts: [string, string][] = [];
    for (const f of TEXT_FIELDS[item.kind]) { const v = body[f]; if (typeof v === 'string') texts.push([f, v]); body[f] = null; }
    const stored = { ...item, body };
    const s0 = item.sources[0];
    const key = dedupeKey(item);
    tx(this.db, () => {
      try {
        this.db.prepare(`INSERT INTO items (id, task_id, kind, state, provenance, source_app, source_session, source_record, verified, text,
          created_at, updated_at, supersedes, tainted, dedupe_key, body) VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)`).run(
          item.id, item.task, item.kind, item.body.kind === 'work-item' ? item.body.state : null, item.provenance,
          s0.app, s0.sessionId, s0.recordId, item.provenance === 'recorded' && item.verifiedAgainst !== null ? 1 : 0,
          item.createdAt, item.createdAt, item.supersedes, item.taint.tainted ? 1 : 0, key, JSON.stringify(stored));
      } catch (e) {
        if (key !== null && /UNIQUE constraint failed: items\.task_id, items\.dedupe_key/.test(String((e as Error).message))) {
          throw new LedgerError('duplicate', 'this source record already produced this item');
        }
        throw e;
      }
      const ins = this.db.prepare('INSERT INTO item_sources (item_id, ord, kind, app, session_id, record_id, at, body) VALUES (?,?,?,?,?,?,?,?)');
      item.sources.forEach((s, i) => ins.run(item.id, i, s.kind, s.app, s.sessionId, s.recordId ?? s.spoolEventId, s.at, JSON.stringify(s)));
      const it = this.db.prepare('INSERT INTO item_text (item_id, field, text) VALUES (?,?,?)');
      for (const [f, v] of texts) it.run(item.id, f, v);
    });
    return item;
  }

  /** Insert unless the same source record already produced this item; returns the stored one either way. */
  insertOnce(item: LedgerItemV1): { item: LedgerItemV1; inserted: boolean } {
    const key = dedupeKey(item);
    if (key !== null) {
      const r = this.db.prepare('SELECT id, body FROM items WHERE task_id = ? AND dedupe_key = ?').get(item.task, key) as { id: string; body: string } | undefined;
      if (r) return { item: this.hydrate(r), inserted: false };
    }
    try {
      return { item: this.insert(item), inserted: true };
    } catch (e) {
      // another writer inserted the same item between the check and the insert (review M5)
      if (key !== null && e instanceof LedgerError && e.code === 'duplicate') {
        const r = this.db.prepare('SELECT id, body FROM items WHERE task_id = ? AND dedupe_key = ?').get(item.task, key) as { id: string; body: string };
        return { item: this.hydrate(r), inserted: false };
      }
      throw e;
    }
  }

  /** Acceptance check: items without a source row (must be 0). */
  itemsWithoutSource(): number {
    return (this.db.prepare('SELECT count(*) AS n FROM items i WHERE NOT EXISTS (SELECT 1 FROM item_sources s WHERE s.item_id = i.id)').get() as { n: number }).n;
  }

  /** Acceptance check: recorded items with no primary source (must be 0). */
  recordedWithoutPrimary(): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM items i WHERE provenance = 'recorded' AND NOT EXISTS (SELECT 1 FROM item_sources s
      WHERE s.item_id = i.id AND s.kind IN ('record','spool-event','commit','user-confirmation'))`).get() as { n: number }).n;
  }

  /** Acceptance check: recorded hub-derived items (work items, open questions, plan steps) without a user
   *  confirmation (must be 0): "inferred is never shown as recorded" counted on the stored rows. */
  recordedDerivedWithoutConfirmation(): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM items i WHERE provenance = 'recorded' AND kind IN ('work-item','open-question','plan-step')
      AND NOT EXISTS (SELECT 1 FROM item_sources s WHERE s.item_id = i.id AND s.kind = 'user-confirmation')`).get() as { n: number }).n;
  }

  /** Acceptance check: bytes of free text left in immutable rows (must be 0). */
  textInImmutableRows(): number {
    return (this.db.prepare('SELECT count(*) AS n FROM items WHERE text IS NOT NULL').get() as { n: number }).n;
  }
}
