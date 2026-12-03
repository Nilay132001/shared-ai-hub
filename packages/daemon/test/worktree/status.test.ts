// status.test.ts — `worktree_status` (owner M11) in the exact M10 v3 shape; lease state uses the holder's lifecycle;
// a refused worktree is reported conservatively, not as a failed call. Metadata only.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Lifecycle } from '../../../core/src/contracts/takeover.ts';
import { LeaseService } from '../../src/worktree/lease.ts';
import { createLabWorktree } from '../../src/worktree/labWorktree.ts';
import { worktreeStatus } from '../../src/worktree/status.ts';
import { listWorktrees } from '../../src/worktree/discovery.ts';
import { g, labRepo, tempLab } from './helpers.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const IDLE = 15 * 60 * 1000;
const NOW = 1_700_000_000_000;
const ROW_KEYS = ['path', 'worktreeId', 'branch', 'head', 'dirty', 'task', 'lease', 'overlaps'];

test('worktree_status: M10 v3 row shape, lease held / idle / ended, active task, per-worktree overlaps, no content', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const a = createLabWorktree({ labRoot: lab, repo, name: 'a' });
  const b = createLabWorktree({ labRoot: lab, repo, name: 'b' });
  const c = createLabWorktree({ labRoot: lab, repo, name: 'c' });
  let now = NOW;
  const life: Record<string, Lifecycle> = { 'claude:e-1': 'ended' };
  const lifecycle = (r: { app: string; sessionId: string }) => life[`${r.app}:${r.sessionId}`] ?? 'active';
  const leases = new LeaseService({ hubHome: mkdtempSync(join(tmpdir(), 'aihub-hub-')), idleMs: IDLE, now: () => now, holderState: (r) => ({ lifecycle: lifecycle(r), interrupt: null }), suggest: () => null });
  leases.acquire(sha(b.path), b.path, { app: 'cursor', sessionId: 'u-1' }, 'session-start');
  now += IDLE;
  leases.acquire(sha(a.path), a.path, { app: 'codex', sessionId: 'c-1' }, 'session-start');
  leases.acquire(sha(c.path), c.path, { app: 'claude', sessionId: 'e-1' }, 'session-start');
  writeFileSync(join(a.path, 'a.txt'), 'A-CONTENT\n');
  writeFileSync(join(b.path, 'a.txt'), 'B-CONTENT\n');
  const st = worktreeStatus(repo, { leases, tasks: { activeTask: (w) => (w === sha(a.path) ? 'task-a' : null) }, now: now + 1000, idleMs: IDLE, baseRef: 'main', lifecycle });
  assert.deepEqual(Object.keys(st), ['v', 'worktrees']);
  for (const r of st.worktrees) assert.deepEqual(Object.keys(r), ROW_KEYS);
  assert.deepEqual(st.worktrees.map((w) => [w.branch, w.dirty, w.lease?.state ?? null, w.lease?.app ?? null, w.task, w.overlaps]), [
    ['main', false, null, null, null, []],
    ['aihub/a', true, 'held', 'codex', 'task-a', ['a.txt']],
    ['aihub/b', true, 'idle', 'cursor', null, ['a.txt']],
    ['aihub/c', false, 'ended', 'claude', null, []]]);
  assert.ok(!JSON.stringify(st).includes('CONTENT'), 'no file content');
});

test('M11-M5: a worktree git refuses is reported dirty with no overlaps; the call still succeeds', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const a = createLabWorktree({ labRoot: lab, repo, name: 'a' });
  g(repo, 'config', 'extensions.worktreeConfig', 'true');
  g(a.path, 'config', '--worktree', 'core.fsmonitor', '/bin/true');
  const leases = new LeaseService({ hubHome: mkdtempSync(join(tmpdir(), 'aihub-hub-')), idleMs: IDLE, now: () => NOW, holderState: () => ({ lifecycle: 'active', interrupt: null }), suggest: () => null });
  const st = worktreeStatus(repo, { leases, tasks: { activeTask: () => null }, now: NOW, idleMs: IDLE, baseRef: 'main', lifecycle: () => 'active' });
  assert.deepEqual(st.worktrees.map((w) => [w.branch, w.dirty, w.overlaps]), [['main', false, []], ['aihub/a', true, []]]);
});

test('review I2: the change scan has a time budget; a spent budget gives conservative rows and the call still answers', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  createLabWorktree({ labRoot: lab, repo, name: 'a' });
  const leases = new LeaseService({ hubHome: mkdtempSync(join(tmpdir(), 'aihub-hub-')), idleMs: IDLE, now: () => NOW, holderState: () => null, suggest: () => null });
  const st = worktreeStatus(repo, { leases, tasks: { activeTask: () => null }, now: NOW, idleMs: IDLE, baseRef: 'main', lifecycle: () => null, budgetMs: 0, list: listWorktrees(repo) });   // listed first (as bind-worktree does); the scan budget is spent
  assert.deepEqual(st.worktrees.map((w) => [w.branch, w.dirty, w.overlaps]), [['main', true, []], ['aihub/a', true, []]]);
});

test('review fix: the budget caps wall time per git process (config gate and command), measured with the injected clock', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  createLabWorktree({ labRoot: lab, repo, name: 'a' });
  const leases = new LeaseService({ hubHome: mkdtempSync(join(tmpdir(), 'aihub-hub-')), idleMs: IDLE, now: () => NOW, holderState: () => null, suggest: () => null });
  // every clock read advances 400 ms: a 1000 ms budget is spent after a few git processes, so later calls are refused
  // before spawning and the worktree gets the conservative row instead of running unbounded git calls.
  let t = 0;
  const clock = () => (t += 400);
  const st = worktreeStatus(repo, { leases, tasks: { activeTask: () => null }, now: NOW, idleMs: IDLE, baseRef: 'main', lifecycle: () => null, budgetMs: 1000, clock });
  assert.equal(st.worktrees.length, 2);
  assert.equal(st.worktrees[0].dirty, true, 'main is clean, but the budget ran out mid-scan (after the config gate) so it is conservative');
  assert.ok(t < 400 * 40, 'clock reads stay bounded (no git call chain ran past the spent budget)');
});

test('review I2: discovery runs inside the worktree_status budget (deadline starts before listWorktrees)', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const leases = new LeaseService({ hubHome: mkdtempSync(join(tmpdir(), 'aihub-hub-')), idleMs: IDLE, now: () => NOW, holderState: () => null, suggest: () => null });
  // each clock read advances 2 s: with a 3 s budget the listing itself runs out of time, so the call fails bounded
  let t = 0;
  const clock = () => (t += 2_000);
  assert.throws(() => worktreeStatus(repo, { leases, tasks: { activeTask: () => null }, now: NOW, idleMs: IDLE, baseRef: 'main', lifecycle: () => null, budgetMs: 3_000, clock }), /time budget spent/);
  // a caller-supplied deadline (bind-worktree lists first) is the same one the scan uses
  let u = 0;
  const c2 = () => (u += 1);
  const st = worktreeStatus(repo, { leases, tasks: { activeTask: () => null }, now: NOW, idleMs: IDLE, baseRef: 'main', lifecycle: () => null, until: 0, clock: c2, list: [] });
  assert.deepEqual(st.worktrees, []);
});

test('coordinator ruling I2: a slow `git worktree list` uses up the 3 s budget and the call stops there (time-scaled clock)', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  createLabWorktree({ labRoot: lab, repo, name: 'a' });
  const leases = new LeaseService({ hubHome: mkdtempSync(join(tmpdir(), 'aihub-hub-')), idleMs: IDLE, now: () => NOW, holderState: () => null, suggest: () => null });
  // 1 real ms = 1 simulated s: every git process (config gate, then `worktree list`) takes several real ms, i.e. far
  // more than 3 simulated s, so `git worktree list` itself is "slow". The budget started before listing, so the call
  // fails bounded right after it instead of scanning; the default budget (3 s) is what applies.
  const start = performance.now();
  const clock = () => (performance.now() - start) * 1000;
  let reads = 0;
  const counted = () => { reads++; return clock(); };
  assert.throws(() => worktreeStatus(repo, { leases, tasks: { activeTask: () => null }, now: NOW, idleMs: IDLE, baseRef: 'main', lifecycle: () => null, clock: counted }), /time budget spent/);
  assert.ok(reads <= 3, `stopped during discovery (${reads} clock reads: deadline, gate cap, list cap), no change scan ran`);
});
