// Task 4.1 — store kind and the lab-session exception (spec §7.5) against stand-in REAL stores: a temp dir plays the
// user's home (M3 realStoreRoots(home)), its .claude / .codex / .cursor hold synthetic data WITHOUT a usable marker,
// and a temp `Developer/aihub-lab` plays the lab. The real home is never touched. Transcripts that must stay unopened are
// chmod 000: an open would fail with EACCES (io-error 'permission'), so a test that expects `session-missing` /
// `access-denied` and never sees 'permission' shows the file was not opened. This covers the cases built here only
// (spec §11): it is not a proof for every possible directory layout (see the plan's risks R3/R7).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync as DatabaseSyncCtor } from 'node:sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { createPrng } from '../../../fixtures/src/prng.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { createHash } from 'node:crypto';
import { canary, findCanaries } from '../../../fixtures/src/secrets.ts';
import { assertStoreRootAllowed, StoreRootRefusedError } from '../../src/adapter.ts';
import { ClaudeAdapter } from '../../src/adapters/claude.ts';
import { CodexAdapter } from '../../src/adapters/codex.ts';
import { CursorAdapter } from '../../src/adapters/cursor.ts';
import { AdapterError } from '../../src/adapters/record.ts';
import type { RawMeta } from '../../src/adapters/base.ts';
import { openDb } from '../../src/db.ts';
import { nullLogger } from '../../src/log.ts';
import { createReconciler } from '../../src/reconciler.ts';
import { writeJsonl } from './gen/common.ts';
import { ClaudeSession, writeClaudeStore } from './gen/claude-gen.ts';
import { CodexSession, writeCodexStore } from './gen/codex-gen.ts';
import { CursorSession, writeCursorStore } from './gen/cursor-gen.ts';

const SEED = 4150;
function world() {
  const home = makeTempRoot('fakehome');
  const lab = join(home, 'Developer', 'aihub-lab');
  const labRepo = join(lab, 'lab-repo');
  const outside = join(home, 'Developer', 'other-repo');
  mkdirSync(labRepo, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(home, 'Developer', 'aihub-lab-sibling'), { recursive: true });
  // The review's collision: a sibling dir outside the lab whose encoded name equals the lab subdir `foo`'s.
  mkdirSync(join(lab, 'foo'), { recursive: true });
  mkdirSync(join(home, 'Developer', 'aihub-lab-foo'), { recursive: true });
  symlinkSync(labRepo, join(home, 'Developer', 'link-into-lab'));
  return { home, lab, labRepo, outside, labFoo: join(lab, 'foo'), siblingFoo: join(home, 'Developer', 'aihub-lab-foo'),
    link: join(home, 'Developer', 'link-into-lab'), p: createPrng(SEED) };
}
const denied = (reason: string) => (e: unknown) => e instanceof AdapterError && e.code === 'access-denied' && e.reason === reason;
const missing = (e: unknown) => e instanceof AdapterError && e.code === 'session-missing';
const lock = (path: string) => chmodSync(path, 0o000);
const scenario = <T>(session: T) => ({ name: 'x', session, expect: { kinds: [] } });

test('claude, real store, gate closed: only lab-cwd sessions are listed and read; others never opened', async () => {
  const w = world();
  const root = join(w.home, '.claude');
  const lab = new ClaudeSession(w.p.fork('lab'), w.p.fork('lab-id').uuid(), w.labRepo).user('lab prompt').say('lab reply');
  const other = new ClaudeSession(w.p.fork('other'), w.p.fork('other-id').uuid(), w.outside).user('NOT A LAB SESSION');
  const viaLink = new ClaudeSession(w.p.fork('link'), w.p.fork('link-id').uuid(), w.link).user('symlinked cwd');
  const sibling = new ClaudeSession(w.p.fork('sib'), w.p.fork('sib-id').uuid(), join(w.home, 'Developer', 'aihub-lab-sibling')).user('sibling dir');
  const liar = new ClaudeSession(w.p.fork('liar'), w.p.fork('liar-id').uuid(), w.outside).user('dir name says lab, cwd says no');
  const noCwd = new ClaudeSession(w.p.fork('nocwd'), w.p.fork('nocwd-id').uuid(), w.labRepo);
  noCwd.raw({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'no cwd field' } });
  const late = new ClaudeSession(w.p.fork('late'), w.p.fork('late-id').uuid(), w.labRepo);
  late.raw({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'record before any cwd' } }).user('then a lab cwd');
  const leaves = new ClaudeSession(w.p.fork('leaves'), w.p.fork('leaves-id').uuid(), w.labRepo).user('in the lab');
  leaves.setCwd(w.outside).user('left the lab');
  writeClaudeStore(root, [lab, other, viaLink, sibling, noCwd, late, leaves].map(scenario), SEED, { marker: false });
  writeJsonl(root, `projects/${lab.rel().split('/')[1]}/${liar.sessionId}.jsonl`, liar.lines, SEED);   // lab-named dir, outside cwd
  for (const s of [other, viaLink, sibling]) lock(join(root, s.rel()));

  const a = new ClaudeAdapter({ storeRoot: root, home: w.home, labRoot: w.lab });
  assert.equal(a.storeKind, 'real');
  assert.equal(a.mode, 'lab-only');
  assert.throws(() => assertStoreRootAllowed(root, { home: w.home }), StoreRootRefusedError, 'M3 root layer would refuse a normal adapter here');
  const listed = (await a.listSessions(0)).map((s) => s.sessionId).sort();
  assert.deepEqual(listed, [lab.sessionId, liar.sessionId, noCwd.sessionId, late.sessionId, leaves.sessionId].sort(), 'only lab project dirs are listed');
  assert.deepEqual((await a.readRecords(lab.sessionId, 0, 10)).records.map((r) => r.text), ['lab prompt', 'lab reply']);
  for (const s of [other, viaLink, sibling]) await assert.rejects(a.readRecords(s.sessionId, 0, 10), missing, 'non-lab dirs are never looked into');
  await assert.rejects(a.readRecords(liar.sessionId, 0, 10), denied('cwd-outside-lab'));
  await assert.rejects(a.readRecords(noCwd.sessionId, 0, 10), denied('cwd-missing'));
  await assert.rejects(a.readRecords(late.sessionId, 0, 10), denied('cwd-missing'), 'a record before the first cwd line is never returned');
  const first = await a.readRecords(leaves.sessionId, 0, 10);
  assert.deepEqual(first.records.map((r) => r.text), ['in the lab'], 'records before the cwd left the lab only');
  await assert.rejects(a.readRecords(leaves.sessionId, first.nextOffset, 10), denied('cwd-mismatch-on-reread'));
  const fresh = new ClaudeAdapter({ storeRoot: root, home: w.home, labRoot: w.lab });
  await assert.rejects(fresh.readRecords(leaves.sessionId, first.nextOffset, 10), denied('cwd-mismatch-on-reread'), 'also after a restart (replayed prefix)');
  const open = new ClaudeAdapter({ storeRoot: root, home: w.home, labRoot: w.lab, gateOpen: () => true });
  assert.equal((await open.sessionMeta(liar.sessionId)).access.reason, 'gate-open');
});

test('claude, real store: a lab-shaped dir name that also encodes a directory OUTSIDE the lab is never looked into (review P2)', async () => {
  const w = world();
  const root = join(w.home, '.claude');
  const sibling = new ClaudeSession(w.p.fork('sf'), w.p.fork('sf-id').uuid(), w.siblingFoo).user('NOT A LAB SESSION');
  const labFoo = new ClaudeSession(w.p.fork('lf'), w.p.fork('lf-id').uuid(), w.labFoo).user('lab foo');
  assert.equal(sibling.rel().split('/')[1], labFoo.rel().split('/')[1], 'both encode to the same project dir');
  writeClaudeStore(root, [sibling, labFoo].map(scenario), SEED, { marker: false });
  lock(join(root, sibling.rel()));
  const a = new ClaudeAdapter({ storeRoot: root, home: w.home, labRoot: w.lab });
  assert.deepEqual(await a.listSessions(0), [], 'ambiguous dir: nothing listed (fail closed, even the genuine lab session)');
  await assert.rejects(a.readRecords(sibling.sessionId, 0, 10), missing);
  await assert.rejects(a.readRecords(labFoo.sessionId, 0, 10), missing);
});

test('claude: a transcript replaced after its metadata was read is refused (dev/ino check, review Minor 1)', async () => {
  const w = world();
  const root = join(w.home, '.claude');
  const lab = new ClaudeSession(w.p.fork('swap'), w.p.fork('swap-id').uuid(), w.labRepo).user('original lab file');
  writeClaudeStore(root, [scenario(lab)], SEED, { marker: false });
  const other = new ClaudeSession(w.p.fork('swap2'), lab.sessionId, w.outside).user('swapped-in content');
  writeJsonl(root, 'replacement.jsonl', other.lines, SEED);
  class Swapping extends ClaudeAdapter {
    protected override async enrichMeta(id: string, raw: RawMeta): Promise<RawMeta> {
      const out = await super.enrichMeta(id, raw);
      renameSync(join(root, 'replacement.jsonl'), join(root, lab.rel()));   // swap after access was decided
      return out;
    }
  }
  const a = new Swapping({ storeRoot: root, home: w.home, labRoot: w.lab });
  await assert.rejects(a.readRecords(lab.sessionId, 0, 10), denied('cwd-mismatch-on-reread'));
});

test('claude, real store: the M3 reconciler (lab-only adapter) stores only lab sessions', async () => {
  const w = world();
  const root = join(w.home, '.claude');
  const lab = new ClaudeSession(w.p.fork('lab'), w.p.fork('lab-id').uuid(), w.labRepo).user('lab prompt');
  const other = new ClaudeSession(w.p.fork('other'), w.p.fork('other-id').uuid(), w.outside).user('NOT A LAB SESSION');
  writeClaudeStore(root, [lab, other].map(scenario), SEED, { marker: false });
  lock(join(root, other.rel()));
  const db = openDb(join(makeTempRoot('rec-db'), 'aihub.sqlite')) as DatabaseSync;
  const rec = createReconciler({ db, adapters: [new ClaudeAdapter({ storeRoot: root, home: w.home, labRoot: w.lab })], log: nullLogger,
    labRoot: w.lab, storeRootOpts: { home: w.home } });
  const r = await rec.tick();
  assert.equal(r.records, 1);
  assert.deepEqual((db.prepare('SELECT session_id FROM sessions').all() as { session_id: string }[]).map((x) => x.session_id), [lab.sessionId]);
  assert.equal(rec.status().errors, 0);
});

test('codex, real store, gate closed: immutable read of lab rows only; non-lab rows never selected, copied or written (ruling on N-I1)', async () => {
  const w = world();
  const root = join(w.home, '.codex');
  const lab = new CodexSession(w.p.fork('clab'), w.p.fork('clab-id').uuid(), w.labRepo).message('user', 'lab prompt');
  const other = new CodexSession(w.p.fork('cother'), w.p.fork('cother-id').uuid(), w.outside).message('user', 'NOT A LAB SESSION');
  const rowless = new CodexSession(w.p.fork('crowless'), w.p.fork('crowless-id').uuid(), w.labRepo).message('user', 'no thread row');
  writeCodexStore(root, [
    { name: 'lab', session: lab, row: 'yes', rollout: 'yes', expect: { kinds: [] } },
    { name: 'other', session: other, row: 'yes', rollout: 'yes', expect: { kinds: [] } },
    { name: 'rowless', session: rowless, row: 'no', rollout: 'yes', expect: { kinds: [] } },
  ], SEED, { marker: false });
  // Live WAL database: writer held open, no auto-checkpoint; a non-lab title and a lab thread exist ONLY in the -wal.
  const writer = new DatabaseSyncCtor(join(root, 'state_5.sqlite'));
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  const secretTitle = canary(SEED, 77);
  const walLab = w.p.fork('wal-lab').uuid();
  writer.prepare('UPDATE threads SET title = ? WHERE id = ?').run(secretTitle, other.id);
  writer.prepare('INSERT INTO threads (id, cwd, rollout_path, updated_at, title) VALUES (?, ?, NULL, 1, ?)').run(walLab, w.labRepo, 'wal-only lab');
  lock(join(root, other.rel()));
  lock(join(root, rowless.rel()));
  // Content hash of the DB files + every entry name of the store (the locked rollouts cannot be read by the test either).
  const snap = () => ({ db: ['state_5.sqlite', 'state_5.sqlite-wal', 'state_5.sqlite-shm'].map((f) =>
    (existsSync(join(root, f)) ? createHash('sha256').update(readFileSync(join(root, f))).digest('hex') : 'absent')),
    names: readdirSync(root, { recursive: true }).map(String).sort() });
  const before = snap();
  const tmpBefore = new Set(readdirSync(tmpdir()));
  const cache = join(makeTempRoot('codex-cache-unused'), 'never');
  const seen: { sql: string; params: (string | number)[]; rows: string }[] = [];
  class Spy extends CodexAdapter {
    protected override query(db: DatabaseSync, s: string, params: (string | number)[]) {
      const rows = super.query(db, s, params);
      seen.push({ sql: s, params, rows: JSON.stringify(rows) });
      return rows;
    }
  }
  try {
    const a = new Spy({ storeRoot: root, home: w.home, labRoot: w.lab, cacheDir: cache });
    assert.equal(a.mode, 'lab-only');
    assert.deepEqual((await a.listSessions(0)).map((s) => s.sessionId), [lab.id], 'lab thread only; the WAL-only lab row is missed until Codex checkpoints (documented limit)');
    assert.deepEqual((await a.readRecords(lab.id, 0, 10)).records.map((r) => r.kind), ['meta', 'user']);
    assert.equal((await a.sessionMeta(lab.id)).title, 'fake lab', 'optional columns read for the allowed lab thread');
    await assert.rejects(a.readRecords(other.id, 0, 10), missing, 'a non-lab id is never selected');
    await assert.rejects(a.readRecords(rowless.id, 0, 10), missing);
    assert.equal(a.dbErrors, 0);
    const all = seen.map((q) => q.rows).join('\n');
    assert.ok(!all.includes(other.id) && findCanaries(all, SEED).length === 0, 'no non-lab row ever left SQLite');
    for (const q of seen) {
      if (/^PRAGMA table_info\(threads\)$/.test(q.sql)) continue;
      if (q.sql.startsWith('SELECT "id", "cwd", "rollout_path", "updated_at" FROM threads WHERE')) continue;
      assert.match(q.sql, /WHERE id = \?$/, q.sql);
      assert.deepEqual(q.params, [lab.id], 'title/model/branch are read only for the lab thread');
    }
    assert.ok(seen.some((q) => q.sql.includes('"title"')), 'the spy saw the phase-2 query');
    assert.deepEqual(snap(), before, 'DB, -wal and -shm byte-identical; no entry added to the store');
    assert.ok(!before.db.includes('absent'), 'the WAL sidecars existed during the read');
    assert.ok(!existsSync(cache), 'a real store is never copied, even with a cacheDir option');
    assert.deepEqual([...new Set(readdirSync(tmpdir()))].filter((n) => !tmpBefore.has(n) && n.startsWith('aihub-codex')), [], 'no temp copy');
  } finally { writer.close(); }
});

test('codex, real store: any DB read error fails closed (no rows, flagged)', async () => {
  const w = world();
  const root = join(w.home, '.codex');
  const lab = new CodexSession(w.p.fork('elab'), w.p.fork('elab-id').uuid(), w.labRepo).message('user', 'lab prompt');
  writeCodexStore(root, [{ name: 'lab', session: lab, row: 'yes', rollout: 'yes', expect: { kinds: [] } }], SEED, { marker: false });
  writeFileSync(join(root, 'state_5.sqlite'), 'not a database');
  const a = new CodexAdapter({ storeRoot: root, home: w.home, labRoot: w.lab });
  assert.deepEqual(await a.listSessions(0), []);
  assert.ok(a.dbErrors >= 1);
  assert.equal(typeof a.lastDbError, 'string');
});

test('codex: symlinked state DB, imports file or rollout are refused; the DB is read from a copy outside the store', async () => {
  const w = world();
  const root = makeTempRoot('codex-links');
  const lab = new CodexSession(w.p.fork('l1'), w.p.fork('l1-id').uuid(), w.labRepo).message('user', 'lab prompt');
  writeCodexStore(root, [{ name: 'lab', session: lab, row: 'yes', rollout: 'yes', expect: { kinds: [] } }], SEED);
  const cache = makeTempRoot('codex-cache');
  const a = new CodexAdapter({ storeRoot: root, cacheDir: cache });
  assert.equal((await a.threads()).length, 1);
  const bad = new CodexAdapter({ storeRoot: root, cacheDir: join(root, 'cache') });
  assert.deepEqual(await bad.threads(), [], 'a cache dir inside the store is refused');
  assert.equal(bad.dbErrors, 1);
  assert.ok(!existsSync(join(root, 'cache')), 'nothing created in the store');
  // Symlinked DB and imports: the outside files are never read.
  const outside = makeTempRoot('codex-outside');
  writeFileSync(join(outside, 'imports.json'), JSON.stringify({ imports: [{ codex_thread_id: lab.id, source: 'cursor' }] }));
  renameSync(join(root, 'external_agent_session_imports.json'), join(root, 'imports.moved'));
  symlinkSync(join(outside, 'imports.json'), join(root, 'external_agent_session_imports.json'));
  assert.equal((await a.sessionMeta(lab.id)).imported, null, 'symlinked imports file ignored (store drift raised)');
  renameSync(join(root, 'state_5.sqlite'), join(root, 'state.moved'));
  symlinkSync(join(root, 'state.moved'), join(root, 'state_5.sqlite'));
  const b = new CodexAdapter({ storeRoot: root, cacheDir: makeTempRoot('codex-cache2') });
  assert.deepEqual(await b.threads(), [], 'symlinked state DB is not read');
  const rollout = join(root, lab.rel());
  renameSync(rollout, `${rollout}.moved`);
  symlinkSync(`${rollout}.moved`, rollout);
  assert.deepEqual(await b.listSessions(0), [], 'symlinked rollout is not listed');
});

test('cursor, real store, gate closed: closed unless a recorded LAB cwd is supplied; never inferred from the dir name (review C1/P1)', async () => {
  const w = world();
  const root = join(w.home, '.cursor');
  const lab = new CursorSession(w.p.fork('ulab'), w.p.fork('ulab-id').uuid(), w.labRepo).user('lab prompt');
  const sibling = new CursorSession(w.p.fork('usib'), w.p.fork('usib-id').uuid(), w.siblingFoo).user('NOT A LAB SESSION');
  const labFoo = new CursorSession(w.p.fork('ufoo'), w.p.fork('ufoo-id').uuid(), w.labFoo).user('lab foo');
  const other = new CursorSession(w.p.fork('uother'), w.p.fork('uother-id').uuid(), w.outside).user('NOT A LAB SESSION');
  assert.equal(sibling.rel().split('/')[1], labFoo.rel().split('/')[1], 'the collision of the review');
  writeCursorStore(root, [lab, sibling, labFoo, other].map(scenario), SEED, { marker: false });
  for (const s of [sibling, other]) lock(join(root, s.rel()));
  const none = new CursorAdapter({ storeRoot: root, home: w.home, labRoot: w.lab });
  assert.equal(none.mode, 'lab-only');
  assert.deepEqual(await none.listSessions(0), [], 'no recorded cwd source → nothing is readable');
  await assert.rejects(none.readRecords(lab.id, 0, 10), denied('cwd-missing'));
  await assert.rejects(none.readRecords(sibling.id, 0, 10), denied('cwd-missing'));
  const recorded = new Map([[lab.id, w.labRepo], [labFoo.id, w.labFoo], [sibling.id, w.siblingFoo], [other.id, w.outside]]);
  const a = new CursorAdapter({ storeRoot: root, home: w.home, labRoot: w.lab, recordedCwd: (app, id) => (app === 'cursor' ? recorded.get(id) ?? null : null) });
  assert.deepEqual((await a.listSessions(0)).map((s) => s.sessionId).sort(), [lab.id, labFoo.id].sort());
  assert.equal((await a.sessionMeta(lab.id)).cwd, w.labRepo);
  assert.deepEqual((await a.readRecords(labFoo.id, 0, 10)).records.map((r) => r.text), ['lab foo']);
  await assert.rejects(a.readRecords(sibling.id, 0, 10), denied('cwd-outside-lab'), 'colliding sibling refused before its file is opened');
  await assert.rejects(a.readRecords(other.id, 0, 10), denied('cwd-outside-lab'));
  assert.deepEqual(await a.listPlans(), []);
  assert.deepEqual(await a.listTerminals(), [], 'terminals carry no session cwd: closed');
  await assert.rejects(a.readPlan('plans/fake-feature.plan.md'), (e: unknown) => e instanceof AdapterError && e.code === 'access-denied');
});
