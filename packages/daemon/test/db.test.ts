import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, openDb, schemaSql, SchemaTooNewError, tx, userVersion } from '../src/db.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../src/schema.ts';
import { tempHome } from './helpers.ts';

const GOLDEN = readFileSync(new URL('./fixtures/schema-v1.sql', import.meta.url), 'utf8');
const dbFile = () => join(tempHome(), 'db', 'aihub.sqlite');

// Version-agnostic (D24): later milestones append migrations without editing these tests. "Current" = the last
// migration's version; v1 itself stays pinned by the golden file and the exact table/column set below.
const V1_ONLY = MIGRATIONS.slice(0, 1);

test('current schema version is ≥ 1 and equals the last migration; a fresh DB migrates to it with WAL and foreign keys on', () => {
  assert.equal(MIGRATIONS[0].version, 1);
  assert.ok(SCHEMA_VERSION >= 1);
  assert.equal(SCHEMA_VERSION, MIGRATIONS[MIGRATIONS.length - 1].version);
  const db = openDb(dbFile());
  assert.equal(userVersion(db), SCHEMA_VERSION);
  assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
  db.close();
});

test('v1 is frozen: with only migration 1 applied, the schema equals the v1 golden and the exact v1 table/column set', () => {
  const db = openDb(dbFile(), V1_ONLY);
  assert.equal(userVersion(db), 1);
  assert.equal(schemaSql(db), GOLDEN);
  const V1_TABLES: Record<string, string[]> = {
    sessions: ['app', 'session_id', 'worktree', 'cwd', 'transcript_path', 'state', 'access', 'first_seen_at', 'last_activity_at', 'ended_at', 'updated_at'],
    events: ['seq', 'id', 'at', 'app', 'session_id', 'event', 'worktree', 'tool', 'payload', 'source', 'source_offset', 'ingested_at'],
    records: ['id', 'app', 'session_id', 'record_id', 'source_offset', 'at', 'kind', 'text', 'tainted', 'ingested_at'],
    records_fts: ['text'],
    snapshots: ['id', 'worktree', 'ref', 'commit_sha', 'at', 'trigger', 'pinned', 'status'],
    tasks: ['id', 'repo', 'worktree', 'branch', 'ticket', 'state', 'created_at', 'updated_at'],
    items: ['id', 'task_id', 'kind', 'state', 'provenance', 'source_app', 'source_session', 'source_record', 'verified', 'text', 'created_at', 'updated_at'],
    leases: ['worktree', 'app', 'session_id', 'acquired_at', 'heartbeat_at', 'expires_at'],
    audit: ['id', 'at', 'calling_app', 'provider', 'items', 'reason'],
    ingest_offsets: ['source', 'inode', 'offset', 'updated_at'],
    quarantine: ['id', 'source', 'inode', 'offset', 'length', 'reason', 'sha256', 'sample', 'at'],
  };
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'records_fts_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(tables, Object.keys(V1_TABLES).sort());
  for (const [t, cols] of Object.entries(V1_TABLES)) {
    assert.deepEqual((db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name), cols, `v1 columns of ${t}`);
  }
  db.close();
});

test('every master-plan table exists at the current version', () => {
  const db = openDb(dbFile());
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table')").all() as { name: string }[]).map((r) => r.name);
  for (const t of ['sessions', 'records', 'events', 'snapshots', 'tasks', 'items', 'leases', 'audit', 'ingest_offsets', 'records_fts', 'quarantine']) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  db.close();
});

test('migrate up from a v1 fixture to the current version, data kept; a further migration applies on top', () => {
  const file = dbFile();
  const fixture = openDb(file, []);                 // empty DB, then the golden v1 SQL as a frozen fixture
  fixture.exec(GOLDEN);
  fixture.exec('PRAGMA user_version = 1');
  fixture.prepare("INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES ('spool:events.ndjson', 1, 42, 0)").run();
  fixture.close();

  const db = openDb(file);                          // runs every migration after v1
  assert.equal(userVersion(db), SCHEMA_VERSION);
  assert.deepEqual(migrate(db), { from: SCHEMA_VERSION, to: SCHEMA_VERSION }, 'a second run is a no-op');
  assert.equal((db.prepare('SELECT offset FROM ingest_offsets').get() as { offset: number }).offset, 42);
  const next = [...MIGRATIONS, { version: SCHEMA_VERSION + 1, sql: 'ALTER TABLE sessions ADD COLUMN label_test_only TEXT;' }];
  assert.deepEqual(migrate(db, next), { from: SCHEMA_VERSION, to: SCHEMA_VERSION + 1 });
  assert.equal((db.prepare('SELECT offset FROM ingest_offsets').get() as { offset: number }).offset, 42);
  db.close();
});

test('a failing migration rolls back completely and leaves the version unchanged', () => {
  const db = openDb(dbFile());
  const bad = [...MIGRATIONS, { version: SCHEMA_VERSION + 1, sql: 'CREATE TABLE extra_test_only (x INTEGER); CREATE TABLE sessions (x INTEGER);' }];
  assert.throws(() => migrate(db, bad), /already exists/);
  assert.equal(userVersion(db), SCHEMA_VERSION);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'extra_test_only'").get(), undefined);
  db.close();
});

test('a database newer than this daemon is refused', () => {
  const file = dbFile();
  const raw = openDb(file);
  raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  raw.close();
  assert.throws(() => openDb(file), SchemaTooNewError);
});

test('records_fts follows inserts, updates and deletes; NULL text is not indexed', () => {
  const db = openDb(dbFile(), V1_ONLY);              // v1-shaped rows are tested at v1 (later migrations may tighten tables)
  const ins = db.prepare("INSERT INTO records (app, session_id, record_id, source_offset, at, kind, text, ingested_at) VALUES ('claude', 's', ?, 0, 0, 'user', ?, 0)");
  ins.run('r1', 'synthetic lighthouse keeper');
  ins.run('r2', null);
  const hits = (q: string) => (db.prepare('SELECT rowid FROM records_fts WHERE records_fts MATCH ?').all(q) as unknown[]).length;
  assert.equal(hits('lighthouse'), 1);
  db.prepare("UPDATE records SET text = 'synthetic harbour pilot' WHERE record_id = 'r1'").run();
  assert.equal(hits('lighthouse'), 0);
  assert.equal(hits('harbour'), 1);
  db.prepare("UPDATE records SET text = 'now indexed' WHERE record_id = 'r2'").run();
  assert.equal(hits('indexed'), 1);
  db.prepare("DELETE FROM records WHERE record_id = 'r1'").run();
  assert.equal(hits('harbour'), 0);
  db.exec("INSERT INTO records_fts (records_fts) VALUES ('integrity-check')");
  db.close();
});

test('constraints: bad enum values and orphan items are rejected; tx rolls back on throw', () => {
  const db = openDb(dbFile(), V1_ONLY);              // v1-shaped rows are tested at v1
  assert.throws(() => db.prepare("INSERT INTO sessions (app, session_id, first_seen_at, last_activity_at, updated_at) VALUES ('vim', 's', 0, 0, 0)").run(), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO items (id, task_id, kind, state, provenance, source_app, source_session, created_at, updated_at) VALUES ('i', 'no-task', 'k', 'done', 'recorded', 'claude', 's', 0, 0)").run(), /FOREIGN KEY/);
  assert.throws(() => tx(db, () => {
    db.prepare("INSERT INTO ingest_offsets (source, offset, updated_at) VALUES ('x', 1, 0)").run();
    throw new Error('abort');
  }), /abort/);
  assert.equal(db.prepare("SELECT 1 FROM ingest_offsets WHERE source = 'x'").get(), undefined);
  db.close();
});

test('a second connection reads while a write transaction is open (WAL)', () => {
  const file = dbFile();
  const w = openDb(file, V1_ONLY);
  const r = new DatabaseSync(file, { readOnly: true });
  w.exec('BEGIN IMMEDIATE');
  w.prepare("INSERT INTO ingest_offsets (source, offset, updated_at) VALUES ('y', 1, 0)").run();
  assert.equal(r.prepare('SELECT count(*) AS n FROM ingest_offsets').get()!.n, 0);
  w.exec('COMMIT');
  assert.equal(r.prepare('SELECT count(*) AS n FROM ingest_offsets').get()!.n, 1);
  r.close();
  w.close();
});

test('events is append-only: seq increases in insert order, a duplicate id is ignored (dedupe path), UPDATE and DELETE are rejected, REPLACE is a no-op', () => {
  const db = openDb(dbFile(), V1_ONLY);              // v1-shaped events rows; the triggers' survival is checked at the current version below
  const ins = (id: string) => db.prepare(`INSERT OR IGNORE INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?, 0, 'claude', 's', 'PreToolUse', NULL, NULL, '{}', 'spool:events.ndjson', 0, 0)`).run(id);
  assert.equal(ins('b').changes, 1);
  assert.equal(ins('a').changes, 1);
  assert.equal(ins('b').changes, 0, 'duplicate id → ignored, exactly the ingester\'s dedupe path');
  assert.equal(ins('c').changes, 1);
  const rows = db.prepare('SELECT seq, id FROM events ORDER BY seq').all() as { seq: number; id: string }[];
  assert.deepEqual(rows.map((r) => r.id), ['b', 'a', 'c'], 'seq order = insert order, not id order');
  assert.ok(rows.every((r, i) => i === 0 || r.seq > rows[i - 1].seq));
  assert.throws(() => db.prepare("UPDATE events SET event = 'x' WHERE id = 'a'").run(), /append-only: UPDATE rejected/);
  assert.throws(() => db.prepare("DELETE FROM events WHERE id = 'a'").run(), /append-only: DELETE rejected/);
  assert.equal(db.prepare(`INSERT OR REPLACE INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at)
    VALUES ('a', 1, 'claude', 's', 'Stop', '{}', 'x', 0, 0)`).run().changes, 0, 'INSERT OR REPLACE of an existing id is a no-op');
  assert.equal(db.prepare(`INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at)
    VALUES ('c', 1, 'claude', 's', 'Stop', '{}', 'x', 0, 0)`).run().changes, 0, 'a plain duplicate insert is a no-op too');
  assert.deepEqual((db.prepare('SELECT seq, id FROM events ORDER BY seq').all() as { seq: number; id: string }[]).map((r) => ({ ...r })), rows.map((r) => ({ ...r })), 'nothing changed');
  db.close();
});

test('seq is never reused or renumbered: AUTOINCREMENT high-water mark survives VACUUM and a reopen', () => {
  const file = dbFile();
  const db = openDb(file, V1_ONLY);
  const ins = db.prepare(`INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at)
    VALUES (?, 0, 'claude', 's', 'e', '{}', 'x', 0, 0)`);
  for (let i = 0; i < 5; i++) ins.run(`e${i}`);
  db.exec('VACUUM');
  db.close();
  const db2 = openDb(file, V1_ONLY);
  db2.prepare(`INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at)
    VALUES ('e5', 0, 'claude', 's', 'e', '{}', 'x', 0, 0)`).run();
  assert.deepEqual((db2.prepare('SELECT seq FROM events ORDER BY seq').all() as { seq: number }[]).map((r) => r.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal((db2.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number }).seq, 6);
  db2.close();
});

test('migration-append rule: versions are 1, 2, 3, … with no gaps, and each golden equals the schema after migrations 1..N', () => {
  MIGRATIONS.forEach((m, i) => assert.equal(m.version, i + 1, `migration ${i} has version ${m.version}`));
  for (let n = 1; n <= MIGRATIONS.length; n++) {
    const golden = readFileSync(new URL(`./fixtures/schema-v${n}.sql`, import.meta.url), 'utf8');
    const db = openDb(dbFile(), MIGRATIONS.slice(0, n));
    assert.equal(userVersion(db), n);
    assert.equal(schemaSql(db), golden, `test/fixtures/schema-v${n}.sql must equal the schema after migrations 1..${n}`);
    db.close();
  }
});

test('append-only holds on a RAW connection without recursive_triggers: REPLACE INTO / INSERT OR REPLACE / UPSERT change nothing', () => {
  const file = dbFile();
  const init = openDb(file, V1_ONLY);
  const ins = `INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at) VALUES (?, 0, 'claude', 's', 'e', '{"n":0}', 'x', 0, 0)`;
  init.prepare(ins).run('a');
  init.prepare(ins).run('b');
  init.close();
  const raw = new DatabaseSync(file);                       // no recursive_triggers, no openDb
  assert.equal((raw.prepare('PRAGMA recursive_triggers').get() as { recursive_triggers: number }).recursive_triggers, 0);
  const before = raw.prepare('SELECT seq, id, payload FROM events ORDER BY seq').all();
  for (const verb of ['INSERT OR REPLACE INTO', 'REPLACE INTO']) {
    assert.equal(raw.prepare(`${verb} events (id, at, app, session_id, event, payload, source, source_offset, ingested_at) VALUES ('a', 9, 'claude', 's', 'e', '{"n":9}', 'x', 0, 0)`).run().changes, 0, verb);
  }
  const upsert = (id: string) => raw.prepare(`INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at) VALUES (?, 9, 'claude', 's', 'e', '{}', 'x', 0, 0)
    ON CONFLICT (id) DO UPDATE SET payload = '{"n":9}'`).run(id).changes;
  assert.equal(upsert('a'), 0, 'an upsert on an existing id is ignored before any update can run');
  assert.equal(upsert('fresh'), 1, 'a new id still inserts normally');
  assert.throws(() => raw.prepare("UPDATE OR REPLACE events SET payload = '{}' WHERE id = 'b'").run(), /append-only: UPDATE rejected/);
  assert.throws(() => raw.prepare("DELETE FROM events WHERE id = 'b'").run(), /append-only: DELETE rejected/);
  assert.deepEqual(raw.prepare("SELECT seq, id, payload FROM events WHERE id IN ('a', 'b') ORDER BY seq").all(), before);
  raw.close();
});

test('every migration keeps the append-only and FTS triggers: they exist unchanged at the current version', () => {
  const v1 = openDb(dbFile(), V1_ONLY);
  const cur = openDb(dbFile());
  const triggers = (db: DatabaseSync) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('events_no_replace', 'events_no_update', 'events_no_delete', 'records_ai', 'records_ad', 'records_au') ORDER BY name").all();
  assert.equal(triggers(v1).length, 6);
  assert.deepEqual(triggers(cur), triggers(v1), 'a later migration must not drop or rewrite these triggers');
  v1.close();
  cur.close();
});
