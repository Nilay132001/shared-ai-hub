// packages/daemon/src/schema.ts — SQLite schema migrations (contract: m3-interfaces.md §3). The schema version is
// `PRAGMA user_version`.
// Migration-append rule (for M4+): a released migration is never edited; a later milestone appends
// `{ version: <previous + 1>, sql }` to MIGRATIONS (taking the next free number when it is implemented, and recording it
// in its contract), adds `test/fixtures/schema-v<N>.sql` as the golden for its version and a test that migrates up from
// the previous golden. The v1 golden (test/fixtures/schema-v1.sql) fails the build if migration 1 changes.
// `events` is APPEND-ONLY: `seq` (AUTOINCREMENT, never reused or renumbered, also not by VACUUM) is the cursor for
// consumers such as M6; triggers reject every UPDATE and DELETE, and `events_no_replace` turns ANY insert of an existing
// id into a no-op (also `INSERT OR REPLACE` / `REPLACE INTO` on a connection without `recursive_triggers`). Never
// insert `seq` explicitly or touch `sqlite_sequence`; only migrations may. A milestone that ever needs to delete events
// must append a migration that changes this rule, with Nilay's approval.
import { M5_MIGRATION_SQL } from './security/migration.ts';
import { M6_MIGRATION_SQL } from './snapshots/catalog.ts';
import { ATTRIBUTION_MIGRATION_SQL } from './attribution/schema.ts';
import { LEDGER_MIGRATION_SQL } from './ledger/schema.ts';
import { M9_MIGRATION_SQL } from './takeover/store.ts';
export interface Migration { version: number; sql: string }

const V1 = `
CREATE TABLE sessions (
  app TEXT NOT NULL CHECK (app IN ('claude','codex','cursor')),
  session_id TEXT NOT NULL,
  worktree TEXT,
  cwd TEXT,
  transcript_path TEXT,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','idle','interrupted','ended')),
  access TEXT NOT NULL DEFAULT 'restricted' CHECK (access IN ('restricted','internal','open')),
  first_seen_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app, session_id)
) STRICT;

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  at INTEGER NOT NULL,
  app TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event TEXT NOT NULL,
  worktree TEXT,
  tool TEXT,
  payload TEXT NOT NULL,
  source TEXT NOT NULL,
  source_offset INTEGER NOT NULL,
  ingested_at INTEGER NOT NULL
) STRICT;
CREATE INDEX events_session ON events (app, session_id, at);
CREATE TRIGGER events_no_replace BEFORE INSERT ON events WHEN EXISTS (SELECT 1 FROM events WHERE id = NEW.id) BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only: UPDATE rejected');
END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only: DELETE rejected');
END;

CREATE TABLE records (
  id INTEGER PRIMARY KEY,
  app TEXT NOT NULL,
  session_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  source_offset INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0,1)),
  ingested_at INTEGER NOT NULL,
  UNIQUE (app, session_id, record_id)
) STRICT;

CREATE VIRTUAL TABLE records_fts USING fts5(text, content='records', content_rowid='id');
CREATE TRIGGER records_ai AFTER INSERT ON records WHEN new.text IS NOT NULL BEGIN
  INSERT INTO records_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER records_ad AFTER DELETE ON records WHEN old.text IS NOT NULL BEGIN
  INSERT INTO records_fts (records_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER records_au AFTER UPDATE OF text ON records BEGIN
  INSERT INTO records_fts (records_fts, rowid, text) SELECT 'delete', old.id, old.text WHERE old.text IS NOT NULL;
  INSERT INTO records_fts (rowid, text) SELECT new.id, new.text WHERE new.text IS NOT NULL;
END;

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  worktree TEXT NOT NULL,
  ref TEXT NOT NULL,
  commit_sha TEXT,
  at INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('ok','partial','failed'))
) STRICT;

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  worktree TEXT NOT NULL,
  branch TEXT,
  ticket TEXT,
  state TEXT NOT NULL CHECK (state IN ('active','closed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('done','probably-done','uncertain','remaining')),
  provenance TEXT NOT NULL CHECK (provenance IN ('recorded','declared','inferred')),
  source_app TEXT NOT NULL,
  source_session TEXT NOT NULL,
  source_record TEXT,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
  text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE leases (
  worktree TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  session_id TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  calling_app TEXT NOT NULL,
  provider TEXT NOT NULL,
  items TEXT NOT NULL,
  reason TEXT NOT NULL
) STRICT;

CREATE TABLE ingest_offsets (
  source TEXT PRIMARY KEY,
  inode INTEGER,
  offset INTEGER NOT NULL CHECK (offset >= 0),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE quarantine (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  inode INTEGER,
  offset INTEGER NOT NULL,
  length INTEGER NOT NULL,
  reason TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  sample TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (source, inode, offset)
) STRICT;
`;

export const MIGRATIONS: readonly Migration[] = Object.freeze([{ version: 1, sql: V1 }, { version: 2, sql: M5_MIGRATION_SQL }, { version: 3, sql: M6_MIGRATION_SQL }, { version: 4, sql: ATTRIBUTION_MIGRATION_SQL }, { version: 5, sql: LEDGER_MIGRATION_SQL }, { version: 6, sql: M9_MIGRATION_SQL }]);
export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
