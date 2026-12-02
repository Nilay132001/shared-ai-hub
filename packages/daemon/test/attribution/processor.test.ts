// packages/daemon/test/attribution/processor.test.ts — M7 Tasks 7.2–7.5 end to end on a temp git repo + temp DB:
// filtering, hashing, one transaction per batch, spool ingest lag, seeded undos (distinct scenarios, incl. one that
// must NOT be detected), seeded races, and the daemon side of a 10 000-change burst.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { AttributionStore } from '../../src/attribution/store.ts';
import { AttributionProcessor, IngestLagError } from '../../src/attribution/processor.ts';
import type { ProcessorOptions, ProcessorPorts } from '../../src/attribution/processor.ts';
import { gitBlobId } from '../../src/attribution/hash.ts';
import { gitIgnored } from '../../src/attribution/git-ignore.ts';
import type { PathVersion } from '../../src/attribution/revert.ts';
import type { SpoolEventView } from '../../src/attribution/tool-calls.ts';
import type { FsChange } from '../../../core/src/contracts/fswatch.ts';
import { parseAttribution } from '../../../core/src/contracts/attribution.ts';
import type { WorktreeId } from '../../../core/src/types.ts';
import { call as callIn, m6ToolClass } from './helpers.ts';

function lab(opts: Partial<ProcessorOptions> = {}, portOver: Partial<ProcessorPorts> = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m7-')));
  const root = join(base, 'repo');
  mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n*.log\n');
  const wid = createHash('sha256').update(root).digest('hex') as WorktreeId;
  const db = openDb(join(base, 'db', 'aihub.sqlite'));
  const store = new AttributionStore(db);
  const spool: SpoolEventView[] = [];
  const snaps = new Map<string, PathVersion[]>();
  const notified: string[] = [];
  const ports: ProcessorPorts = {
    spoolEvents: (w, from, to) => spool.filter((e) => e.worktree === w && e.at >= from && e.at <= to),
    spoolCaughtUp: () => true,
    toolClass: m6ToolClass,
    ignored: (r, p) => gitIgnored(r, p),
    isSecret: (abs) => /(^|\/)\.env[^/]*$/.test(abs),
    snapshotVersions: (_w, p) => snaps.get(p) ?? [],
    pendingRestore: () => null,
    notifyFsChange: (r) => { notified.push(r); },
    ...portOver,
  };
  let n = 0;
  const proc = new AttributionProcessor(store, ports, { maxHashBytes: 1024, newId: (at) => {
    const t = at.toString(32).toUpperCase().padStart(10, '0').replace(/[ILOU]/g, 'Z');
    return (t + String(++n).padStart(16, '0')) as never; }, ...opts });
  const write = (rel: string, s: string) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), s); };
  const mod = (path: string): FsChange => ({ path, flags: ['modified', 'is-file'] });
  const call = (p: Parameters<typeof callIn>[0]) => callIn({ ...p, worktree: wid, cwd: root });
  const snap = (rel: string, at: number, content: string, id: string) =>
    snaps.set(rel, [...(snaps.get(rel) ?? []), { at, blob: gitBlobId(Buffer.from(content)), snapshot: id, snapshotAt: at, source: null }]);
  return { base, root, wid, db, store, spool, snaps, snap, notified, proc, write, mod, call,
    cleanup: () => { db.close(); rmSync(base, { recursive: true, force: true }); } };
}

test('agent edit is exact; ignored, directories and git-meta are not attributed; rows persist and validate', async () => {
  const L = lab();
  try {
    L.write('src/app.ts', 'v1');
    L.write('node_modules/x/i.js', 'dep');
    L.write('debug.log', 'log');
    mkdirSync(join(L.root, 'emptydir'));
    L.spool.push(...L.call({ tool: 'Edit', pre: 1_000, post: 1_200, paths: ['src/app.ts'] }));   // relative, as Codex gives it
    const r = await L.proc.handleBatch(L.wid, L.root, 1_300, [
      { path: '.git/HEAD', flags: ['modified', 'is-file', 'git-meta'] }, L.mod('debug.log'), { path: 'emptydir', flags: ['created', 'is-dir'] },
      L.mod('node_modules/x/i.js'), { path: 'src/app.ts', flags: ['created', 'modified', 'is-file'] }]);
    assert.deepEqual(r.gitMeta, ['.git/HEAD']);
    assert.equal(r.ignored, 2);
    assert.equal(r.skipped, 1);
    assert.equal(r.attributions.length, 1);
    const a = r.attributions[0];
    assert.deepEqual([a.confidence, a.change], ['exact', 'created']);
    assert.equal(a.blob, gitBlobId(Buffer.from('v1')));
    assert.equal(a.contentSha256, createHash('sha256').update('v1').digest('hex'));
    assert.deepEqual(r.absPaths, [join(L.root, 'src/app.ts')]);
    assert.deepEqual(L.store.since(L.wid, 0), [a]);
    assert.equal(parseAttribution(a).ok, true);
    assert.deepEqual(L.notified, [L.root]);
    assert.throws(() => L.db.exec("UPDATE attributions SET confidence = 'exact'"), /immutable/);
  } finally { L.cleanup(); }
});

test('secret-pattern files are never hashed nor named in clear; big files are not hashed; removals have no hash', async () => {
  const L = lab();
  try {
    L.write('.env.local', 'SECRET=1');
    L.write('big.bin', 'x'.repeat(2048));
    const r = await L.proc.handleBatch(L.wid, L.root, 10, [L.mod('.env.local'), L.mod('big.bin'), { path: 'gone.txt', flags: ['removed', 'is-file'] }]);
    const [env, big, gone] = r.attributions;
    assert.equal(env.path, 'secret:' + createHash('sha256').update(join(L.root, '.env.local')).digest('hex'));
    assert.equal(env.contentSha256, null);
    assert.equal(r.absPaths[0], null);
    assert.equal(JSON.stringify(L.store.since(L.wid, 0)).includes('.env'), false);
    assert.equal(big.contentSha256, null);
    assert.deepEqual([gone.change, gone.blob], ['removed', null]);
  } finally { L.cleanup(); }
});

test('spool ingest lag: the batch waits for M3; if the spool never catches up nothing is stored (IngestLagError)', async () => {
  let caught = false, t = 0;
  const L = lab({ ingestWaitMs: 500, ingestPollMs: 100, now: () => t, sleep: async (ms) => { t += ms; if (t >= 300) caught = true; } },
    { spoolCaughtUp: () => caught });
  try {
    L.write('a.ts', '1');
    L.spool.push(...L.call({ tool: 'Edit', pre: 100, post: 200, paths: ['a.ts'] }));
    const r = await L.proc.handleBatch(L.wid, L.root, 300, [L.mod('a.ts')]);   // caught up after 3 polls
    assert.equal(r.attributions[0].confidence, 'exact');
    caught = false; t = 0;
    const never = lab({ ingestWaitMs: 500, ingestPollMs: 100, now: () => t, sleep: async (ms) => { t += ms; } }, { spoolCaughtUp: () => false });
    try {
      never.write('b.ts', '1');
      await assert.rejects(never.proc.handleBatch(never.wid, never.root, 300, [never.mod('b.ts')]), IngestLagError);
      assert.deepEqual(never.store.since(never.wid, 0), []);
    } finally { never.cleanup(); }
  } finally { L.cleanup(); }
});

test('one transaction per batch: a failure half-way stores nothing of the batch', async () => {
  let calls = 0;
  const L = lab({}, { pendingRestore: () => { if (++calls === 2) throw new Error('M6 port failed'); return null; } });
  try {
    L.write('a.ts', '1'); L.write('b.ts', '2');
    await assert.rejects(L.proc.handleBatch(L.wid, L.root, 10, [L.mod('a.ts'), L.mod('b.ts')]), /M6 port failed/);
    assert.deepEqual(L.store.since(L.wid, 0), []);
  } finally { L.cleanup(); }
});

test('hash budget per batch: files beyond it are stored without a hash and counted', async () => {
  const L = lab({ maxHashBytesPerBatch: 1_500 });
  try {
    for (const f of ['a', 'b', 'c']) L.write(`${f}.txt`, f.repeat(1_000));
    const r = await L.proc.handleBatch(L.wid, L.root, 10, ['a.txt', 'b.txt', 'c.txt'].map(L.mod));
    assert.deepEqual(r.attributions.map((a) => a.contentSha256 !== null), [true, false, false]);
    assert.equal(r.unhashedOverBudget, 2);
  } finally { L.cleanup(); }
});

test('seeded undos: editor undo, Codex undo of 3 files and a re-revert are detected; a rewind with no snapshot of the original and a user undoing their own edit are (correctly) not', async () => {
  const L = lab();
  try {
    const t = 10_000_000;
    // 1. editor undo of an agent edit (no tool call around the undo)
    L.write('u/one.ts', 'orig'); L.snap('u/one.ts', t, 'orig', '01ARZ3NDEKTSV4RRFFQ69G5F01');
    L.spool.push(...L.call({ tool: 'Edit', pre: t + 1_000, post: t + 1_100, paths: ['u/one.ts'] }));
    L.write('u/one.ts', 'agent'); await L.proc.handleBatch(L.wid, L.root, t + 1_200, [L.mod('u/one.ts')]);
    L.write('u/one.ts', 'orig');
    const r1 = await L.proc.handleBatch(L.wid, L.root, t + 90_000, [L.mod('u/one.ts')]);
    // 2. Codex undo (one shell call restoring three files a Claude edit changed)
    const files = ['u/a.ts', 'u/b.ts', 'u/c.ts'];
    for (const f of files) { L.write(f, `o-${f}`); L.snap(f, t, `o-${f}`, '01ARZ3NDEKTSV4RRFFQ69G5F02'); }
    L.spool.push(...L.call({ tool: 'MultiEdit', pre: t + 2_000, post: t + 2_100, paths: files }));
    for (const f of files) L.write(f, `agent-${f}`);
    await L.proc.handleBatch(L.wid, L.root, t + 2_200, files.map(L.mod));
    L.spool.push(...L.call({ app: 'codex', session: 'c-1', tool: 'exec_command', pre: t + 200_000, post: t + 200_500 }));
    for (const f of files) L.write(f, `o-${f}`);
    const r2 = await L.proc.handleBatch(L.wid, L.root, t + 200_400, files.map(L.mod));
    // 3. re-revert: back to the NEWER snapshot after a second agent edit
    L.write('u/two.ts', 'v1'); L.snap('u/two.ts', t, 'v1', '01ARZ3NDEKTSV4RRFFQ69G5F03');
    L.write('u/two.ts', 'v2'); L.snap('u/two.ts', t + 5_000, 'v2', '01ARZ3NDEKTSV4RRFFQ69G5F04');
    L.spool.push(...L.call({ tool: 'Edit', pre: t + 6_000, post: t + 6_100, paths: ['u/two.ts'] }));
    L.write('u/two.ts', 'v3'); await L.proc.handleBatch(L.wid, L.root, t + 6_200, [L.mod('u/two.ts')]);
    L.write('u/two.ts', 'v2');
    const r3 = await L.proc.handleBatch(L.wid, L.root, t + 300_000, [L.mod('u/two.ts')]);
    // 4. Claude rewind with NO snapshot of the original content → cannot be detected (spec §5.1 between captures)
    L.write('u/new.ts', 'never-captured');
    L.spool.push(...L.call({ tool: 'Edit', pre: t + 7_000, post: t + 7_100, paths: ['u/new.ts'] }));
    L.write('u/new.ts', 'agent'); await L.proc.handleBatch(L.wid, L.root, t + 7_200, [L.mod('u/new.ts')]);
    L.write('u/new.ts', 'never-captured');
    const r4 = await L.proc.handleBatch(L.wid, L.root, t + 400_000, [L.mod('u/new.ts')]);
    // 5. the user undoing their own edit (no agent in between) → no alert
    L.write('u/mine.ts', 'm0'); L.snap('u/mine.ts', t, 'm0', '01ARZ3NDEKTSV4RRFFQ69G5F05');
    L.write('u/mine.ts', 'm1'); await L.proc.handleBatch(L.wid, L.root, t + 8_000, [L.mod('u/mine.ts')]);
    L.write('u/mine.ts', 'm0');
    const r5 = await L.proc.handleBatch(L.wid, L.root, t + 500_000, [L.mod('u/mine.ts')]);

    assert.equal(r1.attributions[0].revertOf?.overwrote.kind, 'agent-edit-tool');
    assert.deepEqual(r2.attributions.map((a) => [a.source.kind, a.revertOf?.snapshot]), files.map(() => ['agent-shell-window', '01ARZ3NDEKTSV4RRFFQ69G5F02']));
    assert.equal(r3.attributions[0].revertOf?.snapshot, '01ARZ3NDEKTSV4RRFFQ69G5F04');
    assert.equal(r4.attributions[0].revertOf, null);
    assert.equal(r5.attributions[0].revertOf, null);
  } finally { L.cleanup(); }
});

test('seeded races: 20 races of two sources on one file inside 60 s → 20/20 conflict reports, none outside', async () => {
  const L = lab();
  try {
    let reports = 0, t = 1_000_000;
    for (let i = 0; i < 20; i++) {
      const rel = `race/f${i}.ts`;
      L.write(rel, `a${i}`);
      L.spool.push(...L.call({ tool: 'Edit', pre: t, post: t + 100, paths: [rel] }));
      await L.proc.handleBatch(L.wid, L.root, t + 200, [L.mod(rel)]);
      L.write(rel, `b${i}`);
      if (i % 2 === 0) L.spool.push(...L.call({ app: 'codex', session: 'c-2', tool: 'apply_patch', pre: t + 5_000, post: t + 5_100, paths: [rel] }));
      const r = await L.proc.handleBatch(L.wid, L.root, t + 5_200, [L.mod(rel)]);   // odd: unknown writer (user/editor)
      if (r.attributions[0].conflict) reports++;
      t += 1_000_000;
    }
    assert.equal(reports, 20);
    L.write('calm.ts', '1');
    L.spool.push(...L.call({ tool: 'Edit', pre: t, post: t + 1, paths: ['calm.ts'] }));
    await L.proc.handleBatch(L.wid, L.root, t + 10, [L.mod('calm.ts')]);
    L.write('calm.ts', '2');
    const late = await L.proc.handleBatch(L.wid, L.root, t + 120_000, [L.mod('calm.ts')]);
    assert.equal(late.attributions[0].conflict, null);
    assert.equal(L.store.alerts(0).length, 20);
  } finally { L.cleanup(); }
});

test('daemon side of a burst: 10 batches × 1 000 changes are stored in ≤ 60 s, one row each, all validated', async () => {
  const L = lab();
  try {
    mkdirSync(join(L.root, 'b'));
    for (let i = 0; i < 10_000; i++) writeFileSync(join(L.root, 'b', `f${i}`), `c${i}`);
    const t0 = Date.now();
    let stored = 0;
    for (let k = 0; k < 10; k++) {
      const r = await L.proc.handleBatch(L.wid, L.root, 1_000 + k, Array.from({ length: 1_000 }, (_, i) => ({ path: `b/f${k * 1_000 + i}`, flags: ['created', 'is-file'] as const }) as FsChange));
      stored += r.attributions.length;
    }
    const ms = Date.now() - t0;
    assert.equal(stored, 10_000);
    assert.equal((L.db.prepare('SELECT count(*) AS n FROM attributions').get() as { n: number }).n, 10_000);
    assert.ok(ms < 60_000, `took ${ms} ms`);
  } finally { L.cleanup(); }
});

test('fswatch resume state round-trips and patches', () => {
  const L = lab();
  try {
    assert.equal(L.store.getState(L.wid), null);
    const s = { worktree: L.wid, root: L.root, lastEventId: '18446744073709551615', lastSeq: 7, rescanNeeded: true, deviceUuid: null, cleanStop: false, updatedAt: 5 };
    L.store.putState(s);
    assert.deepEqual(L.store.patchState(L.wid, L.root, { lastSeq: 8, cleanStop: true }, 6), { ...s, lastSeq: 8, cleanStop: true, updatedAt: 6 });
    assert.deepEqual(L.store.getState(L.wid), { ...s, lastSeq: 8, cleanStop: true, updatedAt: 6 });
  } finally { L.cleanup(); }
});

test('gitIgnored: tracked files that match an ignore pattern are not ignored; no paths → no git call', async () => {
  const L = lab();
  try {
    L.write('keep.log', 'tracked');
    execFileSync('git', ['-C', L.root, 'add', '-f', 'keep.log']);
    assert.deepEqual([...(await gitIgnored(L.root, ['keep.log', 'other.log', 'src/a.ts']))], ['other.log']);
    assert.deepEqual([...(await gitIgnored('/nonexistent', []))], []);
    await assert.rejects(gitIgnored('/nonexistent-aihub-root', ['x']));      // a git failure is an error, never "nothing ignored"
  } finally { L.cleanup(); }
});
