// packages/daemon/src/attribution/schema.ts — M7 migration SQL (contract m7-attribution.md §4). Appended to
// MIGRATIONS in packages/daemon/src/schema.ts with the next free version number (after M6's). M7 adds no index to M3's
// `events`: an extra index measurably slowed M3's backlog ingest, so spool events are read by `seq` (spool-window.ts).
export const ATTRIBUTION_MIGRATION_SQL = `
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
`;
