// packages/daemon/test/ledger/store.test.ts — M8 Tasks 8.1/8.2: migration, tasks, items, provenance enforcement,
// text kept out of immutable rows, retroactive taint and purge (M5 hooks), idempotency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, userVersion } from '../../src/db.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../../src/schema.ts';
import { LEDGER_MIGRATION_SQL } from '../../src/ledger/schema.ts';
import { source } from '../../../core/src/contracts/ledger.ts';
import type { LedgerItemV1 } from '../../../core/src/contracts/ledger.ts';
import { resolveTask } from '../../../core/src/contracts/task.ts';
import { LedgerError, ledgerPurgeText, ledgerRetroTaint } from '../../src/ledger/store.ts';
import { extractFromRecords } from '../../src/ledger/extract.ts';
import type { TaskId } from '../../../core/src/types.ts';
import { R, W, claudeRecords, ctx, db, newId } from './fixtures.ts';

const T = 'TASK1' as TaskId;
const item = (over: Partial<LedgerItemV1> = {}): LedgerItemV1 => ({ v: 1, id: newId(), task: T, kind: 'open-question', provenance: 'inferred',
  sources: [source('record', { app: 'claude', sessionId: 's-1', recordId: 'r1', at: 1 })], createdAt: 10, supersedes: null,
  verifiedAgainst: null, taint: { tainted: false, fromRecords: [] }, body: { kind: 'open-question', text: 'Which limit?' }, ...over });

test('migration: latest schema, one active task per worktree, refuses a non-empty items table', () => {
  const t = db();
  try {
    assert.equal(userVersion(t.d), SCHEMA_VERSION);
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'LAB-123-x' }, { key: 'LAB-123', from: 'branch', source: null }, 5);
    assert.throws(() => t.store.openTask('TASK2' as TaskId, { repoId: R, worktree: W, branch: 'other' }, null, 6), (e: LedgerError) => e.code === 'active-task-exists');
    const tasks = t.store.tasksOf(W);
    assert.equal(resolveTask({ key: { repoId: R, worktree: W, branch: 'LAB-123-x' }, tickets: [{ key: 'LAB-123', from: 'branch' }] }, tasks).kind, 'resolved');
    t.store.closeTask(T, 99);
    assert.deepEqual(t.released, [[T, 99]]);
    assert.throws(() => t.store.closeTask(T, 100), (e: LedgerError) => e.code === 'not-active');
    assert.equal(resolveTask({ key: { repoId: R, worktree: W, branch: 'LAB-123-x' }, tickets: [] }, t.store.tasksOf(W)).kind, 'ambiguous');
  } finally { t.done(); }
  // A database whose M3 `items` already holds a row (an unexpected writer) is never migrated over it.
  const raw = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  const ledgerVersion = MIGRATIONS.find((m) => m.sql === LEDGER_MIGRATION_SQL)!.version;
  migrate(raw, MIGRATIONS.filter((m) => m.version < ledgerVersion));
  raw.exec("INSERT INTO tasks VALUES ('T','r','w',NULL,NULL,'active',1,1); INSERT INTO items VALUES ('I','T','x','done','recorded','claude','s',NULL,0,NULL,1,1)");
  assert.throws(() => migrate(raw, MIGRATIONS), /CHECK constraint failed/);
  assert.equal(userVersion(raw), ledgerVersion - 1);
  raw.close();
});

test('insert enforces P1–P10 and the task; rows and sources are immutable; text never sits in an immutable row', () => {
  const t = db();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const ok = t.store.insert(item());
    assert.deepEqual(t.store.getItem(ok.id), ok);
    const row = t.d.prepare('SELECT text, body FROM items WHERE id = ?').get(ok.id) as { text: null; body: string };
    assert.equal(row.text, null);
    assert.equal(row.body.includes('Which limit?'), false);
    assert.throws(() => t.store.insert(item({ sources: [] })), (e: LedgerError) => e.code === 'no-source');
    assert.throws(() => t.store.insert(item({ provenance: 'recorded', sources: [source('attribution', { attribution: 'A' })] })), (e: LedgerError) => e.code === 'unsupported-provenance');
    assert.throws(() => t.store.insert(item({ provenance: 'recorded' })), (e: LedgerError) => e.code === 'needs-user-confirmation');   // a record source is not enough
    assert.throws(() => t.store.insert(item({ provenance: 'recorded', sources: [...item().sources, source('user-confirmation', { at: 1 })] })), (e: LedgerError) => e.code === 'confirmation-without-supersedes');
    assert.throws(() => t.store.insert(item({ task: 'NOPE' as TaskId })), (e: LedgerError) => e.code === 'no-task');
    assert.throws(() => t.d.exec("UPDATE items SET provenance = 'recorded'"), /immutable/);
    assert.throws(() => t.d.exec('DELETE FROM items'), /never deleted/);
    assert.throws(() => t.d.exec("UPDATE item_sources SET kind = 'user-confirmation'"), /immutable/);
    assert.throws(() => t.d.exec("UPDATE item_text SET text = 'x'"), /never rewritten/);
    assert.deepEqual([t.store.itemsWithoutSource(), t.store.recordedWithoutPrimary(), t.store.recordedDerivedWithoutConfirmation(), t.store.textInImmutableRows()], [0, 0, 0, 0]);
  } finally { t.done(); }
});

test('P5: supersede keeps task and kind, once; promotion to recorded needs a user confirmation', () => {
  const t = db();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const a = t.store.insert(item());
    assert.throws(() => t.store.insert(item({ supersedes: a.id, provenance: 'recorded' })), (e: LedgerError) => e.code === 'needs-user-confirmation');
    assert.throws(() => t.store.insert(item({ supersedes: a.id, kind: 'decision', provenance: 'declared', sources: [source('declaration', { app: 'claude', sessionId: 's-1', at: 1 })], body: { kind: 'decision', text: 'x', by: 'user' } })), (e: LedgerError) => e.code === 'supersedes');
    const b = t.store.insert(item({ supersedes: a.id, provenance: 'recorded', sources: [...a.sources, source('user-confirmation', { at: 20 })] }));
    assert.throws(() => t.store.insert(item({ supersedes: a.id })), (e: LedgerError) => e.code === 'supersedes');
    assert.deepEqual(t.store.current(T).map((i) => i.id), [b.id]);
    assert.equal(t.store.items(T).length, 2);
    assert.equal(t.store.lastUpdate(T), 10);
  } finally { t.done(); }
});

test('idempotency: the same source record never produces the same item twice', () => {
  const t = db();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const first = extractFromRecords(claudeRecords, ctx(T));
    const again = extractFromRecords(claudeRecords, ctx(T));
    for (const i of first) assert.equal(t.store.insertOnce(i).inserted, true);
    for (const i of again) assert.equal(t.store.insertOnce(i).inserted, false);
    assert.throws(() => t.store.insert(again[0]), (e: LedgerError) => e.code === 'duplicate');
    assert.equal(t.store.items(T).length, first.length);
  } finally { t.done(); }
});

test('M8-C1: a session tainted AFTER extraction loses its ledger text (briefings read null); provenance and sources stay', () => {
  const t = db();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    // M3 records rows the extracted items point at (M5 sets `tainted` on them retroactively)
    for (const r of claudeRecords) t.d.prepare("INSERT INTO records (app, session_id, record_id, source_offset, at, kind, text, tainted, ingested_at) VALUES (?,?,?,?,?,?,NULL,0,1)")
      .run(r.app, r.sessionId, r.id, 1, 1, 'user');
    const items = extractFromRecords(claudeRecords, ctx(T));
    for (const i of items) t.store.insert(i);
    const reqId = items[0].id;
    assert.match(String((t.store.getItem(reqId)!.body as { text: string }).text), /login retry/);
    // M5 applyTaint marks the session's records, then calls the ledger hook in the same transaction
    t.d.exec("UPDATE records SET tainted = 1 WHERE app = 'claude' AND session_id = 's-1'");
    const n = ledgerRetroTaint(t.d, 'claude', 's-1', null, 500);
    assert.equal(n, items.length);
    for (const i of t.store.items(T)) {
      const b = i.body as Record<string, unknown>;
      for (const f of ['text', 'command', 'summaryLine']) if (f in b) assert.equal(b[f], null, `${i.kind}.${f}`);
      assert.equal(i.taint.tainted, true);
    }
    assert.equal(t.store.getItem(reqId)!.provenance, 'recorded');
    assert.equal(t.store.getItem(reqId)!.sources.length, 1);
    assert.equal(ledgerRetroTaint(t.d, 'claude', 's-1', null, 600), 0);   // idempotent
  } finally { t.done(); }
});

test('M8-C1: a declared decision is tainted by its session from fromAt on; earlier decisions keep their text', () => {
  const t = db();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const dec = (at: number, text: string) => t.store.insert(item({ kind: 'decision', provenance: 'declared',
      sources: [source('declaration', { app: 'codex', sessionId: 'c-1', at })], body: { kind: 'decision', text, by: { app: 'codex', sessionId: 'c-1', transcriptPath: null } } }));
    const early = dec(100, 'before'), late = dec(300, 'after');
    assert.equal(ledgerRetroTaint(t.d, 'codex', 'c-1', 200, 400), 1);
    assert.equal((t.store.getItem(early.id)!.body as { text: string }).text, 'before');
    assert.equal((t.store.getItem(late.id)!.body as { text: string | null }).text, null);
  } finally { t.done(); }
});

test('M8-C1: purge removes every ledger text byte from the DB and WAL (with M5 purgeContent tail)', () => {
  const t = db();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const marker = 'PURGE_ME_' + Math.random().toString(36).slice(2, 10).toUpperCase();
    for (let i = 0; i < 50; i++) t.store.insert(item({ body: { kind: 'open-question', text: `${marker} ${i}` } }));
    t.d.exec('PRAGMA wal_checkpoint(PASSIVE)');
    const bytes = () => readFileSync(t.file).toString('latin1') + (existsSync(t.file + '-wal') ? readFileSync(t.file + '-wal').toString('latin1') : '');
    assert.ok(bytes().includes(marker));
    // M5 purgeContent: secure_delete on, the ledger hook, then VACUUM and a truncating checkpoint
    t.d.exec('PRAGMA secure_delete = ON');
    assert.equal(ledgerPurgeText(t.d, 'all', 900), 50);
    t.d.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
    assert.equal(bytes().includes(marker), false);
    assert.equal(t.store.items(T).length, 50);                              // items, provenance and sources stay
    assert.ok(t.store.items(T).every((i) => (i.body as { text: string | null }).text === null && i.taint.tainted));
  } finally { t.done(); }
});

test('scoped purge only touches the session in scope', () => {
  const t = db();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const mine = t.store.insert(item({ sources: [source('record', { app: 'codex', sessionId: 'c-9', recordId: 'x', at: 1 })] }));
    const other = t.store.insert(item());
    ledgerPurgeText(t.d, { app: 'codex', sessionId: 'c-9' }, 5);
    assert.equal((t.store.getItem(mine.id)!.body as { text: string | null }).text, null);
    assert.equal((t.store.getItem(other.id)!.body as { text: string | null }).text, 'Which limit?');
  } finally { t.done(); }
});

test('the purge byte scan is meaningful: without secure_delete+VACUUM the marker survives', () => {
  const base = mkdtempSync(join(tmpdir(), 'aihub-m8-neg-'));
  try {
    const d = new DatabaseSync(join(base, 'x.sqlite'));
    d.exec("PRAGMA journal_mode=WAL; CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('NEGATIVE_MARKER_123'); DELETE FROM t;");
    const raw = readFileSync(join(base, 'x.sqlite')).toString('latin1') + readFileSync(join(base, 'x.sqlite-wal')).toString('latin1');
    assert.ok(raw.includes('NEGATIVE_MARKER_123'));
    d.close();
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('review M5: insertOnce turns a concurrent duplicate into inserted:false', () => {
  const t = db();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const [first] = extractFromRecords(claudeRecords, ctx(T));
    const [dup] = extractFromRecords(claudeRecords, ctx(T));
    const store = t.store as unknown as { db: { prepare(sql: string): unknown } };
    const real = store.db.prepare.bind(store.db);
    let raced = false;
    store.db.prepare = (sql: string) => {   // the check-read misses once, as if another writer raced it
      if (!raced && sql.startsWith('SELECT id, body FROM items WHERE task_id = ? AND dedupe_key')) { raced = true; t.store.insert(first); return { get: () => undefined }; }
      return real(sql);
    };
    const r = t.store.insertOnce(dup);
    assert.deepEqual([r.inserted, r.item.id], [false, first.id]);
  } finally { t.done(); }
});
