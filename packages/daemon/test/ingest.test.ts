import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import { encodeFrame } from '../../core/src/frame.ts';
import { openDb } from '../src/db.ts';
import { ingestSpool, spoolSource } from '../src/ingest.ts';
import { checkSpoolRecord } from '../src/spool-record.ts';
import { tempHome } from './helpers.ts';
import { idOf, spoolLine, spoolRecord } from './spool-fixtures.ts';

function setup() {
  const home = tempHome();
  mkdirSync(join(home, 'spool'));
  const file = join(home, 'spool', 'events.ndjson');
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  return { home, file, db };
}
const count = (db: DatabaseSync, sql: string) => (db.prepare(sql).get() as { n: number }).n;
const offsetOf = (db: DatabaseSync, file: string) => (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(spoolSource(file)) as { offset: number } | undefined)?.offset;

test('checkSpoolRecord: accepts the M2 v1 record, rejects each broken required field', () => {
  assert.equal(checkSpoolRecord(spoolRecord({ seq: 1 })).ok, true);
  const cases: [string, unknown][] = [['id', 'xyz'], ['at', -1], ['app', 'vim'], ['session', { app: 'codex', sessionId: 's', transcriptPath: null }],
    ['event', ''], ['worktree', 'abc'], ['cwd', null], ['tool', 3], ['shape', [1]], ['decision', 'maybe'], ['reason', 1],
    ['paths', 'x'], ['clone', 2], ['flags', null], ['hook', { pid: 1 }]];
  for (const [field, value] of cases) {
    const r = checkSpoolRecord({ ...spoolRecord({ seq: 1 }), [field]: value });
    assert.deepEqual(r, { ok: false, reason: 'bad-schema', field }, field);
  }
  assert.deepEqual(checkSpoolRecord({ ...spoolRecord({ seq: 1 }), v: 2 }), { ok: false, reason: 'unknown-version', field: 'v' });
  assert.equal(checkSpoolRecord({ ...spoolRecord({ seq: 1 }), extra: 'kept' }).ok, true, 'unknown extra keys are tolerated');
});

test('missing spool file: nothing ingested, no error', () => {
  const { file, db } = setup();
  assert.deepEqual(ingestSpool(db, file), { lines: 0, inserted: 0, duplicates: 0, quarantined: 0, offset: 0, size: 0, reset: false, more: false, unknownKeys: 0 });
});

test('valid lines are ingested once; offset ends at the file size; a second pass reads nothing', () => {
  const { file, db } = setup();
  writeFileSync(file, [1, 2, 3].map((seq) => spoolLine({ seq })).join(''));
  const s1 = ingestSpool(db, file);
  assert.equal(s1.inserted, 3);
  assert.equal(s1.offset, s1.size);
  assert.equal(offsetOf(db, file), s1.size);
  assert.deepEqual(ingestSpool(db, file), { ...s1, lines: 0, inserted: 0 });
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 3);
  const row = db.prepare('SELECT payload, source_offset FROM events WHERE id = ?').get(idOf({ seq: 2 })) as { payload: string; source_offset: number };
  assert.deepEqual(JSON.parse(row.payload), spoolRecord({ seq: 2 }));
  assert.equal(row.source_offset, Buffer.byteLength(spoolLine({ seq: 1 })));
});

test('truncated tail: a partial last line is not consumed until its newline arrives', () => {
  const { file, db } = setup();
  const full = spoolLine({ seq: 2 });
  writeFileSync(file, spoolLine({ seq: 1 }) + full.slice(0, 40));
  const s1 = ingestSpool(db, file);
  assert.equal(s1.inserted, 1);
  assert.equal(s1.offset, Buffer.byteLength(spoolLine({ seq: 1 })));
  assert.equal(count(db, 'SELECT count(*) AS n FROM quarantine'), 0);
  appendFileSync(file, full.slice(40));
  assert.equal(ingestSpool(db, file).inserted, 1);
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 2);
});

test('a short write terminated by a lone newline is quarantined alone; the next line is fine', () => {
  const { file, db } = setup();
  writeFileSync(file, spoolLine({ seq: 1 }).slice(0, 50) + '\n' + spoolLine({ seq: 2 }));
  const s = ingestSpool(db, file);
  assert.equal(s.inserted, 1);
  assert.equal(s.quarantined, 1);
  const q = db.prepare('SELECT offset, length, reason FROM quarantine').get() as { offset: number; length: number; reason: string };
  assert.deepEqual({ ...q }, { offset: 0, length: 50, reason: 'truncated' });
});

test('bad CRC, bad JSON, non-object, unknown version and bad schema are each quarantined with their reason', () => {
  const { file, db } = setup();
  const good = spoolLine({ seq: 1 });
  const badCrc = good.replace(/\t[0-9a-f]{8}\n$/, '\t00000000\n');
  const lines = [badCrc, encodeFrame({ v: 2, id: 'x' }), encodeFrame({ ...spoolRecord({ seq: 3 }), decision: 'maybe' })];
  // bad-json and not-object need a valid CRC over invalid content: build them by hand.
  const frame = (json: string) => `${json}\t${(crc32(json) >>> 0).toString(16).padStart(8, '0')}\n`;
  lines.push(frame('{"v":1,'), frame('[1,2]'));
  writeFileSync(file, lines.join('') + spoolLine({ seq: 9 }));
  const s = ingestSpool(db, file);
  assert.equal(s.inserted, 1);
  assert.equal(s.quarantined, 5);
  const reasons = (db.prepare('SELECT reason FROM quarantine ORDER BY offset').all() as { reason: string }[]).map((r) => r.reason);
  assert.deepEqual(reasons, ['bad-crc', 'unknown-version', 'bad-schema', 'bad-json', 'not-object']);
  assert.equal(ingestSpool(db, file).quarantined, 0, 'quarantine is not re-counted');
});

test('duplicates ×3 (same event id) are stored once and counted as duplicates', () => {
  const { file, db } = setup();
  const line = spoolLine({ seq: 7 });
  writeFileSync(file, line + line + spoolLine({ seq: 8 }) + line);
  const s = ingestSpool(db, file);
  assert.equal(s.inserted, 2);
  assert.equal(s.duplicates, 2);
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 2);
  const order = (db.prepare('SELECT id, source_offset FROM events ORDER BY seq').all() as { id: string; source_offset: number }[]);
  assert.deepEqual(order.map((r) => r.id), [idOf({ seq: 7 }), idOf({ seq: 8 })], 'seq follows spool order; the first copy wins');
  assert.equal(order[0].source_offset, 0);
});

test('out-of-order timestamps: all ingested; session keeps the max time and the state of the latest event', () => {
  const { file, db } = setup();
  writeFileSync(file, [
    spoolLine({ seq: 1, at: 5000, event: 'SessionEnd' }),
    spoolLine({ seq: 2, at: 1000 }),
    spoolLine({ seq: 3, at: 3000 }),
  ].join(''));
  assert.equal(ingestSpool(db, file).inserted, 3);
  const s = db.prepare('SELECT state, first_seen_at, last_activity_at, ended_at FROM sessions').get() as Record<string, unknown>;
  assert.deepEqual({ ...s }, { state: 'ended', first_seen_at: 1000, last_activity_at: 5000, ended_at: 5000 });
  appendFileSync(file, spoolLine({ seq: 4, at: 6000, event: 'SessionStart' }));
  ingestSpool(db, file);
  assert.equal((db.prepare('SELECT state FROM sessions').get() as { state: string }).state, 'active', 'a resumed session is active again');
});

test('a too-long line is quarantined whole, both inside one read and across reads', () => {
  const { file, db } = setup();
  const huge = 'x'.repeat(3000);
  writeFileSync(file, spoolLine({ seq: 1 }) + huge + '\n' + spoolLine({ seq: 2 }));
  const s = ingestSpool(db, file, { maxLineBytes: 1000, readBytes: 1001 });
  assert.equal(s.inserted, 2);
  assert.equal(s.quarantined, 1);
  const q = db.prepare('SELECT length, reason FROM quarantine').get() as { length: number; reason: string };
  assert.deepEqual({ ...q }, { length: 3000, reason: 'too-long' });
  assert.equal(s.offset, s.size);
});

test('a replaced spool file (new inode) is re-read from 0; dedupe keeps one copy of each event', () => {
  const { file, db } = setup();
  writeFileSync(file, spoolLine({ seq: 1 }) + spoolLine({ seq: 2 }));
  ingestSpool(db, file);
  renameSync(file, file + '.old');
  writeFileSync(file, spoolLine({ seq: 2 }) + spoolLine({ seq: 3 }));
  const s = ingestSpool(db, file);
  assert.equal(s.reset, true);
  assert.equal(s.inserted, 1);
  assert.equal(s.duplicates, 1);
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 3);
});

test('100 k lines with corrupt lines and duplicates mixed in: exact counts, one transaction per batch', () => {
  const { file, db } = setup();
  const parts: string[] = [];
  for (let i = 0; i < 100_000; i++) {
    if (i % 1000 === 500) parts.push('garbage line\n');
    else if (i % 1000 === 501) parts.push(spoolLine({ seq: i - 2, sessionId: `fake-session-${(i - 2) % 50}` }));   // duplicate of an earlier line
    else parts.push(spoolLine({ seq: i, sessionId: `fake-session-${i % 50}` }));
  }
  writeFileSync(file, parts.join(''));
  const t0 = Date.now();
  const s = ingestSpool(db, file, { batchLines: 2000 });
  const ms = Date.now() - t0;
  assert.equal(s.lines, 100_000);
  assert.equal(s.quarantined, 100);
  assert.equal(s.duplicates, 100);
  assert.equal(s.inserted, 99_800);
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 99_800);
  assert.equal(count(db, 'SELECT count(*) AS n FROM sessions'), 50);
  assert.equal(s.offset, s.size);
  assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  console.log(`# 100k lines ingested in ${ms} ms`);
});

test('unknown keys are counted and NOT stored: the payload is an allow-listed projection of the contract keys', () => {
  const { file, db } = setup();
  const rec = { ...spoolRecord({ seq: 1 }), command: 'LAB_CANARY_SHOULD_NOT_BE_STORED',
    session: { app: 'claude', sessionId: 'fake-session-1', transcriptPath: null, prompt: 'LAB_CANARY_NESTED' } };
  writeFileSync(file, encodeFrame(rec));
  const s = ingestSpool(db, file);
  assert.equal(s.inserted, 1);
  assert.equal(s.unknownKeys, 1);
  const payload = (db.prepare('SELECT payload FROM events').get() as { payload: string }).payload;
  assert.doesNotMatch(payload, /LAB_CANARY/);
  assert.deepEqual(JSON.parse(payload), spoolRecord({ seq: 1 }));
});

test('maxLines caps one pass at a commit boundary and reports more; the next pass continues exactly there', () => {
  const { file, db } = setup();
  writeFileSync(file, Array.from({ length: 25 }, (_, i) => spoolLine({ seq: i })).join(''));
  const commits: number[] = [];
  const a = ingestSpool(db, file, { maxLines: 10, batchLines: 4, onCommit: (o) => commits.push(o) });
  assert.equal(a.lines, 10);
  assert.equal(a.more, true);
  assert.equal(commits.length, 3, 'batches of 4, 4, then 2 at the cap');
  assert.equal(commits[commits.length - 1], a.offset);
  const b = ingestSpool(db, file, { maxLines: 10 });
  const c = ingestSpool(db, file, { maxLines: 10 });
  assert.deepEqual([b.inserted, b.more, c.inserted, c.more], [10, true, 5, false]);
  assert.equal((db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n, 25);
});
