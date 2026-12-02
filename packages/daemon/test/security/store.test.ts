// packages/daemon/test/security/store.test.ts — M5 migration on top of M3 schema v1; record storage; retroactive taint and
// the purge leave no content byte in the DB file, its WAL, or the FTS index — and say so honestly when another connection
// holds the WAL (review I6); content sinks (I7); gate enforcement on stored real-store rows (I7); rows without a recorded
// time are tainted too (I11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canary } from '../../../fixtures/src/secrets.ts';
import type { GateState } from '../../../core/src/security/gate-types.ts';
import { emptyTaint } from '../../../core/src/security/taint.ts';
import type { TaintState } from '../../../core/src/security/taint.ts';
import { openDb, schemaSql, userVersion } from '../../src/db.ts';
import { MIGRATIONS } from '../../src/schema.ts';
import type { ContentSink, PurgeScope, RecordRow } from '../../src/security/store.ts';
import { applyTaint, enforceGate, loadTaint, markStoreKind, purgeContent, storeKindOf, storeRecords } from '../../src/security/store.ts';
import { ftsHasSeedToken, scanDbFiles } from './scan.ts';

const SEED = 5309;
const dbFile = () => join(mkdtempSync(join(tmpdir(), 'aihub-m5-db-')), 'db', 'aihub.sqlite');
/** A per-row word with a distinct first letter: FTS5 stores it whole (no shared prefix), so raw bytes show it if kept. */
const word = (i: number) => `${String.fromCharCode(97 + (i % 26))}${SEED}q${i}`;
const rows = (n: number, from = 0): RecordRow[] => Array.from({ length: n }, (_, i) => ({
  recordId: `r${from + i}`, offset: (from + i + 1) * 100, at: 1000 + from + i, atSource: 'recorded', kind: 'user',
  text: `note ${canary(SEED, from + i)} ${word(from + i)} end`, tainted: 0,
}));
const rawWords = (file: string, ids: number[]) => {
  const bytes = [file, `${file}-wal`].filter(existsSync).map((f) => readFileSync(f).toString('latin1')).join('');
  return ids.filter((i) => bytes.includes(word(i)));
};
const tainted = (over: Partial<TaintState>): TaintState => ({ ...emptyTaint(), tainted: true, ...over,
  triggers: [{ reason: 'production-tool', offset: over.fromOffset ?? null, at: over.fromAt ?? null, spoolEventId: null, detail: { tool: 'psql' } }] });
const session = (db: DatabaseSync, app: string, id: string) => db.prepare(`INSERT INTO sessions (app, session_id, first_seen_at,
  last_activity_at, updated_at) VALUES (?, ?, 0, 0, 0)`).run(app, id);

test('the M5 migration applies on top of schema v1 and equals its golden (M3 rule D24)', () => {
  const db = openDb(dbFile(), MIGRATIONS.slice(0, 2));   // M6 appended migration 3 (Task 6.11)
  assert.equal(userVersion(db), 2);
  assert.equal(MIGRATIONS[1].version, 2, 'the M5 migration is version 2');
  assert.equal(schemaSql(db), readFileSync(new URL('../fixtures/schema-v2.sql', import.meta.url), 'utf8'));
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  for (const c of ['audit_id', 'kind', 'surface', 'bytes']) assert.ok(cols('audit').includes(c), c);
  assert.ok(cols('sessions').includes('store_kind') && cols('records').includes('at_source'));
  db.close();
});

test('migrating up from the previous golden (schema-v1.sql) gives the v2 golden, data kept (M3 rule D24)', () => {
  const file = dbFile();
  const v1 = openDb(file, []);
  v1.exec(readFileSync(new URL('../fixtures/schema-v1.sql', import.meta.url), 'utf8'));
  v1.exec('PRAGMA user_version = 1');
  v1.prepare("INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES ('spool:events.ndjson', 1, 42, 0)").run();
  session(v1, 'claude', 'old');
  v1.close();
  const db = openDb(file, MIGRATIONS.slice(0, 2));
  assert.equal(userVersion(db), 2);
  assert.equal(schemaSql(db), readFileSync(new URL('../fixtures/schema-v2.sql', import.meta.url), 'utf8'));
  assert.equal((db.prepare('SELECT offset FROM ingest_offsets').get() as { offset: number }).offset, 42);
  assert.equal(storeKindOf(db, 'claude', 'old'), 'real', 'existing sessions default to real (fail closed)');
  db.close();
});

test('storeRecords dedupes; store kind is persisted', () => {
  const db = openDb(dbFile());
  assert.equal(storeRecords(db, 'claude', 's-1', rows(3), 1), 3);
  assert.equal(storeRecords(db, 'claude', 's-1', rows(3), 2), 0);
  session(db, 'claude', 's-1');
  markStoreKind(db, 'claude', 's-1', 'lab');
  assert.equal(storeKindOf(db, 'claude', 's-1'), 'lab');
  assert.equal(storeKindOf(db, 'claude', 'missing'), 'real');
  db.close();
});

test('retroactive taint: rows at/after the taint point lose their text everywhere (file, WAL, FTS), durably', () => {
  const file = dbFile();
  const db = openDb(file);
  storeRecords(db, 'codex', 's-2', rows(6), 1);
  assert.deepEqual(scanDbFiles(file, SEED), [0, 1, 2, 3, 4, 5], 'positive control: the scanner sees stored canaries');
  assert.ok(ftsHasSeedToken(db, SEED));
  assert.deepEqual(applyTaint(db, 'codex', 's-2', tainted({ fromOffset: 300 }), 9), { changed: 4, durable: true });
  const left = db.prepare("SELECT record_id, tainted, text IS NULL AS gone FROM records WHERE session_id = 's-2' ORDER BY source_offset").all();
  assert.deepEqual(left.map((r) => [r.record_id, r.tainted, r.gone]), [['r0', 0, 0], ['r1', 0, 0], ['r2', 1, 1], ['r3', 1, 1], ['r4', 1, 1], ['r5', 1, 1]]);
  assert.deepEqual(scanDbFiles(file, SEED), [0, 1]);
  assert.deepEqual(rawWords(file, [0, 1, 2, 3, 4, 5]), [0, 1], 'no tainted term survives in old FTS segments (needs the rebuild)');
  assert.deepEqual(loadTaint(db, 'codex', 's-2')?.fromOffset, 300);
  db.close();
});

test('review I11: a time-based taint point also takes rows whose time was a fallback (Cursor has no timestamps)', () => {
  const db = openDb(dbFile());
  const r = rows(3).map((x, i) => (i === 0 ? x : { ...x, at: 0, atSource: 'fallback' as const }));
  storeRecords(db, 'cursor', 's-3', r, 1);
  assert.equal(applyTaint(db, 'cursor', 's-3', tainted({ fromAt: 5000 }), 2).changed, 2);
  const left = db.prepare("SELECT record_id, tainted FROM records WHERE session_id = 's-3' ORDER BY source_offset").all();
  assert.deepEqual(left.map((x) => [x.record_id, x.tainted]), [['r0', 0], ['r1', 1], ['r2', 1]]);
  db.close();
});

test('review I6: with another connection mid-read, purge reports busy (never success); once it ends, the purge is durable', () => {
  const file = dbFile();
  const db = openDb(file);
  storeRecords(db, 'claude', 's-4', rows(10), 1);
  const reader = new DatabaseSync(file, { readOnly: true });
  reader.exec('BEGIN');
  reader.prepare('SELECT COUNT(*) FROM records').get();              // holds a read snapshot, as an MCP request in flight
  const busy = purgeContent(db, 'all', [], 200);
  assert.equal(busy.ok ? 'claimed done' : busy.error, 'busy');
  const taintBusy = applyTaint(db, 'claude', 's-4', tainted({ fromOffset: 0 }), 3);
  reader.exec('COMMIT');
  reader.close();
  assert.equal(typeof taintBusy.durable, 'boolean');
  const done = purgeContent(db, 'all');
  assert.ok(done.ok && done.value.durable, JSON.stringify(done));
  assert.deepEqual(scanDbFiles(file, SEED), []);
  assert.deepEqual(rawWords(file, Array.from({ length: 10 }, (_, i) => i)), []);
  db.close();
});

/** A stand-in for M8's ledger hooks (m8-ledger v4 §2a): its own text table, cleared inside M5's transaction. */
function fakeLedger(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS fake_item_text (app TEXT, session_id TEXT, record_id TEXT, text TEXT)');
  const calls: string[] = [];
  const sink: ContentSink = {
    name: 'm8-ledger',
    retroTaint: (d, app, sessionId) => {
      calls.push(`taint ${app}:${sessionId} in-tx=${d.isTransaction}`);
      // M8 deletes the text of items resting on records that are NOW tainted: records.tainted must already be set
      return Number(d.prepare(`DELETE FROM fake_item_text WHERE app = ? AND session_id = ? AND record_id IN
        (SELECT record_id FROM records WHERE app = ? AND session_id = ? AND tainted = 1)`).run(app, sessionId, app, sessionId).changes);
    },
    purge: (d, scope) => {
      calls.push(`purge ${scope === 'all' ? 'all' : `${scope.app}:${scope.sessionId}`} in-tx=${d.isTransaction}`);
      return scope === 'all' ? Number(d.prepare('DELETE FROM fake_item_text').run().changes)
        : Number(d.prepare('DELETE FROM fake_item_text WHERE app = ? AND session_id = ?').run(scope.app, scope.sessionId).changes);
    },
  };
  const add = (app: string, sessionId: string, from: number, n: number) => {
    for (let i = from; i < from + n; i++) db.prepare('INSERT INTO fake_item_text VALUES (?, ?, ?, ?)').run(app, sessionId, `r${i}`, `ledger ${canary(SEED, i)}`);
  };
  return { sink, calls, add };
}

test('purge (history disable): no content byte survives in the DB file, the WAL or the FTS index — ledger text included', () => {
  const file = dbFile();
  const db = openDb(file);
  storeRecords(db, 'claude', 's-5', rows(20), 1);
  storeRecords(db, 'cursor', 's-6', rows(20, 20), 1);
  const ledger = fakeLedger(db);
  ledger.add('claude', 's-5', 0, 20);
  assert.equal(scanDbFiles(file, SEED).length, 40);
  const rep = purgeContent(db, 'all', [ledger.sink]);
  assert.deepEqual(rep, { ok: true, value: { rows: 40, sessions: 2, durable: true, sinks: { 'm8-ledger': 20 } } });
  assert.deepEqual(ledger.calls, ['purge all in-tx=true'], 'the hook runs inside the transaction, before the tail');
  assert.deepEqual(scanDbFiles(file, SEED), [], 'records and ledger text: no canary left in the DB file or WAL');
  assert.deepEqual(rawWords(file, Array.from({ length: 40 }, (_, i) => i)), []);
  assert.equal(ftsHasSeedToken(db, SEED), false);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n, 40, 'metadata rows kept');
  db.exec("INSERT INTO records_fts (records_fts) VALUES ('integrity-check')");
  db.close();
});

test('M8-C1: retro taint calls the ledger hook inside the transaction after records.tainted is set; its text bytes go too', () => {
  const file = dbFile();
  const db = openDb(file);
  storeRecords(db, 'codex', 's-7', rows(4), 1);
  const ledger = fakeLedger(db);
  ledger.add('codex', 's-7', 0, 4);
  const r = applyTaint(db, 'codex', 's-7', tainted({ fromOffset: 300 }), 9, [ledger.sink]);
  assert.deepEqual(r, { changed: 2, durable: true });
  assert.deepEqual(ledger.calls, ['taint codex:s-7 in-tx=true']);
  const left = (db.prepare("SELECT record_id FROM fake_item_text ORDER BY record_id").all() as { record_id: string }[]).map((x) => x.record_id);
  assert.deepEqual(left, ['r0', 'r1'], 'only items resting on now-tainted records lose their text');
  assert.deepEqual(scanDbFiles(file, SEED), [0, 1]);
  db.close();
});

test('review I7: enforceGate purges real-store content of every app whose gate is not open; sinks get each affected session', () => {
  const db = openDb(dbFile());
  const ledger = fakeLedger(db);
  for (const [app, id, kind] of [['claude', 'real-1', 'real'], ['codex', 'real-2', 'real'], ['claude', 'syn-1', 'synthetic'], ['cursor', 'lab-1', 'lab']] as const) {
    session(db, app, id);
    markStoreKind(db, app, id, kind);
    storeRecords(db, app, id, rows(2, id.length * 3), 1);
  }
  storeRecords(db, 'codex', 'no-session-row', rows(1, 40), 1);
  const claudeOnly = { state: 'open', file: { apps: ['claude'] } } as unknown as GateState;
  const r = enforceGate(db, claudeOnly, [ledger.sink]);
  assert.deepEqual(r, { ok: true, value: { purgedApps: ['codex'] } });
  const withText = (db.prepare('SELECT DISTINCT session_id FROM records WHERE text IS NOT NULL ORDER BY session_id').all() as { session_id: string }[]).map((x) => x.session_id);
  assert.deepEqual(withText, ['lab-1', 'real-1', 'syn-1'], 'codex real content (and a session without a sessions row) purged');
  assert.deepEqual(ledger.calls, ['purge codex:no-session-row in-tx=true', 'purge codex:real-2 in-tx=true']);
  assert.deepEqual(enforceGate(db, { state: 'invalid', reason: 'policy-hash-mismatch' }, [ledger.sink]), { ok: true, value: { purgedApps: ['claude'] } },
    'an invalid gate purges like a closed one');
  assert.deepEqual(enforceGate(db, { state: 'closed', why: 'no-gate' }), { ok: true, value: { purgedApps: [] } }, 'idempotent: nothing left');
  db.close();
});

test('review R-I4: enforceGate purges the sinks even when records were already cleared (e.g. by the CLI disable path)', () => {
  const file = dbFile();
  const db = openDb(file);
  session(db, 'claude', 'real-9');
  markStoreKind(db, 'claude', 'real-9', 'real');
  storeRecords(db, 'claude', 'real-9', rows(2), 1);
  const ledger = fakeLedger(db);
  ledger.add('claude', 'real-9', 0, 2);
  assert.ok(purgeContent(db, 'all').ok, 'a purge without sinks clears records only');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM fake_item_text').get() as { n: number }).n, 2);
  assert.deepEqual(enforceGate(db, { state: 'closed', why: 'no-gate' }, [ledger.sink]), { ok: true, value: { purgedApps: ['claude'] } });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM fake_item_text').get() as { n: number }).n, 0);
  assert.deepEqual(scanDbFiles(file, SEED), [], 'no ledger text bytes left either');
  assert.deepEqual(enforceGate(db, { state: 'closed', why: 'no-gate' }, [ledger.sink]), { ok: true, value: { purgedApps: [] } });
  db.close();
});
