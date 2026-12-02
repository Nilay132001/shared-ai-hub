// packages/daemon/src/ledger/schema.ts — M8 migration SQL (contract m8-ledger.md §4). Appended to MIGRATIONS in
// packages/daemon/src/schema.ts with the next free version (after M7's). Rebuilds M3's `items` (M8 is its only writer;
// the migration REFUSES to run if it holds any row) so that the immutable row carries no free text: text lives in
// `item_text`, which M5's retroactive taint and purge may delete (m5-policy §9, §2a of the M8 contract).
export const LEDGER_MIGRATION_SQL = `
ALTER TABLE tasks ADD COLUMN ticket_from TEXT CHECK (ticket_from IN ('branch','commit','prompt'));
ALTER TABLE tasks ADD COLUMN ticket_source TEXT;
ALTER TABLE tasks ADD COLUMN closed_at INTEGER;
CREATE UNIQUE INDEX tasks_one_active ON tasks (worktree) WHERE state = 'active';
CREATE TEMP TABLE m8_items_must_be_empty (n INTEGER NOT NULL CHECK (n = 0));
INSERT INTO m8_items_must_be_empty SELECT count(*) FROM items;
DROP TABLE m8_items_must_be_empty;
CREATE TABLE items_v2 (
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
  supersedes TEXT REFERENCES items_v2 (id),
  tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0,1)),
  dedupe_key TEXT,
  body TEXT NOT NULL,
  CHECK ((kind = 'work-item') = (state IS NOT NULL))
) STRICT;
DROP TABLE items;
ALTER TABLE items_v2 RENAME TO items;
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
`;
