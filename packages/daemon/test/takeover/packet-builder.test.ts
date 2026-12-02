// packages/daemon/test/takeover/packet-builder.test.ts — Task 9.4: shareable-only packets in the M2 format, rendered size
// within packetMaxBytes, atomic 0600 writes, and the ≤ 5 s rebuild latency (fake clock + one real-timer run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPacket, hookHeader, parsePacket, PacketScheduler, readPacket, renderLikeHook, serializePacket, writePacket,
  type Clock, type PacketBuildInput,
} from '../../src/takeover/packet-builder.ts';
import type { BriefingModel, Entry } from '../../src/takeover/briefing.ts';
import { hubPaths, packetFile } from '../../../core/src/paths.ts';

const W = 'c'.repeat(64);
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const NOW = 1_700_000_000_000;
const e = (ref: string, text: string, access: Entry['access'] = 'content', state?: Entry['state']): Entry =>
  ({ ref, text, provenance: 'recorded', state, verified: { commit: HEAD, at: NOW - 1000 }, access });
const model = (over: Partial<BriefingModel> = {}): BriefingModel => ({
  worktree: '/Users/fake/dev/lab-repo', branch: 'feature/lab-1', head: HEAD, task: { id: 'T1', title: 'Retry logic', ticket: 'LAB-12' },
  health: null, freshness: null, request: e('item:req', 'Add retry with backoff to the fetcher'), plan: [e('item:p1', 'write the retry helper')],
  items: [e('item:i1', 'retry helper written', 'content', 'probably-done'), e('item:i2', 'tool call without result', 'content', 'uncertain')],
  decisions: [], changes: [], tests: null, questions: [], lease: null, isolation: null, sources: [], ...over,
});
const input = (over: Partial<PacketBuildInput> = {}): PacketBuildInput => ({
  worktree: '/Users/fake/dev/lab-repo', worktreeId: W, now: NOW, head: HEAD,
  project: { access: 'internal', known: true, providers: ['claude', 'codex'] }, model: model(), maxBytes: 16_384, ...over,
});

test('packet has exactly the M2 keys, carries verifiedAt and the 40-hex HEAD, and the rendered context fits', () => {
  const r = buildPacket(input());
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const p = r.value.packet;
  assert.deepEqual(Object.keys(JSON.parse(serializePacket(p))), ['v', 'worktree', 'worktreeId', 'verifiedAt', 'commit', 'summary', 'refs']);
  assert.equal(p.commit, HEAD);
  assert.equal(p.verifiedAt, NOW);
  assert.match(p.summary, /UNCERTAIN \| recorded/);
  assert.ok(p.summary.indexOf('tool call without result') < p.summary.indexOf('retry helper written'));   // uncertain first
  assert.equal(r.value.rendered, Buffer.byteLength(renderLikeHook(p)));
  assert.ok(renderLikeHook(p).startsWith('AI Hub Take Over packet, verified 2023-11-14T22:13:20Z at commit ' + HEAD));
});

test('only entries every provider may see go in: metadata/none entries are dropped, not noted', () => {
  const r = buildPacket(input({ model: model({ items: [e('item:x', 'released only to codex', 'metadata'), e('item:y', 'tainted', 'none'),
    e('item:z', 'shareable', 'content', 'done')] }) }));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.doesNotMatch(r.value.packet.summary, /released only|tainted|withheld/);
  assert.match(r.value.packet.summary, /shareable/);
});

test('restricted, unknown or provider-less projects get an empty packet (the hook shows its metadata-only notice)', () => {
  for (const project of [{ access: 'restricted' as const, known: true, providers: ['claude' as const] },
    { access: 'internal' as const, known: false, providers: ['claude' as const] }, { access: 'open' as const, known: true, providers: [] }]) {
    const r = buildPacket(input({ project }));
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual([r.value.packet.summary, r.value.packet.refs], ['', []]);
  }
});

test('large ledgers overflow into refs; the rendered context never exceeds packetMaxBytes (1 KB … 64 KB)', () => {
  const items = Array.from({ length: 600 }, (_, i) => e(`item:${String(i).padStart(4, '0')}`, `work item number ${i} ${'x'.repeat(80)}`, 'content', 'remaining'));
  for (const maxBytes of [1024, 4096, 16_384, 65_536]) {
    const r = buildPacket(input({ model: model({ items }), maxBytes }));
    assert.ok(r.ok);
    if (!r.ok) continue;
    assert.ok(r.value.rendered <= maxBytes, `${maxBytes}: ${r.value.rendered}`);
    assert.ok(Buffer.byteLength(serializePacket(r.value.packet)) <= 65_536);
    assert.ok(r.value.packet.refs.length > 0 || r.value.omittedRefs > 0);
    assert.match(r.value.packet.summary, /\[\+\d+ more: call takeover_task/);
    assert.ok(r.value.packet.refs.every((x) => Buffer.byteLength(x.title) <= 120));
  }
  assert.equal(buildPacket(input({ maxBytes: 512 })).ok, false);
  assert.equal(buildPacket(input({ head: 'abc' })).ok, false);
});

test('write is atomic, 0600, and reads back; a foreign worktree id or extra key is invalid', () => {
  const p = hubPaths(mkdtempSync(join(tmpdir(), 'aihub-m9-')));
  const file = packetFile(p, W);
  const r = buildPacket(input());
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(writePacket(file, r.value.packet).ok, true);
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readPacket(file, W), { kind: 'ok', packet: r.value.packet });
  assert.equal(readPacket(file, 'd'.repeat(64)).kind, 'invalid');
  assert.equal(parsePacket(readFileSync(file, 'utf8').replace('"refs"', '"x":1,"refs"'), W), null);
  assert.equal(readPacket(join(p.packets, 'e'.repeat(64) + '.json'), 'e'.repeat(64)).kind, 'missing');
});

test('header mirror matches the M2 Swift rendering (seconds, no fraction, Z)', () => {
  assert.equal(hookHeader({ verifiedAt: 1_700_000_000_999, commit: 'abc' }),
    'AI Hub Take Over packet, verified 2023-11-14T22:13:20Z at commit abc. Call takeover_task (or run `aihub takeover`) before editing.\n\n');
});

class FakeClock implements Clock {
  t = 0; private timers: { at: number; fn: () => void; id: number }[] = []; private n = 0;
  now() { return this.t; }
  setTimeout(fn: () => void, ms: number) { const id = ++this.n; this.timers.push({ at: this.t + ms, fn, id }); return id; }
  clearTimeout(h: unknown) { this.timers = this.timers.filter((x) => x.id !== h); }
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift(); this.t = next.at; next.fn();
      await new Promise((r) => setImmediate(r));
    }
    this.t = end;
  }
}

test('latency: under a continuous event stream, every event is covered by a build that starts ≤ 4 s later', async () => {
  const clock = new FakeClock();
  const builds: number[] = [];
  const s = new PacketScheduler({ debounceMs: 1_000, maxWaitMs: 4_000, clock, build: async () => { builds.push(clock.now()); } });
  const events: number[] = [];
  for (let i = 0; i < 40; i++) { events.push(clock.now()); s.touch(W); await clock.advance(300); }   // an event every 300 ms
  await clock.advance(5_000);
  for (const at of events) {
    const covering = builds.find((b) => b >= at);
    assert.ok(covering !== undefined && covering - at <= 4_000, `event at ${at} covered at ${covering}`);
  }
  assert.ok(builds.length >= 3 && builds.length <= 5, `builds ${builds.length}`);
});

test('latency: a single event is built after the 1 s debounce; builds of one worktree never overlap', async () => {
  const clock = new FakeClock();
  let running = 0, maxRunning = 0;
  const done: number[] = [];
  const s = new PacketScheduler({ debounceMs: 1_000, maxWaitMs: 4_000, clock, build: async () => {
    running++; maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setImmediate(r));
    running--; done.push(clock.now());
  } });
  s.touch(W);
  await clock.advance(999);
  assert.equal(done.length, 0);
  await clock.advance(1);
  await s.idle();
  assert.deepEqual(done, [1_000]);
  assert.equal(maxRunning, 1);
});

test('review I8: an event that waits for a running 2 s build is rebuilt right after it (first kept), bound = maxWait + 2 builds', async () => {
  const clock = new FakeClock();
  const starts: number[] = [];
  let release: (() => void) | null = null;
  const s = new PacketScheduler({ debounceMs: 1_000, maxWaitMs: 4_000, clock, build: () => {
    starts.push(clock.now());
    return new Promise<void>((r) => { release = r; });
  } });
  s.touch(W);
  await clock.advance(1_000);                         // build 1 starts at 1 000 and "takes" 2 s
  assert.deepEqual(starts, [1_000]);
  await clock.advance(500);
  s.touch(W);                                         // event at 1 500, during build 1
  await clock.advance(1_500);                         // its debounce fires at 2 500 while build 1 runs → queued
  await clock.advance(5_000 - 3_000);                 // t = 5 000: build 1 is still running (slow)
  release!();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  await clock.advance(500);
  assert.equal(starts.length, 2);
  // Rebuilt at first(1 500) + maxWait(4 000) = 5 500, not after a fresh 1 s debounce from 5 000: `first` was kept.
  assert.equal(starts[1], 5_500);
  assert.ok(starts[1] - 1_500 <= 4_000);
  release!();
});

test('latency with real timers: packet file is current ≤ 5 s after the event (shortened 100/400 ms windows)', async () => {
  const p = hubPaths(mkdtempSync(join(tmpdir(), 'aihub-m9-')));
  const file = packetFile(p, W);
  const t0 = Date.now();
  const s = new PacketScheduler({ debounceMs: 100, maxWaitMs: 400, clock: { now: Date.now, setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) },
    build: async () => { const r = buildPacket(input({ now: Date.now() })); if (r.ok) writePacket(file, r.value.packet); } });
  s.touch(W);
  while (readPacket(file, W).kind !== 'ok' && Date.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 20));
  await s.idle();
  const got = readPacket(file, W);
  assert.equal(got.kind, 'ok');
  assert.ok(Date.now() - t0 < 5_000);
  if (got.kind === 'ok') assert.ok(got.packet.verifiedAt >= t0);
});
