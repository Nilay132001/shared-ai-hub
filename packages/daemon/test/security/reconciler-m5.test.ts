// packages/daemon/test/security/reconciler-m5.test.ts — Task 5.12: the M3 reconciler's content path through M5 (per-app gate
// from a TEST approvals store, enforceGate, never-ingest by id and by import source, taint, sinks). Adapters are in-memory
// stubs that speak M4's readItems/HubSessionMeta shape; synthetic data only, fresh mkdtemp dirs, nothing deleted.
// No M8/M9 code: a fake ContentSink stands in for both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseProjectsToml } from '../../../core/src/config.ts';
import { CHECKLIST_IDS } from '../../../core/src/security/gate-types.ts';
import { compilePolicy, DEFAULT_SETTINGS, writeCompiledPolicy } from '../../../core/src/security/policy.ts';
import type { App } from '../../../core/src/types.ts';
import { testStore } from '../../../core/test/security/helpers.ts';
import { fakeSudo } from '../../../core/test/security/sudo-helpers.ts';
import { canary } from '../../../fixtures/src/secrets.ts';
import { StubAdapter } from '../../src/adapter.ts';
import type { SessionMeta } from '../../src/adapter.ts';
import type { AdapterItem, HubRecordKind, HubSessionMeta, ImportInfo, ItemBatch, StoreKind, ToolCall } from '../../src/adapters/record.ts';
import { openDb } from '../../src/db.ts';
import { nullLogger } from '../../src/log.ts';
import { createReconciler } from '../../src/reconciler.ts';
import { createSecurityState, securityFromConfig } from '../../src/security/reconcile.ts';
import type { ContentSink } from '../../src/security/store.ts';
import { tempHome } from '../helpers.ts';
import { scanDbFiles } from './scan.ts';

const SEED = 512512;
const OPEN = '/Users/fake/dev/m5-open';
const RESTRICTED = '/Users/fake/dev/m5-restricted';
const PROJECTS = [`[projects."${OPEN}"]`, 'access = "open"', 'providers = ["claude", "codex", "cursor"]', '',
  `[projects."${RESTRICTED}"]`, 'access = "restricted"', 'providers = ["claude", "codex", "cursor"]', ''].join('\n');

interface Rec { kind: HubRecordKind; text: string | null; tool?: ToolCall | null }
/** A stub with M4's shape: HubSessionMeta (storeKind, access, imported) and readItems; access as M4 decides it. */
class ItemStub extends StubAdapter {
  items = new Map<string, Rec[]>();
  extra = new Map<string, { storeKind: StoreKind; imported: ImportInfo | null }>();
  readItemsCalls = 0;
  gateOpen: () => boolean = () => false;
  add(id: string, o: { cwd: string; storeKind: StoreKind; imported?: ImportInfo | null; recs: Rec[] }, at = 1000): void {
    this.addSession(id, { cwd: o.cwd } as Partial<SessionMeta>, at);
    this.extra.set(id, { storeKind: o.storeKind, imported: o.imported ?? null });
    this.items.set(id, o.recs);
  }
  override async sessionMeta(sessionId: string): Promise<HubSessionMeta> {
    const base = await super.sessionMeta(sessionId);
    const x = this.extra.get(sessionId)!;
    const access: HubSessionMeta['access'] = x.storeKind === 'synthetic' ? { allow: true, reason: 'synthetic-store' }
      : this.gateOpen() ? { allow: true, reason: 'gate-open' } : { allow: false, reason: 'cwd-outside-lab' };
    return { ...base, v: 1, storeRoot: this.storeRoot, storeKind: x.storeKind, files: [], access, branch: null, headSha: null,
      title: null, model: null, imported: x.imported };
  }
  async readItems(sessionId: string, fromOffset: number, limit: number): Promise<ItemBatch> {
    this.readItemsCalls++;
    const meta = await this.sessionMeta(sessionId);
    if (!meta.access.allow) throw new Error('access-denied');
    const all = (this.items.get(sessionId) ?? []).map((r, i): AdapterItem => ({
      record: { v: 1, id: `${sessionId}-${i}` as AdapterItem['record']['id'], app: this.app, sessionId, resumeOffset: (i + 1) * 10,
        at: 2000 + i, kind: r.kind, source: { file: 'x.jsonl', offset: i, line: i + 1, sourceKey: `${sessionId}#${i}` },
        isSidechain: false, cwd: meta.cwd, text: r.text, tool: r.tool ?? null, result: null, edit: null, plan: null, shape: [] },
      transient: { toolOutput: null, thinkingBlocks: 0 } }));
    const items = all.filter((it) => it.record.resumeOffset > fromOffset).slice(0, limit);
    return { items, nextOffset: items.length ? items[items.length - 1].record.resumeOffset : fromOffset, drift: [], thinkingDropped: 0 };
  }
}

const prodCall = (app: App): ToolCall => ({ toolUseId: null, name: app === 'claude' ? 'Bash' : 'shell', form: 'structured',
  command: 'psql -h db.fake.invalid -c "select 1"', paths: [], mcp: null, importedFrom: null });

function fixture(o: { sinks?: ContentSink[]; hookFlags?: boolean } = {}) {
  const home = tempHome();
  const configDir = join(home, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'projects.toml'), PROJECTS);
  assert.ok(writeCompiledPolicy(configDir, compilePolicy({ projects: parseProjectsToml(PROJECTS), settings: DEFAULT_SETTINGS })).ok);
  writeFileSync(join(configDir, 'never-ingest.json'), JSON.stringify({ v: 1, entries: [
    { app: 'claude', sessionId: 'c-never', reason: 'p1-imported-thread', neverImport: true, addedAt: 0 },
    { app: 'claude', sessionId: 'ext-src-1', reason: 'p1-imported-thread', neverImport: true, addedAt: 0 }] }));
  const store = testStore('recon-approvals');
  const dbFile = join(home, 'db', 'aihub.sqlite');
  const db = openDb(dbFile);
  const purges: string[] = [];
  const taints: string[] = [];
  const sink: ContentSink = { name: 'fake-derived',
    retroTaint: (_db, app, sid) => { taints.push(`${app}:${sid}`); return 1; },
    purge: (_db, scope) => { purges.push(scope === 'all' ? 'all' : `${scope.app}:${scope.sessionId}`); return 0; } };
  const base = securityFromConfig({ configDir, store, redactCtx: { homeDir: '/Users/fake', extraHosts: [] }, sinks: o.sinks ?? [sink] });
  // the hook-flag feeds (spool flags, M2 marker) are not wired in production yet (impl review I3); tests that exercise
  // real-store content wire empty test feeds explicitly
  const sec = createSecurityState(o.hookFlags === false ? base : { ...base, spool: () => [], marker: () => null });
  const mk = (app: App) => { const a = new ItemStub(app, join(home, `fake-store-${app}`)); a.gateOpen = () => sec.gateOpen(app); return a; };
  const claude = mk('claude'); const codex = mk('codex'); const cursor = mk('cursor');
  let t = 10_000;
  const rec = createReconciler({ db, adapters: [claude, codex, cursor], log: nullLogger, now: () => (t += 1000), security: sec });
  return { home, configDir, store, db, dbFile, claude, codex, cursor, rec, purges, taints, sec };
}
const texts = (db: DatabaseSync, sid: string) =>
  (db.prepare('SELECT text FROM records WHERE session_id = ? ORDER BY source_offset').all(sid) as { text: string | null }[]).map((r) => r.text);
const sessionRow = (db: DatabaseSync, sid: string) => db.prepare('SELECT store_kind FROM sessions WHERE session_id = ?').get(sid) as { store_kind: string } | undefined;

function openGateFor(f: ReturnType<typeof fixture>, apps: App[]): void {
  const checklist = CHECKLIST_IDS.map((id) => ({ id, ok: true, evidence: 'synthetic test' }));
  assert.equal(fakeSudo(f.store).elevate('open-gate', ['--home', f.home, '--apps', apps.join(','),
    '--checklist', Buffer.from(JSON.stringify(checklist)).toString('base64')]), 'ok');
}

test('(a) a tick stores redacted content for clean synthetic sessions and none for tainted or restricted ones', async () => {
  const f = fixture();
  for (const app of ['claude', 'codex', 'cursor'] as App[]) {
    const a = f[app];
    a.add(`${app}-clean`, { cwd: OPEN, storeKind: 'synthetic', recs: [{ kind: 'user_prompt', text: `clean ${app} LAB_SENTINEL_${app}` }] });
    a.add(`${app}-tainted`, { cwd: OPEN, storeKind: 'synthetic', recs: [{ kind: 'tool_call', text: null, tool: prodCall(app) },
      { kind: 'assistant_text', text: `after prod ${canary(SEED, 1)}` }] });
    a.add(`${app}-restricted`, { cwd: RESTRICTED, storeKind: 'synthetic', recs: [{ kind: 'user_prompt', text: `secret ${canary(SEED, 2)}` }] });
  }
  const r = await f.rec.tick();
  assert.equal(r.sessions, 9);
  for (const app of ['claude', 'codex', 'cursor']) {
    assert.deepEqual(texts(f.db, `${app}-clean`), [`clean ${app} LAB_SENTINEL_${app}`]);
    assert.deepEqual(texts(f.db, `${app}-tainted`), [null, null]);
    assert.deepEqual(texts(f.db, `${app}-restricted`), [null]);
    assert.equal(sessionRow(f.db, `${app}-clean`)?.store_kind, 'synthetic');
  }
  assert.deepEqual(scanDbFiles(f.dbFile, SEED), []);
  // (f) the registered fake sink saw the retroactive taint of every tainted session
  assert.deepEqual([...f.taints].sort(), ['claude:claude-tainted', 'codex:codex-tainted', 'cursor:cursor-tainted']);
  // a second tick reads nothing new
  const r2 = await f.rec.tick();
  assert.equal(r2.records, 0);
});

test('(b) a real-store session with the gate closed: 0 readItems calls, nothing stored', async () => {
  const f = fixture();
  f.claude.add('c-real', { cwd: OPEN, storeKind: 'real', recs: [{ kind: 'user_prompt', text: `real ${canary(SEED, 3)}` }] });
  await f.rec.tick();
  assert.equal(f.claude.readItemsCalls, 0);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n, 0);
  assert.deepEqual(scanDbFiles(f.dbFile, SEED), []);
});

test('(c) a never-ingest session, or one imported from a listed source, is not read or listed', async () => {
  const f = fixture();
  f.claude.add('c-never', { cwd: OPEN, storeKind: 'synthetic', recs: [{ kind: 'user_prompt', text: `never ${canary(SEED, 4)}` }] });
  f.codex.add('x-imported', { cwd: OPEN, storeKind: 'synthetic', imported: { from: 'claude', externalSessionId: 'ext-src-1', detectedBy: 'imports-json' },
    recs: [{ kind: 'user_prompt', text: `imported ${canary(SEED, 5)}` }] });
  f.codex.add('x-ok', { cwd: OPEN, storeKind: 'synthetic', recs: [{ kind: 'user_prompt', text: 'fine' }] });
  const r = await f.rec.tick();
  assert.equal(r.sessions, 1);
  assert.equal(f.claude.readItemsCalls, 0);
  assert.equal(f.codex.readItemsCalls, 1);
  assert.equal(sessionRow(f.db, 'c-never'), undefined);
  assert.equal(sessionRow(f.db, 'x-imported'), undefined);
  assert.deepEqual(texts(f.db, 'x-ok'), ['fine']);
  assert.deepEqual(scanDbFiles(f.dbFile, SEED), []);
});

test('(d)(e)(f) gate opened for claude only: claude real read (restricted metadata-only), cursor not; invalidated gate purges', async () => {
  const f = fixture();
  f.claude.add('c-real-open', { cwd: OPEN, storeKind: 'real', recs: [{ kind: 'user_prompt', text: `real open ${canary(SEED, 6)}` }] });
  f.claude.add('c-real-restricted', { cwd: RESTRICTED, storeKind: 'real', recs: [{ kind: 'user_prompt', text: `real restricted ${canary(SEED, 7)}` }] });
  f.cursor.add('u-real', { cwd: OPEN, storeKind: 'real', recs: [{ kind: 'user_prompt', text: `cursor real ${canary(SEED, 8)}` }] });
  await f.rec.tick();
  assert.equal(f.claude.readItemsCalls + f.cursor.readItemsCalls, 0, 'closed gate: nothing read');

  openGateFor(f, ['claude']);
  await f.rec.tick();
  assert.equal(f.cursor.readItemsCalls, 0, 'cursor is not in the gate');
  assert.ok(f.claude.readItemsCalls >= 2);
  assert.deepEqual(texts(f.db, 'c-real-restricted'), [null], 'restricted project: metadata only');
  assert.deepEqual(texts(f.db, 'c-real-open'), [`real open ${canary(SEED, 6)}`], 'open project: content after the gate opened');
  assert.equal(sessionRow(f.db, 'c-real-open')?.store_kind, 'real');
  assert.equal(sessionRow(f.db, 'u-real'), undefined);

  // (e) a policy rewrite invalidates the gate → the next tick's enforceGate purges real-store content (and fans out to sinks)
  writeFileSync(join(f.configDir, 'policy.compiled.json'), `${JSON.stringify(compilePolicy({ projects: parseProjectsToml(PROJECTS),
    settings: { ...DEFAULT_SETTINGS, staleCheck: false } }))}\n`);
  f.purges.length = 0;
  await f.rec.tick();
  assert.deepEqual(texts(f.db, 'c-real-open'), [null]);
  assert.ok(f.purges.includes('claude:c-real-open'), `sink purge calls: ${f.purges.join(',')}`);
  assert.deepEqual(scanDbFiles(f.dbFile, SEED), []);
  assert.equal((f.rec.status().security as { gate: string } | undefined)?.gate, 'invalid');
});

test('impl review I2: a busy gate purge stays pending (and is checkpointed) until the WAL is truncated, even with no sinks', async () => {
  const f = fixture({ sinks: [] });
  f.claude.add('c-busy', { cwd: OPEN, storeKind: 'real', recs: [{ kind: 'user_prompt', text: `busy ${canary(SEED, 9)}` }] });
  openGateFor(f, ['claude']);
  await f.rec.tick();
  assert.deepEqual(texts(f.db, 'c-busy'), [`busy ${canary(SEED, 9)}`]);
  const reader = new DatabaseSync(f.dbFile, { readOnly: true });
  reader.exec('BEGIN');
  reader.prepare('SELECT COUNT(*) FROM records').get();              // a long read across two ticks
  writeFileSync(join(f.configDir, 'policy.compiled.json'), `${JSON.stringify(compilePolicy({ projects: parseProjectsToml(PROJECTS),
    settings: { ...DEFAULT_SETTINGS, staleCheck: false } }))}\n`);    // invalidates the gate
  const pending = () => (f.rec.status().security as { purgePending: boolean }).purgePending;
  await f.rec.tick();
  assert.equal(pending(), true, 'first tick: purge busy');
  await f.rec.tick();
  assert.equal(pending(), true, 'records are clean but the WAL is still held: still pending');
  reader.exec('COMMIT');
  reader.close();
  await f.rec.tick();
  assert.equal(pending(), false, 'checkpoint succeeded');
  assert.equal(statSync(`${f.dbFile}-wal`).size, 0);
  assert.deepEqual(scanDbFiles(f.dbFile, SEED), []);
});

test('impl review I3: without the hook-flag feeds (spool flags, M2 marker), real-store content is metadata only', async () => {
  const f = fixture({ hookFlags: false });
  f.claude.add('c-unwired', { cwd: OPEN, storeKind: 'real', recs: [{ kind: 'user_prompt', text: `unwired ${canary(SEED, 10)}` }] });
  f.claude.add('c-synth', { cwd: OPEN, storeKind: 'synthetic', recs: [{ kind: 'user_prompt', text: 'synthetic prompt' }] });
  openGateFor(f, ['claude']);
  await f.rec.tick();
  assert.ok(f.claude.readItemsCalls >= 1);
  assert.deepEqual(texts(f.db, 'c-unwired'), [null], 'gate open, but a hook-flagged call could not taint it: no text');
  assert.deepEqual(texts(f.db, 'c-synth'), ['synthetic prompt'], 'synthetic stores are unaffected');
  assert.deepEqual(scanDbFiles(f.dbFile, SEED), []);
  assert.equal(securityFromConfig({ configDir: f.configDir, store: f.store, redactCtx: { homeDir: '/Users/fake', extraHosts: [] }, sinks: [] }).spool,
    undefined, 'production deps: not wired (until they are, content stays metadata only)');
});
