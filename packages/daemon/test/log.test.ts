import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createIngestService } from '../src/ingest-service.ts';
import { createLogger } from '../src/log.ts';
import { tempHome } from './helpers.ts';

test('logger writes one JSON object per line with level, msg, pid and fields', () => {
  const file = join(tempHome(), 'logs', 'aihubd.log');
  const log = createLogger(file, () => 0);
  log.log('info', 'hello', { n: 1 });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { at: '1970-01-01T00:00:00.000Z', level: 'info', msg: 'hello', pid: process.pid, n: 1 });
  assert.equal(log.dropped(), 0);
});

test('an unwritable log never throws: the line is dropped and counted (stand-in for ENOSPC)', () => {
  const dir = join(tempHome(), 'logs', 'aihubd.log');
  mkdirSync(dir, { recursive: true });               // the log path is a directory → EISDIR on every append
  const log = createLogger(dir);
  assert.doesNotThrow(() => log.log('error', 'disk mode', { to: 'read-only' }));
  assert.equal(log.dropped(), 1);
});

test('an ingest error while logging is broken does not escape runOnce (no crash-loop)', () => {
  const home = tempHome();
  const logDir = join(home, 'logs', 'aihubd.log');
  mkdirSync(logDir, { recursive: true });
  const log = createLogger(logDir);
  const spoolDir = join(home, 'spool', 'events.ndjson');
  mkdirSync(spoolDir, { recursive: true });           // reading a directory as the spool throws EISDIR
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  let reported = 0;
  const ing = createIngestService({ db, file: spoolDir, log, onWriteError: () => { reported++; throw new Error('handler bug'); } });
  assert.doesNotThrow(() => assert.equal(ing.runOnce(), null));
  assert.equal(reported, 1);
  assert.equal(ing.status().errors, 1);
  assert.equal(log.dropped(), 1);
});

test('size cap: past maxBytes one "cap reached" line is written, then lines are dropped and counted; a new logger on a full file stays capped', () => {
  const file = join(tempHome(), 'logs', 'aihubd.log');
  const log = createLogger(file, () => 0, 2000);
  for (let i = 0; i < 200; i++) log.log('info', 'ingest', { inserted: i });
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => /cap reached/.test(l.msg)).length, 1);
  assert.ok(statSync(file).size <= 2000 + 200, `file is ${statSync(file).size} bytes`);
  assert.equal(log.capped(), true);
  assert.equal(log.dropped() + lines.length - 1, 200, 'every line is either written or counted');
  const again = createLogger(file, () => 0, 2000);
  again.log('info', 'started', {});
  assert.equal(again.capped(), true);
  assert.equal(again.dropped(), 1);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, lines.length, 'nothing more written');
});
