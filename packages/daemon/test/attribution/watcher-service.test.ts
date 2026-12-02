// packages/daemon/test/attribution/watcher-service.test.ts — M7 Task 7.5: client → processor wiring and every gap
// path: first watch, seq gap, overflow, failed batch, changed volume, unclean stop, read-only mode; plus onAttributed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { AttributionStore } from '../../src/attribution/store.ts';
import { WatcherService } from '../../src/attribution/watcher-service.ts';
import type { AttributionProcessor } from '../../src/attribution/processor.ts';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import type { FsChange } from '../../../core/src/contracts/fswatch.ts';

const FAKE = new URL('../fswatch/fake-helper.ts', import.meta.url).pathname;
const W = 'b'.repeat(64) as never;
const until = async (f: () => boolean, ms = 5_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return f(); };
const fakeAtt = (path: string): AttributionV1 => ({ v: 1, id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' as never, worktree: W, path, at: 1, change: 'modified',
  contentSha256: null, blob: null, source: { kind: 'unknown' }, confidence: 'none', candidates: [], evidence: [], revertOf: null, conflict: null });

function setup(o: { readOnly?: boolean; failFirst?: boolean } = {}) {
  let readOnly = o.readOnly ?? false;
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m7svc-')));
  const db = openDb(join(base, 'aihub.sqlite'));
  const store = new AttributionStore(db);
  const seen: FsChange[][] = [];
  let n = 0;
  const processor = { handleBatch: async (_w: string, _r: string, _at: number, c: FsChange[]) => {
    if (o.failFirst && ++n === 1) throw new Error('git check-ignore exited 128');
    seen.push(c);
    return { attributions: c.map((x) => fakeAtt(x.path)), absPaths: c.map((x) => `/lab/repo/${x.path}`), gitMeta: [], ignored: 0, skipped: 0, unhashedOverBudget: 0 };
  } } as unknown as AttributionProcessor;
  const notified: string[] = [];
  const mk = () => new WatcherService({ store, processor, notifyFsChange: (r) => notified.push(r), readOnly: () => readOnly, now: () => 42 },
    { spawn: () => spawn(process.execPath, [FAKE], { env: { ...process.env, SCENARIO: 'echo' }, stdio: ['pipe', 'pipe', 'inherit'] }) });
  const svc = mk();
  return { base, db, store, seen, notified, svc, mk, setReadOnly: (v: boolean) => { readOnly = v; }, leaveReadOnly: () => { readOnly = false; svc.afterReadOnly(); },
    done: async () => { await svc.stop(); db.close(); rmSync(base, { recursive: true, force: true }); } };
}

test('first watch, seq gap and overflow each flag a rescan; batches reach the processor; resume point and device stored', async () => {
  const t = setup();
  try {
    const got: [string, string | null][] = [];
    t.svc.onAttributed((a, abs) => got.push([a.path, abs]));
    t.svc.onAttributed(() => { throw new Error('a broken listener never breaks attribution'); });
    t.svc.watch(W, '/lab/repo');
    assert.equal(t.store.getState(W)?.rescanNeeded, true);       // no resume point yet
    t.svc.start();
    assert.ok(await until(() => t.svc.counters.rescans === 3));  // no-resume-point + seq-gap + overflow
    await t.svc.client.idle();
    assert.deepEqual(t.seen.map((c) => c.map((x) => x.path)), [['a.txt'], ['b.txt']]);
    const s = t.store.getState(W)!;
    assert.deepEqual([s.lastEventId, s.lastSeq, s.rescanNeeded, s.deviceUuid], ['13', 3, true, '6B29FC40-CA47-1067-B31D-00DD010662DA']);
    assert.deepEqual(got, [['a.txt', '/lab/repo/a.txt'], ['b.txt', '/lab/repo/b.txt']]);
    t.svc.rescanDone(W);
    assert.equal(t.store.getState(W)?.rescanNeeded, false);
  } finally { await t.done(); }
});

test('a batch the processor cannot handle flags a rescan before the error propagates; the resume point stays put', async () => {
  const t = setup({ failFirst: true });
  try {
    t.svc.watch(W, '/lab/repo');
    t.store.patchState(W, '/lab/repo', { rescanNeeded: false }, 1);
    t.svc.start();
    assert.ok(await until(() => t.svc.counters.failedBatches === 1 && t.seen.length === 1));
    await t.svc.client.idle();
    assert.equal(t.store.getState(W)?.rescanNeeded, true);
    assert.ok(t.notified.length >= 1);
  } finally { await t.done(); }
});

test('restart: a clean stop keeps the resume point without a rescan; an unclean stop or a changed volume flags one', async () => {
  const t = setup();
  try {
    t.store.putState({ worktree: W, root: '/lab/repo', lastEventId: '13', lastSeq: 3, rescanNeeded: false, deviceUuid: '6B29FC40-CA47-1067-B31D-00DD010662DA', cleanStop: true, updatedAt: 1 });
    t.svc.watch(W, '/lab/repo');
    assert.equal(t.store.getState(W)?.rescanNeeded, false);       // clean stop: trusted
    assert.equal(t.store.getState(W)?.cleanStop, false);          // running now
    t.store.putState({ ...t.store.getState(W)!, cleanStop: false });
    const again = t.mk();
    again.watch(W, '/lab/repo');
    assert.equal(t.store.getState(W)?.rescanNeeded, true);        // unclean stop: flagged
    t.store.putState({ ...t.store.getState(W)!, rescanNeeded: false, deviceUuid: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA' });
    t.svc.start();                                                // the fake helper reports a different device UUID
    assert.ok(await until(() => t.store.getState(W)?.deviceUuid === '6B29FC40-CA47-1067-B31D-00DD010662DA'));
    await t.svc.client.idle();
    assert.equal(t.store.getState(W)?.rescanNeeded, true);
    await t.svc.stop();
    assert.equal(t.store.getState(W)?.cleanStop, true);
  } finally { await t.done(); }
});

test('read-only disk mode: nothing processed or written, resume point kept; leaving it persists the gap', async () => {
  const t = setup({ readOnly: true });
  try {
    t.store.putState({ worktree: W, root: '/lab/repo', lastEventId: null, lastSeq: 0, rescanNeeded: false, deviceUuid: null, cleanStop: true, updatedAt: 1 });
    t.svc.watch(W, '/lab/repo');
    t.store.patchState(W, '/lab/repo', { rescanNeeded: false }, 1);
    t.svc.start();
    assert.ok(await until(() => t.svc.counters.pausedBatches === 2));
    await t.svc.client.idle();
    assert.equal(t.seen.length, 0);
    assert.equal(t.store.getState(W)?.rescanNeeded, false);
    assert.equal(t.svc.client.resumePoint(W), null);
    t.leaveReadOnly();
    assert.equal(t.store.getState(W)?.rescanNeeded, true);
  } finally { await t.done(); }
});

// Review fixes (m7-impl-review.md I1, I2, M7).
const batchMsg = (seq: number, to: string, path: string) => ({ v: 1 as const, t: 'batch' as const, worktree: W, seq, eventIdFrom: to, eventIdTo: to, at: 1,
  changes: [{ path, flags: ['modified' as const] }], coalesced: 1, part: 1, parts: 1 });

test('I1: a batch refused in a short read-only spell is flagged when the next batch is written, without afterReadOnly()', async () => {
  const t = setup();
  try {
    t.svc.watch(W, '/lab/repo');
    t.store.patchState(W, '/lab/repo', { rescanNeeded: false }, 1);
    const onBatch = (m: object) => (t.svc as unknown as { onBatch(m: object): Promise<void> }).onBatch(m);
    t.setReadOnly(true);
    await assert.rejects(onBatch(batchMsg(1, '10', 'a.txt')));
    t.setReadOnly(false);                                   // recovers before any discovery poll: afterReadOnly() not called
    await onBatch(batchMsg(2, '20', 'b.txt'));
    const s = t.store.getState(W)!;
    assert.equal(s.lastEventId, '20');
    assert.equal(s.rescanNeeded, true, 'the refused batch is a persisted gap');
    assert.equal(t.svc.hasPendingRescan(), false);
  } finally { await t.done(); }
});

test('I2: a crash-loop trip flags every watched worktree and a later stop is not recorded as clean', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m7trip-')));
  const db = openDb(join(base, 'aihub.sqlite'));
  const store = new AttributionStore(db);
  const svc = new WatcherService({ store, processor: {} as AttributionProcessor, notifyFsChange: () => {}, readOnly: () => false, now: () => 42 },
    { guardLimit: 1, backoffMs: 10, spawn: () => spawn(process.execPath, [FAKE], { env: { ...process.env, SCENARIO: 'crash' }, stdio: ['pipe', 'pipe', 'inherit'] }) });
  try {
    store.putState({ worktree: W, root: '/lab/repo', lastEventId: '13', lastSeq: 3, rescanNeeded: false, deviceUuid: null, cleanStop: true, updatedAt: 1 });
    svc.watch(W, '/lab/repo');
    assert.equal(store.getState(W)?.rescanNeeded, false);
    svc.start();
    assert.ok(await until(() => svc.client.state === 'tripped'));
    await svc.client.idle();
    assert.equal(store.getState(W)?.rescanNeeded, true);
    await svc.stop();
    assert.equal(store.getState(W)?.cleanStop, false);
  } finally { db.close(); rmSync(base, { recursive: true, force: true }); }
});

test('M7: unwatch forgets the worktree: no later rescan or state write for it', async () => {
  const t = setup();
  try {
    t.svc.watch(W, '/lab/repo');
    t.store.patchState(W, '/lab/repo', { rescanNeeded: false }, 1);
    t.svc.unwatch(W);
    t.svc.rescanDone(W);
    (t.svc as unknown as { flagRescan(w: string, r: string): void }).flagRescan(W, 'seq-gap');
    assert.equal(t.store.getState(W)?.rescanNeeded, false);
    assert.equal(t.svc.client.resumePoint(W), null);
  } finally { await t.done(); }
});
