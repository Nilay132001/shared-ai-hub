// packages/daemon/test/snapshots/degraded.test.ts — master plan 6.4: quotas and M3 disk modes; nothing pinned is dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import type { DiskMode } from '../../src/snapshots/engine.ts';
import { makeEngine, must, trig } from './helpers.ts';

test('disk modes: read-only pauses, pinned-only takes only pinned captures', async () => {
  let mode: DiskMode = 'read-only';
  const { engine } = makeEngine({ diskMode: () => mode });
  const root = initRepo('modes');
  writeFileSync(join(root, 'a'), 'a\n');
  const r1 = await engine.capture({ trigger: trig(root), pin: { reason: 'user', task: null }, deadlineMs: null });
  assert.equal(!r1.ok && r1.error, 'degraded-paused');
  mode = 'pinned-only';
  const r2 = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!r2.ok && r2.error, 'pinned-only');
  const r3 = must(await engine.capture({ trigger: trig(root), pin: { reason: 'handoff', task: 'T' }, deadlineMs: null }));
  assert.deepEqual(r3.row.pins.map((p) => p.reason), ['handoff']);
  mode = 'normal';
  writeFileSync(join(root, 'a'), 'b\n');
  must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(engine.list().length, 2);
});

test('quota: usage reported to M3; at 100 % unpinned captures are refused, pinned still run; thinning never drops pinned', async () => {
  let bytes = 0;
  const { engine } = makeEngine({ quotaRepoBytes: 1000, quotaTotalBytes: 4000, bytesOf: () => bytes });
  const root = initRepo('quota');
  writeFileSync(join(root, 'a'), 'a\n');
  const pinned = must(await engine.capture({ trigger: trig(root), pin: { reason: 'user', task: null }, deadlineMs: null }));
  bytes = 800;
  engine.refreshUsage();
  assert.equal(Math.round(engine.quotaUsage()), 80);
  bytes = 1000;
  engine.refreshUsage();
  writeFileSync(join(root, 'a'), 'b\n');
  const refused = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!refused.ok && refused.error, 'quota');
  const ok2 = must(await engine.capture({ trigger: trig(root), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null }));
  assert.equal(ok2.unchanged, false);
  await engine.thin(Date.now() + 89 * 24 * 3_600_000);
  assert.ok(engine.catalog.get(pinned.row.id), 'user pin survives thinning for 90 d (Q9)');
});

test('disk mode thin: retention uses the thin schedule (an 8 h old extra snapshot in the same hour is dropped)', async () => {
  let mode: DiskMode = 'normal';
  let clock = Date.UTC(2026, 10, 1, 10, 0);
  const { engine } = makeEngine({ diskMode: () => mode, now: () => clock });
  const root = initRepo('thinmode');
  for (const [i, min] of [[0, 1], [1, 2]] as const) {
    clock = Date.UTC(2026, 10, 1, 10, min);
    writeFileSync(join(root, 'a'), `v${i}\n`);
    must(await engine.capture({ trigger: trig(root, 'user', clock), pin: null, deadlineMs: null }));
  }
  const at = Date.UTC(2026, 10, 1, 18, 30);                       // 8.5 h later
  assert.equal((await engine.thin(at)).dropped, 0, 'normal: keep all < 24 h');
  mode = 'thin';
  assert.equal((await engine.thin(at)).dropped, 1, 'thin: hourly beyond 6 h');
});

test('quota: an unpinned capture that would cross the quota is refused before anything is written (review I5)', async () => {
  let bytes = 0;
  const { engine } = makeEngine({ quotaRepoBytes: 10_000, quotaTotalBytes: 40_000, bytesOf: () => bytes });
  const root = initRepo('overshoot');
  writeFileSync(join(root, 'small.txt'), 'x'.repeat(1000));
  must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  bytes = 2000; engine.refreshUsage();
  writeFileSync(join(root, 'big.bin'), Buffer.alloc(9000, 7));             // 2 000 + 9 000 > 10 000
  const r = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!r.ok && r.error, 'quota');
  assert.equal(engine.list().length, 1);
  const agentPinned = await engine.capture({ trigger: trig(root), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null, agent: true });
  assert.equal(!agentPinned.ok && agentPinned.error, 'quota', 'agent-originated pins are quota-bounded too');
  must(await engine.capture({ trigger: trig(root), pin: { reason: 'handoff', task: 'T' }, deadlineMs: null }));   // human/M9 pins may exceed
});
