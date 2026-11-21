// packages/daemon/test/crash.test.ts — master plan 3.6: kill -9 during writes, then check the database.
// Four workloads: ingest, ledger, reconcile (worker processes) and a real aihubd process ingesting a spool.
// Default 5 trials per workload in the normal suite; the acceptance run is
//   AIHUB_CRASH_TRIALS=200 node --test packages/daemon/test/crash.test.ts
// Limit: kill -9 leaves the OS page cache intact, so it cannot tell synchronous=FULL from NORMAL (power loss is not
// simulated); it proves transaction atomicity and offset consistency, not durability against power loss.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { decodeFrame } from '../../core/src/frame.ts';
import { openDb } from '../src/db.ts';
import { ingestSpool, spoolSource } from '../src/ingest.ts';
import { nullLogger } from '../src/log.ts';
import { adapterSource, createReconciler } from '../src/reconciler.ts';
import { checkSpoolRecord } from '../src/spool-record.ts';
import { DAEMON_NODE_FLAGS } from '../src/peercred.ts';
import { rpcCall } from '../src/client.ts';
import { MAIN, tempHome } from './helpers.ts';
import { seedCrashStub, spoolLine } from './spool-fixtures.ts';

const TRIALS = Number(process.env.AIHUB_CRASH_TRIALS ?? 5);
const WORKER = fileURLToPath(new URL('./crash-worker.ts', import.meta.url));

// One synthetic spool reused by every trial: 20 000 lines, 1 % corrupt, 1 % duplicates.
const SPOOL = (() => {
  const parts: string[] = [];
  for (let i = 0; i < 20_000; i++) {
    if (i % 100 === 37) parts.push('{"v":1,"half":\n');
    else if (i % 100 === 38) parts.push(spoolLine({ seq: i - 5, sessionId: `fake-session-${(i - 5) % 20}` }));   // duplicate
    else parts.push(spoolLine({ seq: i, sessionId: `fake-session-${i % 20}` }));
  }
  return Buffer.from(parts.join(''));
})();

/** Valid event ids and bad-line count in spool bytes [0, end). */
function expectedPrefix(end: number): { ids: Set<string>; bad: number } {
  const ids = new Set<string>();
  let bad = 0;
  for (const line of SPOOL.subarray(0, end).toString('utf8').split('\n')) {
    if (line === '') continue;
    const d = decodeFrame<Record<string, unknown>>(line);
    const c = d.ok ? checkSpoolRecord(d.value) : null;
    if (c?.ok) ids.add(c.record.id); else bad++;
  }
  return { ids, bad };
}

interface Run { finished: boolean; out: string }

/** Spawn, wait for `readyMarker` on stdout (or spawn time if null), kill -9 after `killAfterMs`. */
function runAndKill(args: string[], env: Record<string, string>, readyMarker: string | null, killAfterMs: number): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    let timer: NodeJS.Timeout | null = null;
    const arm = () => { timer ??= setTimeout(() => child.kill('SIGKILL'), killAfterMs); };
    if (readyMarker === null) arm();
    child.stdout!.on('data', (b) => { out += b; if (readyMarker !== null && out.includes(readyMarker)) arm(); });
    child.on('error', reject);
    child.on('exit', () => { if (timer) clearTimeout(timer); resolve({ finished: out.includes('done\n'), out }); });
  });
}

// Kill timing. A fixed window (e.g. 0–200 ms after ready) only means "mid-write" on a machine of a given speed: under
// parallel-suite load the same kill lands before the first commit, and on a fast machine after the last one. Each
// killed trial is therefore preceded by an unkilled reference run of the same workload on its own temp home, and the
// kill delay is a uniform fraction [KILL_LO, KILL_HI) of that run's ready→complete time. The ≥ half mid-write gate and
// every oracle are unchanged; only the timing adapts. Misses are reported as early (nothing committed) or late (done).
const KILL_LO = 0.1;
const KILL_HI = 0.5;   // a miss needs the reference to be ≥ 2× slower than its trial (a load spike)
const killDelay = (refMs: number): number => Math.floor(refMs * (KILL_LO + Math.random() * (KILL_HI - KILL_LO)));
const REF_TIMEOUT_MS = 120_000;

/** Unkilled reference run of a worker workload: ms from `ready` to `done` on stdout (setup, so retried once). */
async function workerRefMs(home: () => string, workload: string): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, [WORKER, home(), workload], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        let tReady = 0;
        let tDone = 0;
        const guard = setTimeout(() => child.kill('SIGKILL'), REF_TIMEOUT_MS);
        child.stdout!.on('data', (b) => {
          out += b;
          if (!tReady && out.includes('ready\n')) tReady = performance.now();
          if (!tDone && out.includes('done\n')) tDone = performance.now();
        });
        child.on('error', reject);
        child.on('exit', (code) => {
          clearTimeout(guard);
          if (code === 0 && tReady && tDone) resolve(tDone - tReady);
          else reject(new Error(`reference ${workload} run did not complete (exit ${code})`));
        });
      });
    } catch (e) { if (attempt >= 1) throw e; }
  }
}

/** Unkilled reference run of a real aihubd: ms from `aihubd ready` until the whole spool is ingested (status offset). */
async function daemonRefMs(): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const { home } = prepSpoolHome();
    const child = spawn(process.execPath, [...DAEMON_NODE_FLAGS, MAIN], { env: { ...process.env, AIHUB_HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = new Promise<void>((r) => child.on('exit', () => r()));
    try {
      let out = '';
      const tReady = await new Promise<number>((resolve, reject) => {
        child.stdout!.on('data', (b) => { out += b; if (out.includes('aihubd ready')) resolve(performance.now()); });
        child.on('exit', () => reject(new Error('reference aihubd exited before ready')));
      });
      const sock = join(home, 'run', 'aihubd.sock');
      const until = Date.now() + REF_TIMEOUT_MS;
      for (;;) {
        const st = await rpcCall(sock, 'status', {}, 10_000).catch(() => null) as { components: { ingest: { offset?: number } } } | null;
        if (st?.components.ingest.offset === SPOOL.length) return performance.now() - tReady;
        if (Date.now() > until) throw new Error('reference aihubd did not finish ingesting');
        await new Promise((r) => setTimeout(r, 5));
      }
    } catch (e) {
      if (attempt >= 1) throw e;
    } finally {
      child.kill('SIGTERM');
      await exited;
    }
  }
}

const refSummary = (refs: number[]): string => {
  const s = [...refs].sort((a, b) => a - b);
  return `reference ready→complete min ${Math.round(s[0])} / median ${Math.round(s[s.length >> 1])} / max ${Math.round(s[s.length - 1])} ms`;
};

const check = (db: DatabaseSync) => {
  assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
};

function prepSpoolHome(): { home: string; spoolFile: string } {
  const home = tempHome();
  mkdirSync(join(home, 'spool'));
  const spoolFile = join(home, 'spool', 'events.ndjson');
  writeFileSync(spoolFile, SPOOL);
  return { home, spoolFile };
}

/** Shared ingest oracle: events == committed prefix; quarantine == bad lines in it; resume completes exactly once. */
function verifySpoolDb(home: string, spoolFile: string, trial: number, lastReported: number): number {
  const all = expectedPrefix(SPOOL.length);
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  check(db);
  const off = (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(spoolSource(spoolFile)) as { offset: number } | undefined)?.offset ?? 0;
  assert.ok(off >= lastReported, `trial ${trial}: stored offset ${off} is behind the last commit the worker reported (${lastReported})`);
  const want = expectedPrefix(off);
  const got = new Set((db.prepare('SELECT id FROM events').all() as { id: string }[]).map((r) => r.id));
  assert.deepEqual(got, want.ids, `trial ${trial}: events must equal the committed prefix (offset ${off})`);
  assert.equal((db.prepare('SELECT count(*) AS n FROM quarantine').get() as { n: number }).n, want.bad, `trial ${trial}: quarantine count`);
  ingestSpool(db, spoolFile);
  const final = (db.prepare('SELECT id FROM events').all() as { id: string }[]).map((r) => r.id);
  assert.equal(final.length, all.ids.size, `trial ${trial}: no lost and no duplicate events after resume`);
  assert.deepEqual(new Set(final), all.ids);
  // append-only cursor: seq order is spool order across the crash and the resume (what M6 relies on)
  const offs = (db.prepare('SELECT source_offset FROM events ORDER BY seq').all() as { source_offset: number }[]).map((r) => r.source_offset);
  assert.ok(offs.every((o, i) => i === 0 || o > offs[i - 1]), `trial ${trial}: seq order must follow spool order`);
  check(db);
  db.close();
  return off;
}

const lastCommit = (out: string): number => {
  const m = [...out.matchAll(/^c (\d+)$/gm)];
  return m.length ? Number(m[m.length - 1][1]) : 0;
};

test(`kill -9 during spool ingest ×${TRIALS}: DB consistent, events == exactly the committed prefix, last reported commit kept, resume exact`, async () => {
  let midWork = 0;
  let early = 0;
  let late = 0;
  const refs: number[] = [];
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const ref = await workerRefMs(() => prepSpoolHome().home, 'ingest');
    refs.push(ref);
    const { home, spoolFile } = prepSpoolHome();
    const run = await runAndKill([WORKER, home, 'ingest'], {}, 'ready\n', killDelay(ref));
    const off = verifySpoolDb(home, spoolFile, trial, lastCommit(run.out));
    if (!run.finished && off > 0 && off < SPOOL.length) midWork++;
    else if (off === 0) early++; else late++;
  }
  console.log(`# ingest: ${TRIALS} trials, ${midWork} killed mid-ingest, ${Date.now() - t0} ms; misses ${early} early / ${late} late; ${refSummary(refs)}`);
  if (TRIALS >= 5) assert.ok(midWork >= Math.ceil(TRIALS / 2), `only ${midWork}/${TRIALS} kills landed mid-ingest; the harness is not exercising crashes`);
});

test(`kill -9 of a real aihubd process ingesting a spool ×${TRIALS}: same oracle as ingest`, async () => {
  let midWork = 0;
  let early = 0;
  let late = 0;
  const refs: number[] = [];
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const ref = await daemonRefMs();
    refs.push(ref);
    const { home, spoolFile } = prepSpoolHome();
    const run = await runAndKill([...DAEMON_NODE_FLAGS, MAIN], { AIHUB_HOME: home }, 'aihubd ready', killDelay(ref));
    const off = verifySpoolDb(home, spoolFile, trial, 0);
    if (!run.finished && off > 0 && off < SPOOL.length) midWork++;
    else if (off === 0) early++; else late++;
  }
  console.log(`# daemon: ${TRIALS} trials, ${midWork} killed mid-ingest, ${Date.now() - t0} ms; misses ${early} early / ${late} late; ${refSummary(refs)}`);
  if (TRIALS >= 5) assert.ok(midWork >= Math.ceil(TRIALS / 2), `only ${midWork}/${TRIALS} kills landed mid-ingest`);
});

test(`kill -9 during reconciler writes ×${TRIALS}: per session, records == exactly the stub records up to the stored offset; resume exact`, async () => {
  let midWork = 0;
  let early = 0;
  let late = 0;
  const refs: number[] = [];
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const ref = await workerRefMs(tempHome, 'reconcile');
    refs.push(ref);
    const home = tempHome();
    const run = await runAndKill([WORKER, home, 'reconcile'], {}, 'ready\n', killDelay(ref));
    const db = openDb(join(home, 'db', 'aihub.sqlite'));
    check(db);
    let total = 0;
    for (let s = 0; s < 50; s++) {
      const sid = `fake-crash-${s}`;
      const off = (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(adapterSource('claude', sid)) as { offset: number } | undefined)?.offset ?? 0;
      const ids = new Set((db.prepare('SELECT record_id FROM records WHERE session_id = ?').all(sid) as { record_id: string }[]).map((r) => r.record_id));
      assert.deepEqual(ids, new Set(Array.from({ length: off }, (_, i) => `r${i + 1}`)), `trial ${trial} ${sid}: records must equal offsets 1..${off}`);
      total += off;
    }
    if (!run.finished && total > 0 && total < 100_000) midWork++;
    else if (total === 0) early++; else late++;
    const rec = createReconciler({ db, adapters: [seedCrashStub(join(home, 'fake-store'))], log: nullLogger, batchLimit: 500, maxBatchesPerSession: 1000 });
    await rec.tick();
    assert.equal((db.prepare('SELECT count(*) AS n FROM records').get() as { n: number }).n, 100_000, `trial ${trial}: resume completes exactly`);
    check(db);
    db.close();
  }
  console.log(`# reconcile: ${TRIALS} trials, ${midWork} killed mid-write, ${Date.now() - t0} ms; misses ${early} early / ${late} late; ${refSummary(refs)}`);
  if (TRIALS >= 5) assert.ok(midWork >= Math.ceil(TRIALS / 2), `only ${midWork}/${TRIALS} kills landed mid-write`);
});

test(`kill -9 during ledger writes ×${TRIALS}: DB consistent, every task has all 5 items or none exist`, async () => {
  let midWork = 0;
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const home = tempHome();
    const { finished } = await runAndKill([WORKER, home, 'ledger'], {}, 'ready\n', 20 + Math.floor(Math.random() * 200));
    const db = new DatabaseSync(join(home, 'db', 'aihub.sqlite'));
    check(db);
    const tasks = (db.prepare('SELECT count(*) AS n FROM tasks').get() as { n: number }).n;
    const partial = (db.prepare('SELECT count(*) AS n FROM tasks t WHERE (SELECT count(*) FROM items i WHERE i.task_id = t.id) != 5').get() as { n: number }).n;
    assert.equal(partial, 0, `trial ${trial}: a task with a partial item set`);
    assert.equal((db.prepare('SELECT count(*) AS n FROM items').get() as { n: number }).n, tasks * 5);
    if (!finished && tasks > 0) midWork++;
    db.close();
  }
  console.log(`# ledger: ${TRIALS} trials, ${midWork} killed mid-write, ${Date.now() - t0} ms`);
  if (TRIALS >= 5) assert.ok(midWork >= Math.ceil(TRIALS / 2), `only ${midWork}/${TRIALS} kills landed mid-write`);
});

test('the harness spool really contains corrupt lines and duplicates', () => {
  const all = expectedPrefix(SPOOL.length);
  assert.equal(all.bad, 200);
  assert.equal(all.ids.size, 20_000 - 400);
  assert.ok(readFileSync(WORKER, 'utf8').includes("process.stdout.write('ready\\n')"));
});
