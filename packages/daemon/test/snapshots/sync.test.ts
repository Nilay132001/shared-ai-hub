// packages/daemon/test/snapshots/sync.test.ts — the risky "snapshot then allow" path (contract §9): a deadline aborts
// the capture with `timeout` and leaves no row and no ref; the stat cache makes a warm capture of an unchanged 10 k-file
// tree fast. AIHUB_BENCH=1 prints p50/p95/p99/max for the M2 2.11 named-exception rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRepo, git, sparseFile } from '../../../fixtures/src/git-trees.ts';
import { TOO_LARGE_NOT_HASHED } from '../../src/snapshots/capture.ts';
import { writeInside } from '../../../fixtures/src/tree.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { makeEngine, must, trig } from './helpers.ts';

function bigTree(label: string, files: number): string {
  const root = initRepo(label);
  for (let i = 0; i < files; i++) writeInside(root, `d${i % 100}/f${i}.txt`, `file ${i}\n`.repeat(20));
  return root;
}

test('sync: the deadline is wall-clock: a cold 3 000-file capture with 5 ms returns timeout within deadline + 100 ms, records nothing (review I3)', async () => {
  const { engine } = makeEngine();
  const root = bigTree('sync-timeout', 3000);
  const t0 = Date.now();
  const r = await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: 5, startedAt: t0 });
  const elapsed = Date.now() - t0;
  assert.equal(!r.ok && r.error, 'timeout');
  assert.ok(elapsed <= (STRICT ? 105 : 1000), `returned after ${elapsed} ms`);
  assert.equal(engine.list().length, 0);
  const ok = must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null }));
  const refs = storeGit(engine.storeDir(ok.row.repoId), ['for-each-ref', '--format=%(refname)']).toString().trim().split('\n');
  assert.equal(refs.length, 2, 'no ref left over from the aborted capture');
});

test('sync: a deadline-bound capture does not hash a too-large file (size only, noted); a normal capture does (review I3)', async () => {
  const { engine } = makeEngine();
  const root = initRepo('sync-large');
  sparseFile(join(root, 'big.bin'), 300 * 1024 * 1024);
  writeFileSync(join(root, 'a.txt'), 'a\n');
  const t0 = Date.now();
  const r = must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: 1400, startedAt: t0 }));
  assert.ok(Date.now() - t0 < (STRICT ? 1500 : 5000));
  const e = r.report.entries.find((x) => x.path === 'big.bin')!;
  assert.deepEqual([e.sha256, e.note, e.size], [null, TOO_LARGE_NOT_HASHED, 300 * 1024 * 1024]);
  writeFileSync(join(root, 'a.txt'), 'b\n');
  const r2 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.match(r2.report.entries.find((x) => x.path === 'big.bin')!.sha256 ?? '', /^[0-9a-f]{64}$/);
});

test('sync: a deadline that passed before the capture started (RPC receipt) is refused at once', async () => {
  const { engine } = makeEngine();
  const root = initRepo('sync-late');
  writeFileSync(join(root, 'a.txt'), 'a\n');
  const r = await engine.capture({ trigger: trig(root, 'risky-sync'), pin: null, deadlineMs: 1400, startedAt: Date.now() - 2000 });
  assert.equal(!r.ok && r.error, 'timeout');
});

test('sync: a warm capture of a 10 k-file tree with one changed file is much faster than cold (stat cache); ≤ 1.5 s when AIHUB_TIMING=1', { timeout: 120_000 }, async () => {
  const { engine } = makeEngine();
  const root = bigTree('sync-warm', 10_000);
  // files must be older than the 2 s racy-mtime guard when the cache entry is taken, or the next capture re-reads them
  await new Promise((r) => setTimeout(r, 2100));
  const cold = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));   // fills the stat cache
  writeFileSync(join(root, 'd1', 'f1.txt'), 'changed\n');
  const r = must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null },
    deadlineMs: STRICT ? 1400 : null }));
  assert.ok(r.durationMs < cold.durationMs / 2, `warm ${r.durationMs} ms vs cold ${cold.durationMs} ms`);
  if (STRICT) assert.ok(r.durationMs < 1500, `warm 10 k capture took ${r.durationMs} ms`);
});

/** Strict wall-clock assertions only on an idle machine (`AIHUB_TIMING=1`, Task 6.10 step 1b); the default suite runs
 *  ~60 test files in parallel, where an honest deadline correctly fails closed. Loose bounds still apply by default. */
const STRICT = process.env.AIHUB_TIMING === '1';

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)];

test('bench (AIHUB_BENCH=1): risky-sync rows — small repo, 10 k files, 20 × 50 MiB untracked; cold and warm', { skip: process.env.AIHUB_BENCH !== '1', timeout: 30 * 60_000 }, async () => {
  const rows: Record<string, number[]> = {};
  const runs = Number(process.env.AIHUB_BENCH_RUNS ?? '30');
  const cases: [string, () => string][] = [
    ['small (20 files)', () => bigTree('bench-small', 20)],
    ['10k files', () => bigTree('bench-10k', 10_000)],
    ...(process.env.AIHUB_BENCH_1G === '1' ? [['1 GiB untracked (20 x 50 MiB)', () => { const r = initRepo('bench-1g'); for (let i = 0; i < 20; i++) writeFileSync(join(r, `blob${i}.bin`), randomBytes(50 * 1024 * 1024)); return r; }] as [string, () => string]] : []),   // leaves ~2 GiB of temp data per run: opt-in only
  ];
  for (const [name, make] of cases) {
    const cold: number[] = []; const warm: number[] = [];
    const coldRuns = name.startsWith('1 GiB') ? 3 : Math.min(runs, 10);
    for (let i = 0; i < coldRuns; i++) {
      const { engine } = makeEngine();                                                     // fresh store + empty cache = cold
      const root = make();
      cold.push(must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null })).durationMs);
      if (i === 0) {
        await new Promise((r) => setTimeout(r, 2100));
        for (let k = 0; k < runs; k++) {
          writeFileSync(join(root, `touch-${k}.txt`), `${k}\n`);
          warm.push(must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null })).durationMs);
        }
      }
    }
    rows[`${name} cold`] = cold; rows[`${name} warm`] = warm;
  }
  const lines = Object.entries(rows).map(([k, v]) => `${k}: n=${v.length} p50=${pct(v, 50)} p95=${pct(v, 95)} p99=${pct(v, 99)} max=${Math.max(...v)} ms ${pct(v, 99) <= 1500 ? 'OK' : 'MISS (fallback: deny risky-snapshot-failed)'}`);
  console.log(lines.join('\n'));
  void git;
});

test('bench (AIHUB_BENCH=1): end-to-end through the RPC handler, and an aged store with fsck running (reviews M7, I4)', { skip: process.env.AIHUB_BENCH !== '1', timeout: 30 * 60_000 }, async () => {
  const { createSnapshotService } = await import('../../src/snapshots/service.ts');
  const { handleLine } = await import('../../src/rpc.ts');
  const { worktreeId } = await import('../../../core/src/ids.ts');
  const { realpathSync } = await import('node:fs');
  const runs = Number(process.env.AIHUB_BENCH_RUNS ?? '30');
  const aged = Number(process.env.AIHUB_BENCH_AGED ?? '200');
  const { engine } = makeEngine();
  const root = realpathSync.native(bigTree('bench-aged', 2000));
  engine.catalog.db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('e'.repeat(64), 1, 'claude', 's', 'SessionStart', worktreeId(root), null, '{}', 'spool:events.ndjson', 0, 1);
  for (let i = 0; i < aged; i++) {                               // age the store: `aged` snapshots, one changed file each
    writeFileSync(join(root, `d${i % 100}`, `f${i}.txt`), `aged ${i}\n`);
    must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  }
  const svc = createSnapshotService({ engine, db: engine.catalog.db, riskySync: true, syncPinsPerDay: 1_000_000 });
  const once = async (k: number) => {
    writeFileSync(join(root, `touch-${k}.txt`), `${k}\n`);
    const t0 = Date.now();
    const res = JSON.parse(await handleLine(JSON.stringify({ v: 1, id: k, method: 'snapshots.sync', params: { worktreePath: root,
      worktreeId: worktreeId(root), session: { app: 'claude', sessionId: 's' }, class: 'git-reset-hard' } }), svc.rpc));
    return { ms: Date.now() - t0, ok: !!res.result };
  };
  const idle: number[] = []; let idleFail = 0;
  for (let k = 0; k < runs; k++) { const r = await once(k); idle.push(r.ms); if (!r.ok) idleFail++; }
  const busy: number[] = []; let busyFail = 0;
  const fsck = engine.fsck(engine.list({ limit: 1 })[0].repoId);         // releases the lock between snapshots
  for (let k = runs; k < 2 * runs; k++) { const r = await once(k); busy.push(r.ms); if (!r.ok) busyFail++; }
  const f = await fsck;
  const line = (n: string, v: number[], fails: number) => `${n}: n=${v.length} p50=${pct(v, 50)} p95=${pct(v, 95)} p99=${pct(v, 99)} max=${Math.max(...v)} ms, timeouts=${fails} ${pct(v, 99) <= 1500 && fails === 0 ? 'OK' : 'MISS (fallback: deny risky-snapshot-failed)'}`;
  console.log([line(`rpc end-to-end, aged store (${aged} snapshots, 2 000 files), idle`, idle, idleFail),
    line(`rpc end-to-end, aged store, during fsck (fsck ok=${f.ok})`, busy, busyFail)].join('\n'));
});
