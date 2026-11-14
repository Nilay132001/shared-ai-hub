import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createDiskMonitor, DEFAULT_THRESHOLDS, isDiskFullError, nextMode, parseThresholds, resolveThresholds, statfsSource } from '../src/disk.ts';
import type { DiskMode, FreeSpace } from '../src/disk.ts';
import { createIngestService } from '../src/ingest-service.ts';
import { nullLogger } from '../src/log.ts';
import type { Logger } from '../src/log.ts';
import { tempHome } from './helpers.ts';
import { spoolLine } from './spool-fixtures.ts';

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const free = (bytes: number, total = 1000 * GiB): FreeSpace => ({ totalBytes: total, freeBytes: bytes });

test('nextMode: volume pressure uses absolute free bytes — a 90 %-full 1 TB disk with 100 GiB free is normal', () => {
  const cases: [number, DiskMode][] = [[100 * GiB, 'normal'], [10 * GiB, 'normal'], [10 * GiB - 1, 'thin'], [2 * GiB, 'thin'],
    [2 * GiB - 1, 'pinned-only'], [256 * MiB, 'pinned-only'], [256 * MiB - 1, 'read-only'], [0, 'read-only']];
  for (const [bytes, want] of cases) assert.equal(nextMode('normal', free(bytes), false), want, `${bytes} bytes free`);
});

test('nextMode: quota pressure (from M6) at 80 % / 95 %; the mode is the worse of quota and volume', () => {
  const plenty = free(500 * GiB);
  assert.equal(nextMode('normal', plenty, false, 79.9), 'normal');
  assert.equal(nextMode('normal', plenty, false, 80), 'thin');
  assert.equal(nextMode('normal', plenty, false, 95), 'pinned-only');
  assert.equal(nextMode('normal', free(5 * GiB), false, 96), 'pinned-only', 'quota worse than volume');
  assert.equal(nextMode('normal', free(1 * GiB), false, 10), 'pinned-only', 'volume worse than quota');
});

test('nextMode: hysteresis — quota 2 points, volume 10 %, read-only exits at 2 × minFree; ENOSPC forces read-only', () => {
  assert.equal(nextMode('thin', free(10.5 * GiB), false), 'thin');
  assert.equal(nextMode('thin', free(11.1 * GiB), false), 'normal');
  assert.equal(nextMode('pinned-only', free(2.1 * GiB), false), 'pinned-only');
  assert.equal(nextMode('pinned-only', free(2.3 * GiB), false), 'thin');
  assert.equal(nextMode('thin', free(500 * GiB), false, 78.5), 'thin');
  assert.equal(nextMode('thin', free(500 * GiB), false, 77.9), 'normal');
  assert.equal(nextMode('read-only', free(400 * MiB), false), 'read-only');
  assert.equal(nextMode('read-only', free(600 * MiB), false), 'pinned-only');
  assert.equal(nextMode('normal', free(500 * GiB), true), 'read-only');
});

test('parseThresholds: overrides known keys, rejects unknown keys and non-positive values', () => {
  const t = parseThresholds('{"thinFreeBytes": 100, "pinnedFreeBytes": 50, "minFreeBytes": 10}');
  assert.equal(t.thinFreeBytes, 100);
  assert.equal(t.quotaThinPct, DEFAULT_THRESHOLDS.quotaThinPct);
  assert.throws(() => parseThresholds('{"bogus": 1}'), /unknown key/);
  assert.throws(() => parseThresholds('{"minFreeBytes": 0}'), /positive/);
  assert.throws(() => parseThresholds('[1]'), /object/);
  assert.throws(() => parseThresholds('{"freeHysteresis": 1}'), /> 1/);
});

test('isDiskFullError: ENOSPC, SQLITE_FULL errcode and message; other errors are not', () => {
  assert.equal(isDiskFullError(Object.assign(new Error('x'), { code: 'ENOSPC' })), true);
  assert.equal(isDiskFullError(Object.assign(new Error('x'), { errcode: 13 })), true);
  assert.equal(isDiskFullError(new Error('database or disk is full')), true);
  assert.equal(isDiskFullError(Object.assign(new Error('locked'), { errcode: 5 })), false);
  assert.equal(isDiskFullError(null), false);
});

test('monitor: modes enter and exit with an injected free-space source and quota; changes are logged', () => {
  let f = free(100 * GiB);
  let quota = 0;
  const logs: string[] = [];
  const log: Logger = { log: (_l, msg, fields) => logs.push(`${msg}:${fields?.to}`), dropped: () => 0, capped: () => false };
  const m = createDiskMonitor({ source: () => f, quotaUsage: () => quota, log });
  assert.equal(m.sample(), 'normal');
  quota = 85; assert.equal(m.sample(), 'thin');
  quota = 0; f = free(1 * GiB); assert.equal(m.sample(), 'pinned-only');
  f = free(100 * MiB); assert.equal(m.sample(), 'read-only');
  assert.equal(m.canWrite(), false);
  f = free(100 * GiB); assert.equal(m.sample(), 'normal');
  assert.equal(m.canWrite(), true);
  assert.deepEqual(logs, ['disk mode:thin', 'disk mode:pinned-only', 'disk mode:read-only', 'disk mode:normal']);
});

test('monitor: a disk-full write error forces read-only until 2 × minFree is free again', () => {
  const min = DEFAULT_THRESHOLDS.minFreeBytes;
  let f = free(1.5 * min, GiB);
  const m = createDiskMonitor({ source: () => f, thresholds: { ...DEFAULT_THRESHOLDS, thinFreeBytes: 1, pinnedFreeBytes: 1 }, log: nullLogger });
  assert.equal(m.sample(), 'normal');
  m.reportWriteError(Object.assign(new Error('database or disk is full'), { errcode: 13 }));
  assert.equal(m.mode(), 'read-only');
  assert.equal(m.sample(), 'read-only', 'still under 2 × minFree');
  f = free(3 * min, GiB);
  assert.equal(m.sample(), 'normal');
  m.reportWriteError(new Error('unrelated'));
  assert.equal(m.mode(), 'normal');
});

test('monitor: a failing free-space source keeps the previous mode', () => {
  let fail = false;
  const m = createDiskMonitor({ source: () => { if (fail) throw new Error('statfs failed'); return free(5 * GiB); }, log: nullLogger });
  assert.equal(m.sample(), 'thin');
  fail = true;
  assert.equal(m.sample(), 'thin');
});

test('read-only pauses ingest without losing events; leaving read-only ingests the backlog', () => {
  const home = tempHome();
  mkdirSync(join(home, 'spool'));
  const file = join(home, 'spool', 'events.ndjson');
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  let f = free(10 * MiB);
  const disk = createDiskMonitor({ source: () => f, log: nullLogger });
  disk.sample();
  const ing = createIngestService({ db, file, log: nullLogger, canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
  appendFileSync(file, spoolLine({ seq: 1 }) + spoolLine({ seq: 2 }));
  assert.equal(ing.runOnce(), null);
  assert.equal((db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n, 0);
  f = free(100 * GiB);
  disk.sample();
  assert.equal(ing.runOnce()!.inserted, 2);
});

test('a REAL SQLITE_FULL (max_page_count) during ingest → read-only, nothing half-written; more room → backlog ingested', () => {
  const home = tempHome();
  mkdirSync(join(home, 'spool'));
  const file = join(home, 'spool', 'events.ndjson');
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const pages = (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
  db.exec(`PRAGMA max_page_count = ${pages + 2}`);          // the database file cannot grow past this
  const disk = createDiskMonitor({ source: () => free(100 * GiB), log: nullLogger });
  disk.sample();
  const ing = createIngestService({ db, file, log: nullLogger, canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
  appendFileSync(file, Array.from({ length: 2000 }, (_, i) => spoolLine({ seq: i })).join(''));
  assert.equal(ing.runOnce(), null);
  assert.equal(disk.mode(), 'read-only');
  assert.equal((db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n, 0, 'the failed batch rolled back');
  assert.equal(ing.status().errors, 1);
  db.exec('PRAGMA max_page_count = 1073741823');
  disk.sample();                                             // 100 GiB free ≥ 2 × minFree: the ENOSPC flag clears
  assert.equal(disk.mode(), 'normal');
  assert.equal(ing.runOnce()!.inserted, 2000);
});

test('statfsSource returns plausible numbers for the temp volume (read-only call)', () => {
  const f = statfsSource(tempHome())();
  assert.ok(f.totalBytes > 0 && f.freeBytes >= 0 && f.freeBytes <= f.totalBytes);
});

test('thresholds are configurable: env AIHUB_DISK_THRESHOLDS > config/daemon.json diskThresholds > approved defaults', () => {
  const cfg = join(tempHome(), 'daemon.json');
  assert.deepEqual(resolveThresholds(cfg, undefined), { thresholds: { ...DEFAULT_THRESHOLDS }, source: 'default' });
  writeFileSync(cfg, JSON.stringify({ v: 1, diskThresholds: { thinFreeBytes: 20 * GiB } }));
  const c = resolveThresholds(cfg, undefined);
  assert.equal(c.source, 'config');
  assert.equal(c.thresholds.thinFreeBytes, 20 * GiB);
  assert.equal(c.thresholds.minFreeBytes, DEFAULT_THRESHOLDS.minFreeBytes);
  const e = resolveThresholds(cfg, '{"minFreeBytes": 1073741824}');
  assert.equal(e.source, 'env');
  assert.equal(e.thresholds.minFreeBytes, GiB);
  assert.equal(e.thresholds.thinFreeBytes, DEFAULT_THRESHOLDS.thinFreeBytes, 'env replaces the config, it does not merge with it');
  writeFileSync(cfg, JSON.stringify({ v: 1, other: 1 }));
  assert.throws(() => resolveThresholds(cfg, undefined), /unknown key other/);
  writeFileSync(cfg, JSON.stringify({ v: 1, diskThresholds: { thinFreeBytes: -1 } }));
  assert.throws(() => resolveThresholds(cfg, undefined), /positive/);
  assert.equal(DEFAULT_THRESHOLDS.thinFreeBytes, 10 * GiB);
  assert.equal(DEFAULT_THRESHOLDS.pinnedFreeBytes, 2 * GiB);
  assert.equal(DEFAULT_THRESHOLDS.minFreeBytes, 256 * MiB);
  assert.deepEqual([DEFAULT_THRESHOLDS.quotaThinPct, DEFAULT_THRESHOLDS.quotaPinnedPct], [80, 95]);
});
