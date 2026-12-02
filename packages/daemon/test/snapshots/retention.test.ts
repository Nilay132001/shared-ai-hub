// packages/daemon/test/snapshots/retention.test.ts — master plan 6.3: a simulated 40-day timeline → expected survivors,
// computed by an independent reference; pins never dropped; thinning on a real store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPrng } from '../../../fixtures/src/prng.ts';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { DAY, HOUR, NORMAL_SCHEDULE, THIN_SCHEDULE, pinActive, planRetention } from '../../src/snapshots/retention.ts';
import type { RetentionRow, Schedule, TaskState } from '../../src/snapshots/retention.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { restoreCompare } from '../../src/snapshots/integrity.ts';
import { makeEngine, must, trig } from './helpers.ts';

const T0 = Date.UTC(2026, 9, 1);   // 2026-10-01 00:00 UTC

/** Independent reference: active pin → keep; younger than `allMs` → keep; otherwise keep iff it is the newest
 *  unpinned, non-young row of its worktree in the same UTC hour (age < hourlyMs) or UTC day (age < dailyMs) bucket. */
function reference(rows: RetentionRow[], now: number, s: Schedule, tasks: (id: string) => TaskState | undefined): Set<string> {
  const active = (r: RetentionRow) => r.pins.some((p) => {
    if (p.until !== null) return now < p.until;
    if (p.task !== null) { const c = tasks(p.task)?.closedAt ?? null; return c === null || now < c + 30 * DAY; }
    return now < p.createdAt + (p.reason === 'user' ? 90 : 30) * DAY;   // Nilay Q9: user pins 90 d
  });
  const bucket = (r: RetentionRow): string | null => {
    const age = now - r.capturedAt;
    if (age < s.allMs) return null;
    if (age < s.hourlyMs) return `${r.worktree}/h/${Math.floor(r.capturedAt / HOUR)}`;
    if (age < s.dailyMs) return `${r.worktree}/d/${Math.floor(r.capturedAt / DAY)}`;
    return 'drop';
  };
  const out = new Set<string>();
  for (const r of rows) {
    if (active(r) || now - r.capturedAt < s.allMs) { out.add(r.id); continue; }
    const b = bucket(r);
    if (b === 'drop' || b === null) continue;
    const newer = rows.some((x) => x !== r && !active(x) && bucket(x) === b && (x.capturedAt > r.capturedAt || (x.capturedAt === r.capturedAt && x.id > r.id)));
    if (!newer) out.add(r.id);
  }
  return out;
}

function timeline(seed: number): { rows: RetentionRow[]; tasks: Map<string, TaskState> } {
  const p = createPrng(seed).fork('timeline');
  const rows: RetentionRow[] = [];
  const tasks = new Map<string, TaskState>([['T1', { closedAt: T0 + 5 * DAY }], ['T2', { closedAt: null }], ['T3', { closedAt: T0 + 30 * DAY }]]);
  let t = T0;
  let n = 0;
  while (t < T0 + 40 * DAY) {
    t += p.int(1, 150) * 60_000;
    const wt = p.pick(['w1', 'w2']);
    const pins = p.float() < 0.04
      ? [{ reason: p.pick(['handoff', 'pre-risky-command', 'user', 'pre-restore', 'interrupted'] as const), task: p.pick([null, 'T1', 'T2', 'T3']), until: null, createdAt: t }]
      : [];
    rows.push({ id: `r${String(n++).padStart(5, '0')}`, worktree: wt, capturedAt: t, pins });
  }
  return { rows, tasks };
}

test('retention: schedules are the spec values (spec §5: all 24 h, hourly 7 d, daily 30 d; thin: 6 h / 2 d / 7 d)', () => {
  assert.deepEqual({ ...NORMAL_SCHEDULE }, { allMs: 86_400_000, hourlyMs: 604_800_000, dailyMs: 2_592_000_000 });
  assert.deepEqual({ ...THIN_SCHEDULE }, { allMs: 21_600_000, hourlyMs: 172_800_000, dailyMs: 604_800_000 });
});

test('retention: 40-day timeline matches the reference (normal and thin schedules, 5 seeds)', () => {
  for (let seed = 1; seed <= 5; seed++) {
    const { rows, tasks } = timeline(seed);
    const now = T0 + 40 * DAY;
    for (const s of [NORMAL_SCHEDULE, THIN_SCHEDULE]) {
      const plan = planRetention(rows, now, s, (id) => tasks.get(id));
      assert.deepEqual(new Set(plan.keep), reference(rows, now, s, (id) => tasks.get(id)), `seed ${seed}: survivors == reference`);
      assert.equal(plan.keep.length + plan.drop.length, rows.length);
      assert.ok(plan.drop.length > 0 && plan.keep.length > 0);
    }
  }
});

test('retention: pin rules — task open/closed+30d, user created+90d (Q9), others created+30d, explicit until', () => {
  const tasks = (id: string) => ({ open: { closedAt: null }, closed: { closedAt: T0 } } as Record<string, TaskState>)[id];
  const pin = (reason: 'user' | 'handoff' | 'pre-restore', task: string | null, until: number | null = null) => ({ reason, task, until, createdAt: T0 });
  assert.equal(pinActive(pin('handoff', 'open'), T0 + 400 * DAY, tasks), true);
  assert.equal(pinActive(pin('handoff', 'closed'), T0 + 29 * DAY, tasks), true);
  assert.equal(pinActive(pin('handoff', 'closed'), T0 + 30 * DAY, tasks), false);
  assert.equal(pinActive(pin('user', null), T0 + 89 * DAY), true);
  assert.equal(pinActive(pin('user', null), T0 + 90 * DAY), false, 'user pins without a task expire 90 d after creation (Q9)');
  assert.equal(pinActive(pin('user', 'open'), T0 + 400 * DAY, tasks), true, 'a user pin on an open task follows the task');
  assert.equal(pinActive(pin('pre-restore', null), T0 + 31 * DAY), false);
  assert.equal(pinActive(pin('handoff', 'open', T0 + DAY), T0 + 2 * DAY, tasks), false, 'releaseTaskPins until wins');
});

test('retention: thinning a real store drops refs and rows, keeps pinned and young snapshots restorable', async () => {
  let clock = T0;
  const { engine } = makeEngine({ now: () => clock });
  const root = initRepo('thin');
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    clock = T0 + i * 10 * 60_000;                                    // every 10 min for 2 h, 40 days ago
    writeFileSync(join(root, 'f.txt'), `v${i}\n`);
    ids.push(must(await engine.capture({ trigger: trig(root, 'user', clock), pin: i === 3 ? { reason: 'user', task: null } : null, deadlineMs: null })).row.id);
  }
  clock = T0 + 40 * DAY;
  writeFileSync(join(root, 'f.txt'), 'now\n');
  const fresh = must(await engine.capture({ trigger: trig(root, 'user', clock), pin: null, deadlineMs: null })).row;
  const r = await engine.thin(clock);
  assert.equal(r.dropped, 11);
  const left = engine.list().map((x) => x.id).sort();
  assert.deepEqual(left, [ids[3], fresh.id].sort());
  const store = engine.storeDir(fresh.repoId);
  const refs = storeGit(store, ['for-each-ref', '--format=%(refname)']).toString().trim().split('\n');
  assert.equal(refs.length, 4, 'two refs per surviving snapshot');
  for (const id of left) assert.ok(restoreCompare(store, engine.catalog.get(id)!));
});

test('retention: a pin committed by another process between the plan and the delete is honoured (review I1)', async () => {
  let clock = T0;
  let otherProcessPins: (() => void) | null = null;
  const { engine } = makeEngine({ now: () => clock, beforeThinRemove: () => otherProcessPins?.() });
  const root = initRepo('thin-race');
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    clock = T0 + i * 60_000;
    writeFileSync(join(root, 'f.txt'), `v${i}\n`);
    ids.push(must(await engine.capture({ trigger: trig(root, 'user', clock), pin: null, deadlineMs: null })).row.id);
  }
  clock = T0 + 40 * DAY;
  // a second connection to the same database = the CLI process
  const { DatabaseSync } = await import('node:sqlite');
  const { Catalog } = await import('../../src/snapshots/catalog.ts');
  const cli = new Catalog(new DatabaseSync(engine.catalog.db.location()!, { timeout: 5000 }));
  otherProcessPins = () => { cli.pin(ids[1], 'user', null, clock); };
  const r = await engine.thin(clock);
  assert.equal(r.dropped, 2);
  assert.deepEqual(engine.list().map((x) => x.id), [ids[1]], 'the snapshot pinned after planning survived');
  assert.ok(restoreCompare(engine.storeDir(engine.catalog.get(ids[1])!.repoId), engine.catalog.get(ids[1])!));
});

test('retention: orphan refs (no catalog row, > 10 min old) are listed by fsck and dropped by thinning (review I11)', async () => {
  let clock = T0;
  const { engine } = makeEngine({ now: () => clock });
  const root = initRepo('orphans');
  writeFileSync(join(root, 'f.txt'), 'x\n');
  const row = must(await engine.capture({ trigger: trig(root, 'user', clock), pin: null, deadlineMs: null })).row;
  engine.catalog.removeIfUnpinned([row.id], () => false);     // simulate a crash between fast-import and the catalog insert
  clock = T0 + 5 * 60_000;
  assert.deepEqual(engine.orphanRefs(row.repoId), [], 'younger than the grace period');
  clock = T0 + 11 * 60_000;
  assert.deepEqual((await engine.fsck(row.repoId)).orphans.sort(), [row.ref, row.reportRef].sort());
  const t = await engine.thin(clock);
  assert.equal(t.orphans, 2);
  assert.equal(storeGit(engine.storeDir(row.repoId), ['for-each-ref', 'refs/snap/', 'refs/snap-report/']).toString(), '');
});
