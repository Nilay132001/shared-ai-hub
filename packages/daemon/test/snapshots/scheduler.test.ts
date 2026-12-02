// packages/daemon/test/snapshots/scheduler.test.ts — one capture at a time per worktree, coalescing, pins unioned,
// FS debounce (2 s, ≤ 10 s late), periodic captures only for recently active worktrees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../../src/snapshots/scheduler.ts';
import type { TriggerInput } from '../../../core/src/contracts/snapshot.ts';

const t = (kind: TriggerInput['kind'], at: number, path = '/w'): TriggerInput =>
  ({ kind, at, worktree: 'a'.repeat(64), worktreePath: path, session: null, spoolEventId: null, paths: [], cloneRef: null });

function fakeEngine() {
  const calls: { kind: string; pin: string | null; cloned: string[] }[] = [];
  const gates: (() => void)[] = [];
  return {
    calls, release: () => gates.shift()?.(),
    engine: { capture: (req: { trigger: TriggerInput; pin: { reason: string } | null; clonedPaths?: string[] }) => {
      calls.push({ kind: req.trigger.kind, pin: req.pin?.reason ?? null, cloned: req.clonedPaths ?? [] });
      return new Promise((res) => gates.push(() => res({ ok: true, value: { unchanged: false } })));
    } },
  };
}
const flush = () => new Promise((r) => setImmediate(r));

test('scheduler: captures during a running capture coalesce into one follow-up; extra pins are applied', async () => {
  const f = fakeEngine();
  const s = createScheduler({ engine: f.engine as never });
  const a = s.submit(t('post-agent-edit', 1));
  const b = s.submit(t('post-shell', 2), { reason: 'pre-risky-command', task: null });
  const c = s.submit(t('turn-end', 3), { reason: 'handoff', task: 'T' });
  await flush();
  assert.equal(f.calls.length, 1);
  f.release(); await a; await flush();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1], { kind: 'turn-end', pin: 'pre-risky-command', cloned: [] });
  f.release(); await flush();
  assert.deepEqual(f.calls[2].pin, 'handoff', 'second pin applied by a follow-up capture (unchanged → pin lands on the row)');
  f.release(); await Promise.all([b, c]);
  assert.equal(s.stats().coalesced, 2);
});

test('scheduler: clone paths are passed to the next capture and cleared after success', async () => {
  const f = fakeEngine();
  const s = createScheduler({ engine: f.engine as never });
  s.noteClone(t('pre-agent-edit', 1), ['/w/a.ts']);
  const p = s.submit(t('post-agent-edit', 2));
  await flush(); f.release(); await p;
  const q = s.submit(t('post-shell', 3));
  await flush(); f.release(); await q;
  assert.deepEqual(f.calls.map((c) => c.cloned), [['/w/a.ts'], []]);
});

test('scheduler: FS changes debounce 2 s and never wait more than 10 s', async () => {
  let clock = 0;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let next = 1;
  const f = fakeEngine();
  const s = createScheduler({ engine: f.engine as never, now: () => clock,
    setTimer: (fn, ms) => { const id = next++; timers.push({ at: clock + ms, fn, id }); return id; },
    clearTimer: (h) => { const i = timers.findIndex((x) => x.id === h); if (i >= 0) timers.splice(i, 1); } });
  const advance = (ms: number) => { clock += ms; for (const x of [...timers].sort((a, b) => a.at - b.at)) if (x.at <= clock) { timers.splice(timers.indexOf(x), 1); x.fn(); } };
  for (let i = 0; i < 9; i++) { s.notifyFsChange(t('fsevents-debounce', clock)); advance(1500); }   // a change every 1.5 s
  assert.equal(f.calls.length, 1, 'fired by the 10 s cap even though changes kept coming');
  assert.equal(f.calls[0].kind, 'fsevents-debounce');
  f.release(); await flush();
  s.notifyFsChange(t('fsevents-debounce', clock)); advance(1999);
  assert.equal(f.calls.length, 1);
  advance(1);
  assert.equal(f.calls.length, 2, 'quiet 2 s → fires');
});

test('scheduler: periodic tick captures only worktrees active in the last 30 min, and does not keep itself alive', async () => {
  let clock = 0;
  const f = fakeEngine();
  const s = createScheduler({ engine: f.engine as never, now: () => clock });
  const p = s.submit(t('session-start', 0, '/active')); await flush(); f.release(); await p;
  clock = 10 * 60_000;
  const ticks = s.tick(); await flush();
  assert.equal(ticks.length, 1); assert.equal(f.calls.at(-1)!.kind, 'periodic-dirty');
  f.release(); await Promise.all(ticks);
  clock = 31 * 60_000;
  assert.equal(s.tick().length, 0, 'inactive for > 30 min (the periodic capture itself is not activity)');
});
