// packages/daemon/test/takeover/component.test.ts — Task 9.10 / 9.4 acceptance: the `takeover` component follows the
// M3 events table, keeps the packet ≤ 5 s behind an ingested event (real timers, default 1 s / 4 s windows), refreshes
// the lease holder's heartbeat from its own events (review C1), rebuilds the backlog on start (I8), and registers no
// socket method (m10 v3 §5a).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTakeoverComponent } from '../../src/takeover/component.ts';
import { readPacket } from '../../src/takeover/packet-builder.ts';
import { readLeaseFile, serializeLease } from '../../src/takeover/lease-file.ts';
import { builtSeqOf, maxSeqOf } from '../../src/takeover/store.ts';
import { leaseFile, packetFile } from '../../../core/src/paths.ts';
import { setup } from './live-fixture.ts';

class FnError extends Error { code: string; constructor(c: string, m: string) { super(m); this.code = c; } }
const make = (s: ReturnType<typeof setup>, over: { pollMs?: number } = {}) => createTakeoverComponent({ db: s.db, ports: s.ports,
  makeError: (code, m) => new FnError(code, m), worktreeOf: (id) => (id === s.w.worktreeId ? s.w : null),
  pollMs: over.pollMs ?? 50, monitor: { intervalMs: 60_000 } });

test('socket: only takeover.healthCheck (unknown caller by default → hidden); functions for M10; packet ≤ 5 s behind', async () => {
  const s = setup({ realTime: true });
  const c = make(s);
  assert.equal(c.name, 'takeover');
  assert.deepEqual(Object.keys(c.rpc), ['healthCheck']);
  await assert.rejects(c.rpc.healthCheck({ worktreePath: s.w.worktree }), (e: FnError) => e.code === 'worktree-unknown');
  assert.deepEqual(Object.keys(c.functions), ['takeover_task', 'verify_context', 'health_check']);
  c.start();
  try {
    const file = packetFile(s.paths, s.w.worktreeId);
    for (const round of [1, 2]) {
      const ingestedAt = Date.now();
      s.event('claude', 's-1', round === 1 ? 'UserPromptSubmit' : 'Stop', ingestedAt);
      let got = readPacket(file, s.w.worktreeId);
      while ((got.kind !== 'ok' || builtSeqOf(s.db, s.w.worktreeId) < maxSeqOf(s.db, s.w.worktreeId)) && Date.now() - ingestedAt < 6_000) {
        await new Promise((r) => setTimeout(r, 25));
        got = readPacket(file, s.w.worktreeId);
      }
      assert.equal(got.kind, 'ok', `round ${round}`);
      assert.equal(builtSeqOf(s.db, s.w.worktreeId), maxSeqOf(s.db, s.w.worktreeId), `round ${round}: build includes the event (seq)`);
      assert.ok(Date.now() - ingestedAt <= 5_000, `round ${round}: ${Date.now() - ingestedAt} ms`);
    }
    await c.scheduler.idle();
    assert.ok((c.status() as { built: number }).built >= 2);
  } finally { c.stop(); }
});

test('review C1: an event of the lease holder\'s own session refreshes its heartbeat; another session\'s does not', async () => {
  const s = setup({ realTime: true });
  const file = leaseFile(s.paths, s.w.worktreeId);
  mkdirSync(join(file, '..'), { recursive: true });
  const old = Date.now() - 20 * 60_000;
  writeFileSync(file, serializeLease({ v: 1, worktree: s.w.worktree, worktreeId: s.w.worktreeId, app: 'codex', sessionId: 's-9',
    acquiredAt: old, heartbeatAt: old, expiresAt: old + 3_600_000 }));
  const c = make(s, { pollMs: 1_000_000 });
  c.start();
  try {
    s.event('claude', 's-1', 'PreToolUse', Date.now());
    c.poll();
    const a = readLeaseFile(file, s.w.worktreeId);
    assert.ok(a.kind === 'ok' && a.lease.heartbeatAt === old);
    const at = Date.now();
    s.event('codex', 's-9', 'PreToolUse', at);
    c.poll();
    const b = readLeaseFile(file, s.w.worktreeId);
    assert.ok(b.kind === 'ok' && b.lease.heartbeatAt === at && b.lease.expiresAt >= at + 3_600_000);
    assert.equal((c.status() as { heartbeats: number }).heartbeats, 1);
  } finally { c.stop(); await c.scheduler.idle(); }
});

test('review I8: on start, worktrees with events newer than their last build are rebuilt (backlog)', async () => {
  const s = setup({ realTime: true });
  s.event('claude', 's-1', 'Stop', Date.now());                 // ingested while the component was down
  const c = make(s, { pollMs: 1_000_000 });
  c.start();
  try {
    const t0 = Date.now();
    while (builtSeqOf(s.db, s.w.worktreeId) < maxSeqOf(s.db, s.w.worktreeId) && Date.now() - t0 < 6_000) await new Promise((r) => setTimeout(r, 25));
    assert.equal(builtSeqOf(s.db, s.w.worktreeId), maxSeqOf(s.db, s.w.worktreeId));
  } finally { c.stop(); await c.scheduler.idle(); }
});

test('events of an unknown worktree are skipped, not built', async () => {
  const s = setup({ realTime: true });
  const c = createTakeoverComponent({ db: s.db, ports: s.ports, makeError: (code, m) => new FnError(code, m), worktreeOf: () => null,
    pollMs: 1_000_000, monitor: { intervalMs: 1_000_000 } });
  c.start();
  try {
    s.event('claude', 's-1', 'Stop', Date.now());
    assert.equal(c.poll(), 1);
    await new Promise((r) => setTimeout(r, 1_100));
    await c.scheduler.idle();
    assert.deepEqual([(c.status() as { built: number }).built, (c.status() as { skipped: number }).skipped], [0, 1]);
  } finally { c.stop(); }
});
