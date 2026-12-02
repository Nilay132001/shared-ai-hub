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
  updated_at INTEGER NOT NULL, store_kind TEXT NOT NULL DEFAULT 'real' CHECK (store_kind IN ('synthetic','lab','real')),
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
  ingested_at INTEGER NOT NULL, at_source TEXT NOT NULL DEFAULT 'recorded' CHECK (at_source IN ('recorded','fallback')),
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
, repo_id TEXT, worktree_path TEXT, session_app TEXT, session_id TEXT, spool_event_id TEXT, head TEXT, branch TEXT, tree_sha TEXT, report_ref TEXT, counts TEXT NOT NULL DEFAULT '{}', integrity TEXT NOT NULL DEFAULT 'unverified' CHECK (integrity IN ('ok','unverified','failed')), trigger_detail TEXT) STRICT;
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  worktree TEXT NOT NULL,
  branch TEXT,
  ticket TEXT,
  state TEXT NOT NULL CHECK (state IN ('active','closed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
, ticket_from TEXT CHECK (ticket_from IN ('branch','commit','prompt')), ticket_source TEXT, closed_at INTEGER) STRICT;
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
, audit_id TEXT, kind TEXT, surface TEXT, bytes INTEGER) STRICT;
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
CREATE TABLE session_taint (
  app TEXT NOT NULL CHECK (app IN ('claude','codex','cursor')),
  session_id TEXT NOT NULL,
  from_offset INTEGER,
  from_at INTEGER,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app, session_id)
) STRICT;
CREATE UNIQUE INDEX audit_audit_id ON audit (audit_id);
CREATE INDEX records_session_offset ON records (app, session_id, source_offset);
CREATE INDEX snapshots_worktree_at ON snapshots (worktree, at);
CREATE TABLE snapshot_pins (
  id INTEGER PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES snapshots (id),
  reason TEXT NOT NULL CHECK (reason IN ('handoff','pre-risky-command','user','pre-restore','interrupted')),
  task_id TEXT,
  until INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (snapshot_id, reason, task_id)
) STRICT;
CREATE TABLE snapshot_restore_marks (
  worktree TEXT NOT NULL,
  path TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  until INTEGER NOT NULL,
  PRIMARY KEY (worktree, path)
) STRICT;
CREATE TABLE attributions (
  id TEXT PRIMARY KEY,
  worktree TEXT NOT NULL,
  path TEXT NOT NULL,
  at INTEGER NOT NULL,
  change TEXT NOT NULL CHECK (change IN ('created','modified','removed','renamed')),
  content_sha256 TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('agent-edit-tool','agent-shell-window','agent-mcp','cursor-tab','hub-restore','unknown')),
  source_app TEXT,
  source_session TEXT,
  confidence TEXT NOT NULL CHECK (confidence IN ('exact','window','none')),
  alert TEXT NOT NULL DEFAULT 'none' CHECK (alert IN ('none','revert','conflict','revert+conflict')),
  body TEXT NOT NULL
) STRICT;
CREATE INDEX attributions_path ON attributions (worktree, path, at);
CREATE INDEX attributions_alert ON attributions (alert, at) WHERE alert <> 'none';
CREATE TRIGGER attributions_immutable BEFORE UPDATE ON attributions BEGIN SELECT RAISE(ABORT, 'attributions are immutable'); END;
CREATE TABLE fswatch_state (
  worktree TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  last_event_id TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0,
  rescan_needed INTEGER NOT NULL DEFAULT 0 CHECK (rescan_needed IN (0,1)),
  device_uuid TEXT,
  clean_stop INTEGER NOT NULL DEFAULT 0 CHECK (clean_stop IN (0,1)),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX tasks_one_active ON tasks (worktree) WHERE state = 'active';
CREATE TABLE "items" (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  kind TEXT NOT NULL CHECK (kind IN ('user-request','plan','plan-step','decision','commit','test-run','diff','work-item','open-question')),
  state TEXT CHECK (state IN ('done','probably-done','uncertain','remaining')),
  provenance TEXT NOT NULL CHECK (provenance IN ('recorded','declared','inferred')),
  source_app TEXT,
  source_session TEXT,
  source_record TEXT,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
  text TEXT CHECK (text IS NULL),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  supersedes TEXT REFERENCES "items" (id),
  tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0,1)),
  dedupe_key TEXT,
  body TEXT NOT NULL,
  CHECK ((kind = 'work-item') = (state IS NOT NULL))
) STRICT;
CREATE INDEX items_task ON items (task_id, created_at);
CREATE INDEX items_supersedes ON items (supersedes) WHERE supersedes IS NOT NULL;
CREATE UNIQUE INDEX items_dedupe ON items (task_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE TRIGGER items_immutable BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'ledger items are immutable'); END;
CREATE TRIGGER items_no_delete BEFORE DELETE ON items BEGIN SELECT RAISE(ABORT, 'ledger items are never deleted'); END;
CREATE TABLE item_sources (
  item_id TEXT NOT NULL REFERENCES items (id),
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,
  app TEXT,
  session_id TEXT,
  record_id TEXT,
  at INTEGER,
  body TEXT NOT NULL,
  PRIMARY KEY (item_id, ord)
) STRICT;
CREATE INDEX item_sources_session ON item_sources (app, session_id);
CREATE TRIGGER item_sources_immutable BEFORE UPDATE ON item_sources BEGIN SELECT RAISE(ABORT, 'item sources are immutable'); END;
CREATE TRIGGER item_sources_no_delete BEFORE DELETE ON item_sources BEGIN SELECT RAISE(ABORT, 'item sources are never deleted'); END;
CREATE TABLE item_text (
  item_id TEXT NOT NULL REFERENCES items (id),
  field TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (item_id, field)
) STRICT;
CREATE TRIGGER item_text_no_update BEFORE UPDATE ON item_text BEGIN SELECT RAISE(ABORT, 'item text is never rewritten'); END;
CREATE TABLE item_taint (
  item_id TEXT PRIMARY KEY REFERENCES items (id),
  at INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('retro-taint','purge'))
) STRICT;
CREATE TABLE handoffs (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  worktree TEXT NOT NULL,
  task_id TEXT,
  to_app TEXT NOT NULL CHECK (to_app IN ('claude','codex','cursor')),
  to_session TEXT,
  from_app TEXT CHECK (from_app IS NULL OR from_app IN ('claude','codex','cursor')),
  from_session TEXT,
  status TEXT NOT NULL CHECK (status IN ('complete','degraded','refused')),
  handoff TEXT NOT NULL CHECK (handoff IN ('complete','incomplete')),
  failed_checks TEXT NOT NULL,
  audit_id TEXT,
  CHECK ((status = 'complete') = (handoff = 'complete'))
) STRICT;
CREATE INDEX handoffs_worktree ON handoffs (worktree, at);
CREATE TABLE packet_builds (
  worktree TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,          -- newest M3 events.seq of this worktree the build included (ingest order, review I2)
  built_at INTEGER NOT NULL
) STRICT;
