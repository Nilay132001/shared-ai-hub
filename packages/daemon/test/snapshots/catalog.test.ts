// packages/daemon/test/snapshots/catalog.test.ts — the M6 migration on top of M3 schema v1; pins and task release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openDb, userVersion } from '../../src/db.ts';
import { Catalog } from '../../src/snapshots/catalog.ts';
import type { SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { M6_MIGRATIONS, PRE_M6_MIGRATIONS as MIGRATIONS } from './helpers.ts';

const row = (id: string, at: number): SnapshotRow => ({ v: 1, id, repoId: 'r'.repeat(64), worktree: 'w'.repeat(64), worktreePath: '/w',
  ref: `refs/snap/${'w'.repeat(64)}/${id}`, commit: 'c'.repeat(40), tree: 't'.repeat(40), reportRef: `refs/snap-report/${'w'.repeat(64)}/${id}`,
  capturedAt: at, trigger: 'user', session: { app: 'claude', sessionId: 's' }, spoolEventId: null, head: null, branch: 'main',
  counts: { protected: 1, excluded: 0, 'excluded-but-tracked': 0, partial: 0 }, status: 'ok', integrity: 'ok', pins: [], detail: null });

test('catalog: migration upgrades an existing v1 database in place; schema version advances by one', () => {
  const file = join(makeTempRoot('cat'), 'aihub.sqlite');
  const v1 = openDb(file, MIGRATIONS);
  v1.prepare("INSERT INTO snapshots (id, worktree, ref, at, trigger, status) VALUES ('OLD', 'w', 'refs/x', 1, 'user', 'ok')").run();
  v1.close();
  const db = openDb(file, M6_MIGRATIONS.slice(0, MIGRATIONS.length + 1));   // pinned to M6 (M7 appended migration 4)
  assert.equal(userVersion(db), MIGRATIONS.length + 1);
  const old = db.prepare("SELECT integrity, counts FROM snapshots WHERE id = 'OLD'").get() as { integrity: string; counts: string };
  assert.deepEqual({ ...old }, { integrity: 'unverified', counts: '{}' });
});

test('catalog: insert/get round trip, pins keep `pinned` in sync, one pin row per (reason, task), task release sets until', () => {
  const db = openDb(join(makeTempRoot('cat2'), 'aihub.sqlite'), M6_MIGRATIONS);
  const c = new Catalog(db);
  c.insert({ ...row('A', 10), pins: [{ reason: 'handoff', task: 'T1', until: null }] }, 10);
  c.insert(row('B', 20), 20);
  assert.deepEqual(c.get('A')!.pins, [{ reason: 'handoff', task: 'T1', until: null }]);
  assert.equal(c.latest('w'.repeat(64))!.id, 'B');
  assert.equal(c.pin('B', 'user', null, 30), true);
  assert.equal(c.pin('B', 'user', null, 31), true);
  assert.equal(c.get('B')!.pins.length, 1, 'NULL task ids do not duplicate');
  assert.equal((db.prepare("SELECT pinned FROM snapshots WHERE id = 'B'").get() as { pinned: number }).pinned, 1);
  c.unpin('B', 'user', null);
  assert.equal((db.prepare("SELECT pinned FROM snapshots WHERE id = 'B'").get() as { pinned: number }).pinned, 0);
  assert.equal(c.releaseTaskPins('T1', 999), 1);
  assert.equal(c.get('A')!.pins[0].until, 999);
  assert.equal(c.pin('NOPE', 'user', null, 1), false);
  c.remove(['A']);
  assert.equal(c.get('A'), null);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM snapshot_pins').get() as { n: number }).n, 0);
});

test('6.11: the M6 migration is version 3 in MIGRATIONS; migrating up from the v2 golden gives the v3 golden, data kept', async () => {
  const { readFileSync } = await import('node:fs');
  const { schemaSql } = await import('../../src/db.ts');
  const { MIGRATIONS: ALL, SCHEMA_VERSION } = await import('../../src/schema.ts');
  assert.equal(ALL[2].version, 3);
  assert.ok(SCHEMA_VERSION >= 3);   // M7 appended migration 4; this test stays pinned to v3
  const V3 = ALL.slice(0, 3);
  const file = join(makeTempRoot('cat-v3'), 'aihub.sqlite');
  const v2 = openDb(file, []);
  v2.exec(readFileSync(new URL('../fixtures/schema-v2.sql', import.meta.url), 'utf8'));
  v2.exec('PRAGMA user_version = 2');
  v2.prepare("INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES ('spool:events.ndjson', 1, 42, 0)").run();
  v2.close();
  const db = openDb(file, V3);
  assert.equal(userVersion(db), 3);
  assert.equal(schemaSql(db), readFileSync(new URL('../fixtures/schema-v3.sql', import.meta.url), 'utf8'));
  assert.equal((db.prepare('SELECT offset FROM ingest_offsets').get() as { offset: number }).offset, 42);
  db.close();
});
