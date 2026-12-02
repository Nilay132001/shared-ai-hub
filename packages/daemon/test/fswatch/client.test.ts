// packages/daemon/test/fswatch/client.test.ts — M7 Task 7.1c: helper client against a scripted fake helper, and
// (when built) against the real Swift aihub-fswatch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsWatchClient } from '../../src/fswatch/client.ts';
import type { BatchMessage, ClientRescanReason, WatchingMessage } from '../../src/fswatch/client.ts';

const FAKE = new URL('./fake-helper.ts', import.meta.url).pathname;
const REAL = new URL('../../../../swift/.build/debug/aihub-fswatch', import.meta.url).pathname;
const W = 'a'.repeat(64);
const until = async (f: () => boolean, ms = 5_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return f(); };

function rec() {
  const batches: BatchMessage[] = [], rescans: [string, string, ClientRescanReason][] = [], errors: string[] = [], watching: WatchingMessage[] = [];
  return { batches, rescans, errors, watching, handlers: {
    onWatching: (m: WatchingMessage) => { watching.push(m); },
    onBatch: (m: BatchMessage) => { batches.push(m); },
    onRescan: (w: string, p: string, r: ClientRescanReason) => { rescans.push([w, p, r]); },
    onError: (m: { message: string }) => { errors.push(m.message); },
  } };
}
const fake = (scenario: string, extra: Record<string, string> = {}) => () =>
  spawn(process.execPath, [FAKE], { env: { ...process.env, SCENARIO: scenario, ...extra }, stdio: ['pipe', 'pipe', 'inherit'] });

test('batches are delivered in order; garbage lines are counted; a seq gap triggers a rescan; resume point advances', async () => {
  const r = rec();
  const c = new FsWatchClient(r.handlers, { spawn: fake('echo') });
  c.watch(W, '/r', null);
  c.start();
  try {
  assert.ok(await until(() => r.rescans.some((x) => x[2] === 'overflow')));
  await c.idle();
  assert.deepEqual(r.batches.map((b) => b.seq), [1, 3]);
  assert.deepEqual(r.rescans, [[W, '', 'seq-gap'], [W, '', 'overflow']]);
  assert.equal(c.counters.badLines, 1);
  assert.equal(c.counters.seqGaps, 1);
  assert.equal(c.resumePoint(W), '20');
  assert.equal(c.state, 'running');
  assert.deepEqual(r.watching.map((m) => m.deviceUuid), ['6B29FC40-CA47-1067-B31D-00DD010662DA']);
  } finally { await c.stop(); }
  assert.equal(c.state, 'stopped');
  assert.equal(c.counters.uncleanExits, 0);
});

test('a crashing helper is restarted with backoff, resumes from the last event id, and trips after 5 unclean exits', async () => {
  const r = rec();
  let spawns = 0;
  const c = new FsWatchClient(r.handlers, { spawn: () => { spawns++; return fake('crash')(); }, backoffMs: 5 });
  c.watch(W, '/r', null);
  c.start();
  try {
  assert.ok(await until(() => c.state === 'tripped'));
  assert.equal(spawns, 5);
  assert.equal(c.counters.uncleanExits, 5);
  assert.equal(c.counters.restarts, 4);
  // every unclean restart asks for a rescan, and so does the trip
  assert.equal(r.rescans.filter((x) => x[2] === 'helper-restart').length, 5);   // 4 restarts + the trip (review I2)
  } finally { await c.stop(); }
});

test('a restart re-sends watch with the committed resume point', async () => {
  const r = rec();
  let n = 0;
  const c = new FsWatchClient(r.handlers, { spawn: () => (++n === 1 ? fake('echo')() : fake('echo')()), backoffMs: 5 });
  c.watch(W, '/r', null);
  c.start();
  try {
    assert.ok(await until(() => c.resumePoint(W) === '20'));
    // kill the helper behind the client's back
    (c as unknown as { child: { kill(s: string): void } }).child.kill('SIGKILL');
    assert.ok(await until(() => r.errors.includes('resumed from 20')));
    assert.equal(r.rescans.filter((x) => x[2] === 'helper-restart').length, 1);   // resumed AND flagged
  } finally { await c.stop(); }
});

test('a crash between the parts of one flush does not advance the resume point and forces a rescan', async () => {
  const r = rec();
  let n = 0;
  const c = new FsWatchClient(r.handlers, { spawn: () => fake('parts', { FIRST: ++n === 1 ? '1' : '0' })(), backoffMs: 5 });
  c.watch(W, '/r', null);
  c.start();
  try {
    assert.ok(await until(() => n >= 2 && r.batches.length >= 3));
    await c.idle();
    assert.deepEqual(r.batches[0].part, 1);
    assert.ok(r.rescans.some((x) => x[2] === 'helper-restart'));
    assert.equal(r.errors.some((e) => e.startsWith('resumed from')), false);   // re-watched with no resume point, not 50
  } finally { await c.stop(); }
});

test('a silent helper is killed by the watchdog and restarted', async () => {
  const r = rec();
  let spawns = 0;
  const c = new FsWatchClient(r.handlers, { spawn: () => { spawns++; return fake('silent')(); }, silenceMs: 150, backoffMs: 5 });
  c.start();
  try { assert.ok(await until(() => spawns >= 2, 5_000)); } finally { await c.stop(); }
});

test('real aihub-fswatch: a file write arrives as a batch', { skip: !existsSync(REAL) && 'swift helper not built (swift build --package-path swift)' }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-fsw-')));
  const wid = createHash('sha256').update(root).digest('hex');
  const r = rec();
  const c = new FsWatchClient(r.handlers, { spawn: () => spawn(REAL, [], { stdio: ['pipe', 'pipe', 'inherit'] }) });
  try {
    c.watch(wid, root, null);
    c.start();
    assert.ok(await until(() => c.state === 'running'));
    await new Promise((res) => setTimeout(res, 500));
    writeFileSync(join(root, 'x.txt'), 'hello');
    assert.ok(await until(() => r.batches.some((b) => b.changes.some((ch) => ch.path === 'x.txt'))));
    assert.ok(c.resumePoint(wid) !== null);
  } finally { await c.stop(); rmSync(root, { recursive: true, force: true }); }
});
