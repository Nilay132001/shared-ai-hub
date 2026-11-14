import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { assertStoreRootAllowed, isLabCwd, overlapsRealStore, StoreRootRefusedError, StubAdapter } from '../src/adapter.ts';
import { openDb } from '../src/db.ts';
import { nullLogger } from '../src/log.ts';
import { adapterSource, createReconciler } from '../src/reconciler.ts';
import { tempHome } from './helpers.ts';

const MIN = 60_000;
function setup(now: { t: number }, opts: { batchLimit?: number } = {}) {
  const home = tempHome();
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const stub = new StubAdapter('claude', join(home, 'fake-store'));
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, now: () => now.t, ...opts });
  return { db, stub, rec };
}
const session = (db: DatabaseSync, id: string) => db.prepare('SELECT state, cwd, last_activity_at, ended_at FROM sessions WHERE session_id = ?').get(id) as Record<string, unknown> | undefined;
const offset = (db: DatabaseSync, id: string) => (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(adapterSource('claude', id)) as { offset: number } | undefined)?.offset;

test('new stub records are ingested on the next tick and the offset advances; nothing is re-read', async () => {
  const now = { t: 10 * MIN };
  const { db, stub, rec } = setup(now);
  stub.addSession('fake-a', { cwd: '/Users/fake/dev/lab-repo' });
  stub.addRecord('fake-a', { recordId: 'r1', at: 10 * MIN, kind: 'user', text: 'synthetic prompt' });
  assert.deepEqual(await rec.tick(), { sessions: 1, records: 1, idled: 0, interrupted: 0, skipped: false, notLab: 0 });
  assert.equal(offset(db, 'fake-a'), 1);
  stub.addRecord('fake-a', { recordId: 'r2', at: 10 * MIN + 1, kind: 'assistant', text: 'synthetic reply' });
  stub.addRecord('fake-a', { recordId: 'r3', at: 10 * MIN + 2, kind: 'tool_use', text: null });
  now.t += 30_000;
  assert.equal((await rec.tick()).records, 2);
  assert.equal(offset(db, 'fake-a'), 3);
  assert.ok(stub.calls.includes('read:fake-a:1'), 'second tick read from the stored offset');
  assert.equal((await rec.tick()).records, 0);
  assert.equal((db.prepare('SELECT count(*) AS n FROM records').get() as { n: number }).n, 3);
  assert.deepEqual({ ...session(db, 'fake-a') }, { state: 'active', cwd: '/Users/fake/dev/lab-repo', last_activity_at: 10 * MIN + 2, ended_at: null });
});

test('records are stored metadata-only: text is NULL and nothing reaches records_fts', async () => {
  const now = { t: MIN };
  const { db, stub, rec } = setup(now);
  stub.addSession('fake-b');
  stub.addRecord('fake-b', { recordId: 'r1', at: MIN, kind: 'user', text: 'LAB_CANARY_RECONCILER' });
  await rec.tick();
  assert.equal((db.prepare('SELECT text FROM records').get() as { text: string | null }).text, null);
  assert.equal((db.prepare("SELECT count(*) AS n FROM records_fts WHERE records_fts MATCH 'LAB_CANARY_RECONCILER'").get() as { n: number }).n, 0);
});

test('a backlog larger than one batch is read in several transactions in one tick', async () => {
  const now = { t: MIN };
  const { db, stub, rec } = setup(now, { batchLimit: 10 });
  stub.addSession('fake-c');
  for (let i = 0; i < 35; i++) stub.addRecord('fake-c', { recordId: `r${i}`, at: MIN, kind: 'user', text: null });
  assert.equal((await rec.tick()).records, 35);
  assert.equal(offset(db, 'fake-c'), 35);
});

test('idle after 5 min, interrupted after 30 min without activity; ended sessions are left alone; activity revives', async () => {
  const now = { t: 0 };
  const { db, stub, rec } = setup(now);
  stub.addSession('fake-quiet');
  stub.addRecord('fake-quiet', { recordId: 'r1', at: 0, kind: 'user', text: null });
  stub.addSession('fake-done');
  stub.addRecord('fake-done', { recordId: 'r1', at: 0, kind: 'user', text: null });
  stub.endSession('fake-done', 1000);
  await rec.tick();
  assert.equal(session(db, 'fake-done')!.state, 'ended');
  now.t = 6 * MIN;
  assert.equal((await rec.tick()).idled, 1);
  assert.equal(session(db, 'fake-quiet')!.state, 'idle');
  now.t = 31 * MIN;
  assert.equal((await rec.tick()).interrupted, 1);
  assert.equal(session(db, 'fake-quiet')!.state, 'interrupted');
  assert.equal(session(db, 'fake-done')!.state, 'ended');
  stub.addRecord('fake-quiet', { recordId: 'r2', at: 31 * MIN, kind: 'user', text: null });
  await rec.tick();
  assert.equal(session(db, 'fake-quiet')!.state, 'active');
});

test('concurrent tick calls do not overlap', async () => {
  const now = { t: MIN };
  const { stub, rec } = setup(now);
  stub.addSession('fake-d');
  stub.addRecord('fake-d', { recordId: 'r1', at: MIN, kind: 'user', text: null });
  const [a, b] = await Promise.all([rec.tick(), rec.tick()]);
  assert.equal(a.records, 1);
  assert.equal(b.skipped, true);
});

test('canWrite false: tick is skipped and writes nothing', async () => {
  const home = tempHome();
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const stub = new StubAdapter('codex', join(home, 'fake-store'));
  stub.addSession('fake-e');
  stub.addRecord('fake-e', { recordId: 'r1', at: 1, kind: 'user', text: null });
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, canWrite: () => false });
  assert.equal((await rec.tick()).skipped, true);
  assert.equal(stub.calls.length, 0);
});

test('store-root guard: real app store roots (and parents, and symlinks into them) are refused while the gate is closed', () => {
  const h = homedir();
  for (const root of [join(h, '.claude', 'projects'), join(h, '.codex', 'sessions'), join(h, '.cursor', 'projects'), h, join(h, '.codex')]) {
    assert.throws(() => assertStoreRootAllowed(root), StoreRootRefusedError, root);
  }
  const fakeHome = tempHome();
  mkdirSync(join(fakeHome, '.claude'));
  const link = join(tempHome(), 'innocent');
  symlinkSync(join(fakeHome, '.claude'), link);
  assert.throws(() => assertStoreRootAllowed(link, { home: fakeHome }), StoreRootRefusedError);
  assert.doesNotThrow(() => assertStoreRootAllowed(join(tempHome(), 'fixtures'), { home: fakeHome }));
  assert.doesNotThrow(() => assertStoreRootAllowed(join(fakeHome, '.claude'), { home: fakeHome, gateOpen: () => true }));
  assert.throws(() => createReconciler({ db: openDb(join(tempHome(), 'a.sqlite')), adapters: [new StubAdapter('claude', join(h, '.claude', 'projects'))], log: nullLogger }),
    StoreRootRefusedError, 'the reconciler refuses such an adapter at construction');
});

test('store-root guard fails closed: a not-yet-existing path under a symlink into a real store, and an unresolvable (ELOOP) path', () => {
  const fakeHome = tempHome();
  mkdirSync(join(fakeHome, '.claude'));
  const other = tempHome();
  symlinkSync(join(fakeHome, '.claude'), join(other, 'link'));
  assert.throws(() => assertStoreRootAllowed(join(other, 'link', 'projects', 'not-yet'), { home: fakeHome }), StoreRootRefusedError);
  const loopDir = tempHome();
  symlinkSync(join(loopDir, 'loop'), join(loopDir, 'loop'));    // ELOOP: realpath fails with something other than ENOENT
  assert.match(overlapsRealStore(join(loopDir, 'loop', 'x'), fakeHome) ?? '', /unresolvable/);
});

test('store-root guard: the lexical check is case-folded (catches ~/.CLAUDE before any file-system call)', () => {
  const fakeHome = join(tempHome(), 'never-created-home');      // does not exist: only the lexical check can refuse it
  assert.throws(() => assertStoreRootAllowed(join(fakeHome, '.CLAUDE', 'projects'), { home: fakeHome }), StoreRootRefusedError);
  assert.throws(() => assertStoreRootAllowed(join(fakeHome, 'Library', 'application support', 'cursor'), { home: fakeHome }), StoreRootRefusedError);
});

test('isLabCwd: inside the lab (also not yet existing), not outside, not via a symlink from outside, not missing', () => {
  const lab = tempHome();
  mkdirSync(join(lab, 'run-1', 'repo'), { recursive: true });
  const outside = tempHome();
  symlinkSync(join(lab, 'run-1'), join(outside, 'into-lab'));
  assert.equal(isLabCwd(join(lab, 'run-1', 'repo'), lab), true);
  assert.equal(isLabCwd(join(lab, 'run-2', 'not-yet'), lab), true);
  assert.equal(isLabCwd(outside, lab), false);
  assert.equal(isLabCwd(join(outside, 'into-lab', 'repo'), lab), false, 'symlink from outside into the lab');
  assert.equal(isLabCwd(null, lab), false);
  assert.equal(isLabCwd('relative/path', lab), false);
});

test('lab-only adapter on a (fake) real store root: constructed; only lab-cwd sessions are opened, others never read', async () => {
  const fakeHome = tempHome();
  const lab = tempHome();
  mkdirSync(join(lab, 'repo'));
  const outside = tempHome();
  symlinkSync(lab, join(outside, 'lab-link'));
  const root = join(fakeHome, '.claude', 'projects');
  const db = openDb(join(tempHome(), 'db.sqlite'));
  const normal = new StubAdapter('claude', root);
  assert.throws(() => createReconciler({ db, adapters: [normal], log: nullLogger, storeRootOpts: { home: fakeHome } }), StoreRootRefusedError);
  const stub = new StubAdapter('claude', root, 'lab-only');
  for (const [id, cwd] of [['lab', join(lab, 'repo')], ['outside', outside], ['via-link', join(outside, 'lab-link', 'repo')], ['no-cwd', null]] as const) {
    stub.addSession(id, { cwd });
    stub.addRecord(id, { recordId: 'r1', at: 1, kind: 'user', text: null });
  }
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, storeRootOpts: { home: fakeHome }, labRoot: lab });
  const r = await rec.tick();
  assert.equal(r.records, 1);
  assert.equal(r.notLab, 3);
  assert.deepEqual(stub.calls.filter((c) => c.startsWith('read:')), ['read:lab:0'], 'non-lab sessions are never read');
  assert.deepEqual((db.prepare('SELECT session_id FROM sessions').all() as { session_id: string }[]).map((x) => x.session_id), ['lab']);
});

test('a session ended via the spool and revived by newer adapter activity is active with ended_at cleared', async () => {
  const now = { t: MIN };
  const { db, stub, rec } = setup(now);
  db.prepare("INSERT INTO sessions (app, session_id, state, first_seen_at, last_activity_at, ended_at, updated_at) VALUES ('claude', 'fake-r', 'ended', 0, 100, 100, 0)").run();
  stub.addSession('fake-r');
  stub.addRecord('fake-r', { recordId: 'r1', at: 200, kind: 'user', text: null });
  await rec.tick();
  assert.deepEqual({ ...session(db, 'fake-r') }, { state: 'active', cwd: null, last_activity_at: 200, ended_at: null });
});

// ---- fix round 1: guard hardening and backlog drain -------------------------------------------------------------
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

test('guard: a ".." segment after a symlink is refused (lexical and kernel resolution differ); isLabCwd refuses it too', () => {
  const fakeHome = tempHome();
  mkdirSync(join(fakeHome, '.claude', 'projects'), { recursive: true });
  const other = tempHome();
  symlinkSync(join(fakeHome, '.claude', 'projects'), join(other, 'link'));
  assert.throws(() => assertStoreRootAllowed(join(other, 'link') + '/..', { home: fakeHome }), StoreRootRefusedError);
  assert.throws(() => assertStoreRootAllowed(join(other, 'link') + '/../x', { home: fakeHome }), StoreRootRefusedError);
  const lab = tempHome();
  mkdirSync(join(lab, 'repo'));
  assert.equal(isLabCwd(join(lab, 'repo') + '/../repo', lab), false);
});

test('guard: a dangling symlink into a (possibly missing) real store is refused', () => {
  const fakeHome = tempHome();
  mkdirSync(join(fakeHome, '.claude'));
  const other = tempHome();
  symlinkSync(join(fakeHome, '.claude', 'not-yet'), join(other, 'dangling'));
  assert.throws(() => assertStoreRootAllowed(join(other, 'dangling'), { home: fakeHome }), StoreRootRefusedError);
  assert.throws(() => assertStoreRootAllowed(join(other, 'dangling', 'sub'), { home: fakeHome }), StoreRootRefusedError);
  const home2 = tempHome();                                   // .cursor does not exist at all
  const other2 = tempHome();
  symlinkSync(join(home2, '.cursor'), join(other2, 'dangling2'));
  assert.throws(() => assertStoreRootAllowed(join(other2, 'dangling2'), { home: home2 }), StoreRootRefusedError);
  const lab = tempHome();
  symlinkSync(join(lab, 'nowhere'), join(lab, 'dangling'));
  assert.equal(isLabCwd(join(lab, 'dangling'), lab), false, 'a dangling link is not a lab cwd');
});

test('guard: store roots are canonicalized too (home path that is not a realpath)', () => {
  const rawHome = mkdtempSync(join(tmpdir(), 'aihp-'));        // deliberately NOT realpathed (/var -> /private/var on macOS)
  mkdirSync(join(rawHome, '.claude'));
  const other = tempHome();
  symlinkSync(join(rawHome, '.claude'), join(other, 'l'));
  assert.throws(() => assertStoreRootAllowed(join(other, 'l'), { home: rawHome }), StoreRootRefusedError);
  assert.throws(() => assertStoreRootAllowed(join(other, 'l', 'projects'), { home: rawHome }), StoreRootRefusedError);
});

test('a session deferred by maxBatchesPerSession is drained on later ticks even with no new activity', async () => {
  const now = { t: 100 * MIN };
  const home = tempHome();
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const stub = new StubAdapter('claude', join(home, 'fake-store'));
  stub.addSession('fake-big');
  for (let i = 0; i < 35; i++) stub.addRecord('fake-big', { recordId: `r${i}`, at: MIN, kind: 'user', text: null });
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, now: () => now.t, batchLimit: 10, maxBatchesPerSession: 2 });
  assert.equal((await rec.tick()).records, 20);
  now.t += 10 * MIN;
  assert.equal((await rec.tick()).records, 15);
  assert.equal(offset(db, 'fake-big'), 35);
  now.t += 30_000;
  assert.equal((await rec.tick()).records, 0);
});

// ---- fix round 2 ------------------------------------------------------------------------------------------------
test('carry-over: a deferred session whose last batch drained exactly keeps first_seen_at (no placeholder time reaches the upsert)', async () => {
  const now = { t: 100 * MIN };
  const { db, stub, rec } = setup(now, { batchLimit: 10 });
  const rec2 = createReconciler({ db, adapters: [stub], log: nullLogger, now: () => now.t, batchLimit: 10, maxBatchesPerSession: 2 });
  void rec;
  stub.addSession('fake-exact');
  for (let i = 0; i < 40; i++) stub.addRecord('fake-exact', { recordId: `r${i}`, at: 5 * MIN, kind: 'user', text: null });
  assert.equal((await rec2.tick()).records, 20);
  now.t += 10 * MIN;
  assert.equal((await rec2.tick()).records, 20);
  now.t += 30_000;
  assert.equal((await rec2.tick()).records, 0);
  const row = db.prepare('SELECT first_seen_at, last_activity_at FROM sessions WHERE session_id = ?').get('fake-exact') as { first_seen_at: number; last_activity_at: number };
  assert.equal(row.first_seen_at, 5 * MIN);
  assert.equal(row.last_activity_at, 5 * MIN);
});

test('carry-over: a pending session that vanishes causes at most five errors (F2: no meta-stage special case); later ticks are clean and still ingest others', async () => {
  const now = { t: 100 * MIN };
  const home = tempHome();
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const stub = new StubAdapter('claude', join(home, 'fake-store'));
  let errors = 0;
  stub.addSession('fake-gone');
  for (let i = 0; i < 35; i++) stub.addRecord('fake-gone', { recordId: `r${i}`, at: MIN, kind: 'user', text: null });
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, now: () => now.t, batchLimit: 10, maxBatchesPerSession: 2, onWriteError: () => { errors++; } });
  assert.equal((await rec.tick()).records, 20);
  stub.sessions.delete('fake-gone');
  stub.addSession('fake-new');
  stub.addRecord('fake-new', { recordId: 'r1', at: 100 * MIN, kind: 'user', text: null });
  now.t += 30_000;
  assert.equal((await rec.tick()).records, 1, 'the vanished session does not block the new one');
  for (let i = 0; i < 6; i++) { now.t += 30_000; await rec.tick(); }
  const afterDrop = errors;
  assert.ok(afterDrop >= 1 && afterDrop <= 5, `errors ${afterDrop}`);
  now.t += 30_000;
  assert.equal((await rec.tick()).records, 0);
  assert.equal(errors, afterDrop, 'later ticks are clean');
  assert.equal((db.prepare("SELECT count(*) AS n FROM records WHERE session_id = 'fake-new'").get() as { n: number }).n, 1);
});

test('guard: a real store root that cannot be canonicalized is named in the refusal (not the candidate)', () => {
  const fakeHome = tempHome();
  symlinkSync(join(fakeHome, '.claude'), join(fakeHome, '.claude'));   // ELOOP on the store root itself
  const candidate = join(tempHome(), 'fine');
  assert.throws(() => assertStoreRootAllowed(candidate, { home: fakeHome }), (e: Error) =>
    e instanceof StoreRootRefusedError && e.message.includes(join(fakeHome, '.claude')) && /unresolvable/.test(e.message));
});

// ---- fix round 3 ------------------------------------------------------------------------------------------------
function flaky(failuresLeft: { n: number }, id: string) {
  const home = tempHome();
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const stub = new StubAdapter('claude', join(home, 'fake-store'));
  stub.addSession(id);
  for (let i = 0; i < 35; i++) stub.addRecord(id, { recordId: `r${i}`, at: MIN, kind: 'user', text: null });
  const orig = stub.readRecords.bind(stub);
  let carriedPhase = false;
  stub.readRecords = async (sid, from, limit) => {
    if (carriedPhase && failuresLeft.n > 0) { failuresLeft.n--; throw new Error('injected transient failure'); }
    return orig(sid, from, limit);
  };
  return { db, stub, enable: () => { carriedPhase = true; } };
}

test('carry-over: a one-off error on a carried session keeps it; the backlog drains on later ticks', async () => {
  const now = { t: 100 * MIN };
  const left = { n: 1 };
  const { db, stub, enable } = flaky(left, 'fake-j');
  let errors = 0;
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, now: () => now.t, batchLimit: 10, maxBatchesPerSession: 2, onWriteError: () => { errors++; } });
  assert.equal((await rec.tick()).records, 20);
  enable();
  const got: number[] = [];
  for (let i = 0; i < 3; i++) { now.t += 10 * MIN; got.push((await rec.tick()).records); }
  assert.equal(offset(db, 'fake-j'), 35, `ticks ${got.join(',')}`);
  assert.equal(errors, 1);
});

test('carry-over: a carried session that fails 5 times in a row is dropped (errors stop)', async () => {
  const now = { t: 100 * MIN };
  const left = { n: 1000 };
  const { db, stub, enable } = flaky(left, 'fake-perm');
  let errors = 0;
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, now: () => now.t, batchLimit: 10, maxBatchesPerSession: 2, onWriteError: () => { errors++; } });
  await rec.tick();
  enable();
  for (let i = 0; i < 10; i++) { now.t += 10 * MIN; await rec.tick(); }
  assert.equal(errors, 5);
});

// ---- final-review fixes (F2: per-session isolation) -------------------------------------------------------------
test('F2a: a listed session whose readRecords always fails does not block another session of the same adapter; it stops erroring after 5 ticks', async () => {
  const now = { t: 100 * MIN };
  const home = tempHome();
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const stub = new StubAdapter('claude', join(home, 'fake-store'));
  stub.addSession('fake-poison');                              // inserted first: swept before the healthy one
  stub.addRecord('fake-poison', { recordId: 'p1', at: 100 * MIN, kind: 'user', text: null });
  stub.addSession('fake-ok');
  const orig = stub.readRecords.bind(stub);
  stub.readRecords = async (sid, from, limit) => {
    if (sid === 'fake-poison') throw new Error('injected permanent failure');
    return orig(sid, from, limit);
  };
  let errors = 0;
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, now: () => now.t, onWriteError: () => { errors++; } });
  const perTick: number[] = [];
  for (let i = 0; i < 10; i++) {
    stub.addRecord('fake-ok', { recordId: `ok${i}`, at: now.t, kind: 'user', text: null });
    perTick.push((await rec.tick()).records);
    now.t += 30_000;
  }
  assert.deepEqual(perTick, Array(10).fill(1), 'the healthy session is ingested on every tick');
  assert.equal(offset(db, 'fake-ok'), 10);
  assert.equal(errors, 5, 'the poisoned session is dropped after 5 consecutive failures');
  assert.equal(rec.status().errors, 5);
  assert.equal(offset(db, 'fake-poison'), undefined);
});

test('F2b: a one-off sessionMeta error on a carried session still drains its full backlog', async () => {
  const now = { t: 100 * MIN };
  const home = tempHome();
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const stub = new StubAdapter('claude', join(home, 'fake-store'));
  stub.addSession('fake-m');
  for (let i = 0; i < 35; i++) stub.addRecord('fake-m', { recordId: `r${i}`, at: MIN, kind: 'user', text: null });
  let metaFailures = 0;
  const origMeta = stub.sessionMeta.bind(stub);
  stub.sessionMeta = async (sid) => {
    if (metaFailures > 0) { metaFailures--; throw new Error('injected one-off meta failure'); }
    return origMeta(sid);
  };
  let errors = 0;
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, now: () => now.t, batchLimit: 10, maxBatchesPerSession: 2, onWriteError: () => { errors++; } });
  assert.equal((await rec.tick()).records, 20);
  metaFailures = 1;
  const got: number[] = [];
  for (let i = 0; i < 3; i++) { now.t += 10 * MIN; got.push((await rec.tick()).records); }
  assert.equal(offset(db, 'fake-m'), 35, `ticks ${got.join(',')}`);
  assert.equal(errors, 1);
  const row = db.prepare('SELECT first_seen_at, last_activity_at FROM sessions WHERE session_id = ?').get('fake-m') as { first_seen_at: number; last_activity_at: number };
  assert.deepEqual({ ...row }, { first_seen_at: MIN, last_activity_at: MIN }, 'no placeholder time reached the upsert');
});
