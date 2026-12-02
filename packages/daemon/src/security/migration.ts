// packages/daemon/src/security/migration.ts — the M5 schema migration (m5-policy.md §9). schema.ts appends it to MIGRATIONS
// with the next free version number at implementation time (2 if M5 is the first milestone after M3 to add one), plus a
// golden `test/fixtures/schema-v<N>.sql` (M3 migration-append rule). No imports, so schema.ts can import it without a cycle.
export const M5_MIGRATION_SQL = `
CREATE TABLE session_taint (
  app TEXT NOT NULL CHECK (app IN ('claude','codex','cursor')),
  session_id TEXT NOT NULL,
  from_offset INTEGER,
  from_at INTEGER,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app, session_id)
) STRICT;
ALTER TABLE sessions ADD COLUMN store_kind TEXT NOT NULL DEFAULT 'real' CHECK (store_kind IN ('synthetic','lab','real'));
ALTER TABLE records ADD COLUMN at_source TEXT NOT NULL DEFAULT 'recorded' CHECK (at_source IN ('recorded','fallback'));
ALTER TABLE audit ADD COLUMN audit_id TEXT;
ALTER TABLE audit ADD COLUMN kind TEXT;
ALTER TABLE audit ADD COLUMN surface TEXT;
ALTER TABLE audit ADD COLUMN bytes INTEGER;
CREATE UNIQUE INDEX audit_audit_id ON audit (audit_id);
CREATE INDEX records_session_offset ON records (app, session_id, source_offset);
`;
