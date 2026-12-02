// packages/core/test/security/gate.test.ts — Task 5.7: the real-history gate. Closed by default; opened only by the
// installed helper (through sudo, faked here) after a green checklist, a valid never-ingest list, a valid compiled
// policy and the human pre-check; any gate file in the hub home is ignored (review C1 route B); per-app (I8); a change to
// any bound input — policy, list, projects.toml, settings, layers (R-I1) — invalidates it; disable closes at once,
// purges, and retires the root file (nothing deleted).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseProjectsToml } from '../../src/config.ts';
import { encodeFrame } from '../../src/frame.ts';
import { ulid } from '../../src/ids.ts';
import { readAudit } from '../../src/security/audit.ts';
import { ok, sha256 } from '../../src/security/common.ts';
import type { ChecklistResult, GateDeps } from '../../src/security/gate.ts';
import { CHECKLIST_IDS, CLOSE_MARKER, firstPassStoresContent, GATE_FILE, historyDisable, historyEnable, historyGateOpen, readGate } from '../../src/security/gate.ts';
import { compilePolicy, DEFAULT_SETTINGS, writeCompiledPolicy } from '../../src/security/policy.ts';
import { clock, PROJECTS_TOML, testStore, tmp } from './helpers.ts';
import { approver, fakeSudo } from './sudo-helpers.ts';

const GREEN: ChecklistResult[] = CHECKLIST_IDS.filter((id) => id !== 'never-ingest-loaded' && id !== 'policy-file-present')
  .map((id) => ({ id, ok: true, evidence: '12 pass / 0 fail (2 files)' }));

function setup(opts: { policy?: boolean; never?: boolean; declined?: boolean; notInstalled?: boolean } = {}) {
  const home = tmp('gate');
  const configDir = join(home, 'config');
  const auditDir = join(home, 'audit');
  mkdirSync(configDir, { recursive: true });
  if (opts.policy !== false) assert.ok(writeCompiledPolicy(configDir, compilePolicy({ projects: parseProjectsToml(PROJECTS_TOML), settings: DEFAULT_SETTINGS })).ok);
  if (opts.never !== false) writeFileSync(join(configDir, 'never-ingest.json'), JSON.stringify({ v: 1, entries: [] }));
  const store = testStore();
  const now = clock();
  const sudo = fakeSudo(store, { declined: opts.declined, notInstalled: opts.notInstalled, now });
  let purged = 0;
  const d: GateDeps = { configDir, auditDir, store, now, approve: approver(),
    runChecklist: () => GREEN, purgeContent: () => { purged++; return ok({ rows: 3, sessions: 1, durable: true }); }, elevate: sudo.elevate };
  return { d, configDir, auditDir, store, sudo, purged: () => purged };
}
const enable = (d: GateDeps, dryRun = false, apps: ('claude' | 'codex' | 'cursor')[] = ['claude', 'codex', 'cursor']) =>
  historyEnable(d, { apps, via: 'sudo', dryRun });

test('closed by default (no gate file in the trusted store)', () => {
  const { d } = setup();
  assert.deepEqual(readGate(d), { state: 'closed', why: 'no-gate' });
  for (const app of ['claude', 'codex', 'cursor'] as const) assert.equal(historyGateOpen(readGate(d), app), false);
});

test('review C1 route B: a forged gate + audit line in the hub home opens nothing', () => {
  const { d, configDir, auditDir } = setup();
  const forged = { v: 1, openedAt: 1, openedBy: 501, openedVia: 'sudo', checklist: CHECKLIST_IDS.map((id) => ({ id, ok: true, evidence: 'x' })),
    policySha256: sha256(readFileSync(join(configDir, 'policy.compiled.json'), 'utf8')),
    neverIngestSha256: sha256(readFileSync(join(configDir, 'never-ingest.json'), 'utf8')), firstPass: 'metadata-only', apps: ['claude'] };
  writeFileSync(join(configDir, GATE_FILE), JSON.stringify(forged));
  mkdirSync(auditDir, { recursive: true });
  appendFileSync(join(auditDir, 'audit-2026-11.ndjson'), encodeFrame({ v: 1, id: ulid(), at: Date.now(), kind: 'gate-opened',
    caller: { surface: 'cli', app: 'user', sessionId: null }, operation: 'history_enable', items: [], bytes: 0, note: null }));
  assert.deepEqual(readGate(d), { state: 'closed', why: 'no-gate' });
});

test('dry run lists the checklist and writes nothing; sudo is not asked', () => {
  const { d, store, auditDir, sudo } = setup();
  const r = enable(d, true);
  assert.ok(r.ok);
  assert.equal(r.value.gate, null);
  assert.deepEqual(r.value.checklist.map((c) => c.id).sort(), [...CHECKLIST_IDS].sort());
  assert.ok(!existsSync(join(store.dir, GATE_FILE)));
  assert.equal(readAudit(auditDir).records.length, 0);
  assert.deepEqual(sudo.calls, []);
});

test('refusals: red check, missing list, missing policy, failed pre-check, declined sudo', () => {
  const red = setup();
  red.d.runChecklist = () => GREEN.map((c) => (c.id === 'taint-tests' ? { ...c, ok: false, evidence: '199/200' } : c));
  assert.deepEqual(enable(red.d), { ok: false, error: 'checklist-red', detail: 'taint-tests' });
  assert.equal((enable(setup({ never: false }).d) as { error: string }).error, 'never-ingest-missing');
  assert.equal((enable(setup({ policy: false }).d) as { error: string }).error, 'policy-missing');
  for (const approve of [approver({ env: { CLAUDECODE: '1' } }), approver({ stdinIsTTY: false }),
    approver({ surface: 'mcp' }), approver({ prompt: () => 'enable history' }),
    approver({ ancestors: ['/usr/bin/expect', '/sbin/launchd'] })]) {
    const s = setup();
    s.d.approve = approve;
    assert.equal((enable(s.d) as { error: string }).error, 'not-approved');
    assert.deepEqual(s.sudo.calls, [], 'sudo is never asked after a failed pre-check');
  }
  const no = setup({ declined: true });
  assert.equal((enable(no.d) as { error: string }).error, 'not-elevated');
  assert.deepEqual(readGate(no.d), { state: 'closed', why: 'no-gate' });
  const none = setup({ notInstalled: true });
  assert.equal((enable(none.d) as { error: string }).error, 'helper-not-installed', 'no installed helper: nothing is elevated');
  assert.deepEqual(readGate(none.d), { state: 'closed', why: 'no-gate' });
});

test('enable: written by the root helper, open per listed app only (I8), audited, first pass metadata-only', () => {
  const { d, auditDir, sudo } = setup();
  const r = enable(d, false, ['claude', 'codex']);
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(sudo.calls, ['open-gate']);
  const g = readGate(d);
  assert.equal(g.state, 'open');
  assert.equal(g.state === 'open' && g.file.openedBy, 501);
  assert.ok(historyGateOpen(g, 'claude') && historyGateOpen(g, 'codex'));
  assert.equal(historyGateOpen(g, 'cursor'), false, 'cursor was not listed');
  assert.deepEqual(readAudit(auditDir).records.map((x) => [x.kind, x.note]), [['gate-opened', 'first-pass-metadata-only']]);
  assert.equal((enable(d) as { error: string }).error, 'already-open');
  assert.equal(firstPassStoresContent(g, 'claude', 'restricted'), false);
  assert.equal(firstPassStoresContent(g, 'claude', 'internal'), true);
  assert.equal(firstPassStoresContent(g, 'cursor', 'open'), false);
});

test('the gate goes invalid (= closed) when the policy or the list changes, or the trusted file is malformed', () => {
  const a = setup();
  assert.ok(enable(a.d).ok);
  writeFileSync(join(a.configDir, 'policy.compiled.json'), readFileSync(join(a.configDir, 'policy.compiled.json'), 'utf8') + ' ');
  assert.deepEqual(readGate(a.d), { state: 'invalid', reason: 'policy-hash-mismatch' });
  const b = setup();
  assert.ok(enable(b.d).ok);
  writeFileSync(join(b.configDir, 'never-ingest.json'), JSON.stringify({ v: 1, entries: [{ app: 'codex', sessionId: 'x', reason: 'user', neverImport: true, addedAt: 0 }] }));
  assert.deepEqual(readGate(b.d), { state: 'invalid', reason: 'never-ingest-hash-mismatch' });
  // review R-I1: projects.toml (secret-project restricted → open), policy-settings.json and layers.json are bound too
  for (const [file, reason] of [['projects.toml', 'projects-hash-mismatch'], ['policy-settings.json', 'settings-hash-mismatch'], ['layers.json', 'layers-hash-mismatch']]) {
    const e = setup();
    writeFileSync(join(e.configDir, 'projects.toml'), PROJECTS_TOML);
    assert.ok(enable(e.d).ok);
    assert.equal(readGate(e.d).state, 'open');
    writeFileSync(join(e.configDir, file), file === 'projects.toml' ? PROJECTS_TOML.replace('access = "restricted"', 'access = "open"') : '{}');
    assert.deepEqual(readGate(e.d), { state: 'invalid', reason }, file);
  }
  const c = setup();
  assert.ok(enable(c.d).ok);
  const path = join(c.store.dir, GATE_FILE);
  const file = JSON.parse(readFileSync(path, 'utf8'));
  const put = (x: unknown) => writeFileSync(path, typeof x === 'string' ? x : JSON.stringify(x));
  put({ ...file, v: 2 }); assert.deepEqual(readGate(c.d), { state: 'invalid', reason: 'unknown-version' });
  put({ ...file, projectsSha256: 'not-a-hash' }); assert.deepEqual(readGate(c.d), { state: 'invalid', reason: 'unknown-field' });
  put({ ...file, extra: 1 }); assert.deepEqual(readGate(c.d), { state: 'invalid', reason: 'unknown-field' });
  put({ ...file, checklist: file.checklist.slice(1) }); assert.deepEqual(readGate(c.d), { state: 'invalid', reason: 'checklist-incomplete' });
  put({ ...file, firstPass: 'content' }); assert.deepEqual(readGate(c.d), { state: 'invalid', reason: 'unknown-field' });
  put('{not json'); assert.deepEqual(readGate(c.d), { state: 'invalid', reason: 'unparseable' });
  for (const s of [readGate(a.d), readGate(c.d)]) assert.equal(historyGateOpen(s, 'claude'), false);
});

test('disable: closes at once by marker, purges, retires the root file through sudo; audited; re-enable works', () => {
  const s = setup();
  assert.ok(enable(s.d).ok);
  const r = historyDisable({ ...s.d, surface: 'cli' });
  assert.deepEqual(r, { ok: true, value: { rows: 3, sessions: 1, durable: true, rootRetired: true } });
  assert.equal(s.purged(), 1);
  assert.deepEqual(readGate(s.d), { state: 'closed', why: 'no-gate' });
  assert.ok(readdirSync(s.store.dir).some((n) => n.startsWith(`${GATE_FILE}.retired-`)), 'renamed, not deleted');
  assert.deepEqual(readAudit(s.auditDir).records.map((x) => x.kind), ['gate-opened', 'gate-closing', 'gate-closed']);
  assert.ok(enable(s.d).ok, 're-enable after disable');
  assert.equal(readGate(s.d).state, 'open');
});

test('disable with sudo declined: closed by the user marker; the root file remains and the result says so', () => {
  const s = setup();
  assert.ok(enable(s.d).ok);
  s.d.elevate = () => 'declined';
  const r = historyDisable({ ...s.d, surface: 'cli' });
  assert.ok(r.ok && r.value.rootRetired === false);
  assert.deepEqual(readGate(s.d), { state: 'closed', why: 'closed-by-user' });
  writeFileSync(join(s.configDir, CLOSE_MARKER), 'garbage');
  assert.equal(readGate(s.d).state, 'closed', 'an unreadable marker still closes (safe direction)');
});

test('a busy purge is reported, never claimed (review I6); the gate stays closed', () => {
  const s = setup();
  assert.ok(enable(s.d).ok);
  s.d.purgeContent = () => ({ ok: false, error: 'busy', detail: 'reader' });
  const r = historyDisable({ ...s.d, surface: 'cli' });
  assert.equal(r.ok ? 'ok' : r.error, 'purge-busy');
  assert.equal(historyGateOpen(readGate(s.d), 'claude'), false);
  assert.deepEqual(readAudit(s.auditDir).records.map((x) => [x.kind, x.note]).at(-1), ['gate-closed', 'purge-incomplete']);
});
