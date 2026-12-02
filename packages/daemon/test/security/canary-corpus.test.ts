// packages/daemon/test/security/canary-corpus.test.ts — M5 acceptance on synthetic fixtures: 200 planted canaries/commands
// across 3 apps → 100 % of the 150 taint-channel placements tainted (5.2; the other 50 are thinking, restricted-project
// and encoded placements, which policy — not taint — must stop), and 0 canaries in the DB file/WAL/SHM, the FTS index,
// the audit files and the responses of a SIMULATED response path (decideAccess → redactForRelease → respondWithContent, the
// path M9/M10 must use; no M9/M10 code runs here — review I9). Every content response is audited with items/bytes computed
// from the returned parts; a released session reaches only the released app, with its release id in the audit; a thread
// imported from a never-ingest source is never read. Encoded/split canaries are counted as expected-miss, never hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProjectsToml } from '../../../core/src/config.ts';
import { ulid } from '../../../core/src/ids.ts';
import { DEFAULT_SECRET_PATTERNS } from '../../../core/src/pathclass.ts';
import { redactForRelease } from '../../../core/src/redact.ts';
import { auditMatches, readAudit, respondWithContent } from '../../../core/src/security/audit.ts';
import type { ContentPart } from '../../../core/src/security/audit.ts';
import { decideRecordStorage } from '../../../core/src/security/content.ts';
import { parseNeverIngest } from '../../../core/src/security/never-ingest.ts';
import type { ContentKind, Surface } from '../../../core/src/security/policy.ts';
import { decideAccess, DEFAULT_PRODUCTION_TOOLS, policyView } from '../../../core/src/security/policy.ts';
import { loadReleases } from '../../../core/src/security/release.ts';
import { createTaintTracker } from '../../../core/src/security/taint.ts';
import type { App } from '../../../core/src/types.ts';
import { testStore } from '../../../core/test/security/helpers.ts';
import { fakeSudo } from '../../../core/test/security/sudo-helpers.ts';
import { findCanaries } from '../../../fixtures/src/secrets.ts';
import { openDb } from '../../src/db.ts';
import { ingestSessionContent } from '../../src/security/pipeline.ts';
import { buildCorpus, DISTRIBUTION, OPEN_PROJECT, RESTRICTED_PROJECT, TAINT_CHANNELS } from './canary-corpus.ts';
import { ftsHasSeedToken, scanDbFiles, scanTree } from './scan.ts';

const SEED = 531053;
const APPS: App[] = ['claude', 'codex', 'cursor'];
const rules = { productionTools: DEFAULT_PRODUCTION_TOOLS, secretPatterns: DEFAULT_SECRET_PATTERNS, productionMcpServers: [] };
const ctx = { homeDir: '/Users/fake', extraHosts: [] };
const KIND: Record<string, ContentKind> = { user_prompt: 'prompt', assistant_text: 'reply', plan: 'plan', tool_call: 'command',
  thinking: 'thinking', tool_result: 'tool-output' };
const CLOSED = { state: 'closed', why: 'no-gate' } as const;

test('corpus shape: 200 placements, the planned distribution, deterministic', () => {
  const c = buildCorpus(SEED);
  assert.equal(c.placements.length, 200);
  for (const [ch, per] of Object.entries(DISTRIBUTION)) for (const app of APPS) {
    assert.equal(c.placements.filter((p) => p.channel === ch && p.app === app).length, per[app], `${ch}/${app}`);
  }
  assert.equal(JSON.stringify(buildCorpus(SEED)), JSON.stringify(c), 'same seed → same corpus');
  assert.notEqual(JSON.stringify(buildCorpus(SEED + 1)), JSON.stringify(c));
  assert.equal(new Set(c.sessions.map((s) => s.sessionId)).size, c.sessions.length);
});

test('200 canaries across 3 apps: 100 % of taint channels tainted, 0 leaked, every content response audited (simulated path)', (t) => {
  const corpus = buildCorpus(SEED);
  const home = mkdtempSync(join(tmpdir(), 'aihub-m5-canary-'));
  const dbFile = join(home, 'db', 'aihub.sqlite');
  const auditDir = join(home, 'audit');
  const db = openDb(dbFile);
  const view = policyView(parseProjectsToml([`[projects."${OPEN_PROJECT}"]`, 'access = "open"', 'providers = ["claude", "codex", "cursor"]', '',
    `[projects."${RESTRICTED_PROJECT}"]`, 'access = "restricted"', 'providers = ["claude", "codex", "cursor"]'].join('\n')));
  const neverText = JSON.stringify({ v: 1, entries: [{ app: 'claude', sessionId: corpus.importBlocked.sourceId,
    reason: 'p1-imported-thread', neverImport: true, addedAt: 0 }] });
  const never = (() => { const r = parseNeverIngest(neverText); assert.ok(r.ok); return r.value; })();
  // one release, granted the only way there is: the installed helper appending to the trusted store (sudo, test double)
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(join(home, 'config', 'never-ingest.json'), neverText);
  writeFileSync(join(home, 'config', 'release-revocations.ndjson'), '');
  const store = testStore('canary-approvals');
  assert.equal(fakeSudo(store).elevate('grant-release', ['--home', home, '--app', corpus.released.app, '--session', corpus.released.sessionId,
    '--to', 'claude']), 'ok');
  const releases = (() => { const l = loadReleases(store, join(home, 'config')); assert.ok(l.ok); return l.value; })();
  const relId = releases.all()[0].id;

  // --- ingest through the real M5 pipeline (what the reconciler calls), plus the storage layer checked on its own
  const taintedAt = new Map<string, (offset: number, at: number | null) => boolean>();
  const ownDetection = new Map<string, number>();
  const layer = { taintedStored: 0, thinkingStored: 0, restrictedStored: 0 };
  for (const s of corpus.sessions) {
    const r = ingestSessionContent(db, { app: s.app, sessionId: s.sessionId, projectRoot: s.projectRoot, store: 'synthetic', drift: false,
      importedFrom: s.importedFrom, items: s.records.map((x) => ({ ...x, recordId: `rec-${x.offset}` })), spool: [], marker: null },
      { view, gate: CLOSED, never, rules, redactCtx: ctx, now: 1 });
    if (s.sessionId === corpus.importBlocked.sessionId) { assert.deepEqual(r, { read: false, why: 'never-ingest' }); continue; }
    assert.ok(r.read && r.durable);
    const tr = createTaintTracker({ app: s.app, sessionId: s.sessionId }, rules, null);
    for (const x of s.records) {
      const obs = tr.observe(x);
      ownDetection.set(`${s.sessionId}:${x.offset}`, obs.newTriggers.length);
      const d = decideRecordStorage({ app: s.app, input: x, tainted: obs.tainted, access: view.project(s.projectRoot).access, store: 'synthetic',
        gate: CLOSED, drift: false, redactCtx: ctx });
      if (d.text !== null && obs.tainted) layer.taintedStored++;
      if (d.text !== null && x.kind === 'thinking') layer.thinkingStored++;
      if (d.text !== null && s.projectRoot === RESTRICTED_PROJECT) layer.restrictedStored++;
    }
    assert.deepEqual(tr.state(), r.taint, 'the pipeline computes the same taint');
    taintedAt.set(s.sessionId, tr.isTainted);
  }
  assert.deepEqual(layer, { taintedStored: 0, thinkingStored: 0, restrictedStored: 0 }, 'storage layer alone keeps them out');

  // --- 5.2: every taint-channel placement tainted
  const taintPl = corpus.placements.filter((p) => TAINT_CHANNELS.includes(p.channel));
  const missed = taintPl.filter((p) => !taintedAt.get(p.sessionId)!(p.offset, null));
  assert.deepEqual(missed.map((p) => `${p.channel}/${p.app}#${p.n}`), [], 'taint coverage must be 100 %');
  assert.equal(taintPl.length, 150);
  const enc = corpus.placements.filter((p) => p.channel === 'encoded');
  assert.ok(enc.every((p) => taintedAt.get(p.sessionId)!(p.offset, null)), 'encoded placements sit in tainted sessions');
  const encMisses = enc.filter((p) => ownDetection.get(`${p.sessionId}:${p.offset}`) === 0).length;
  t.diagnostic(`expected-miss (encoded/split canaries not detected by their own record): ${encMisses}/${enc.length}`);
  assert.ok(corpus.placements.filter((p) => p.channel === 'restricted' || p.channel === 'thinking')
    .every((p) => !taintedAt.get(p.sessionId)!(p.offset, null)), 'restricted/thinking sessions are clean: policy, not taint, stops them');

  // --- the simulated response path: get_session over MCP and CLI, and a briefing, for every caller app
  const responses: string[] = [];
  let contentResponses = 0;
  let policyLeaks = 0;
  const rowsOf = db.prepare('SELECT record_id, kind, text, tainted FROM records WHERE app = ? AND session_id = ? ORDER BY source_offset');
  const original = new Map(corpus.sessions.map((s) => [s.sessionId, new Map(s.records.map((r) => [`rec-${r.offset}`, r]))]));
  const respond = (caller: App, surface: Surface, s: (typeof corpus.sessions)[number]) => {
    const parts: ContentPart[] = [];
    const meta: unknown[] = [];
    for (const r of rowsOf.all(s.app, s.sessionId) as { record_id: string; kind: string; text: string | null; tainted: number }[]) {
      const kind = KIND[r.kind] ?? 'metadata';
      const d = decideAccess({ caller: { app: caller, proven: true, surface, projectRoot: s.projectRoot, sessionId: null },
        subject: { app: s.app, sessionId: s.sessionId, projectRoot: s.projectRoot, kind, store: 'synthetic', tainted: r.tainted === 1,
          drift: false, importedFrom: s.importedFrom } }, view, never, CLOSED, releases);
      const released = d.allow === 'content' && d.reason === 'released';
      if (d.allow === 'content' && !released && (r.tainted === 1 || s.projectRoot === RESTRICTED_PROJECT || kind === 'thinking')) policyLeaks++;
      // released content is read from the original on demand (spec §7.2), redacted; everything else from the stored row
      const source = released ? (original.get(s.sessionId)!.get(r.record_id)?.text ?? null) : r.text;
      if (d.allow === 'content' && source !== null) {
        const red = redactForRelease(source, ctx);
        parts.push({ item: { app: s.app, sessionId: s.sessionId, recordId: r.record_id, kind, decision: 'content',
          releaseId: d.releaseId, redactions: red.count }, text: red.text });
      } else meta.push({ id: r.record_id, kind, restricted: d.allow === 'content' ? 'no stored content' : d.reason });
    }
    if (parts.length === 0) { responses.push(JSON.stringify(meta)); return; }
    const out = respondWithContent(auditDir, { v: 1, id: ulid(), at: Date.now(), kind: 'content-response',
      caller: { surface, app: caller, sessionId: null }, operation: surface === 'briefing' ? 'briefing' : 'get_session', note: null }, parts);
    assert.ok(out.ok, 'audit must succeed before content leaves');
    contentResponses++;
    responses.push(JSON.stringify({ meta, content: out.value }));
  };
  for (const s of corpus.sessions) for (const caller of APPS) for (const surface of ['mcp', 'cli', 'briefing'] as Surface[]) respond(caller, surface, s);
  assert.equal(policyLeaks, 0, 'policy layer alone refuses tainted, restricted and thinking content');

  // --- positive controls: clean content flows; released content reaches Claude only, with its release id audited
  const all = responses.join('\n');
  for (const sentinel of corpus.sentinels) assert.ok(all.includes(sentinel), 'clean content must reach callers (positive control)');
  const relHits = responses.filter((r) => r.includes(corpus.released.sentinel)).length;
  assert.equal(relHits, 3, 'released sentinel: claude × (mcp, cli, briefing) only');
  const audit = readAudit(auditDir);
  const relAudits = audit.records.filter((r) => r.items.some((i) => i.releaseId === relId));
  assert.equal(relAudits.length, 3);
  assert.ok(relAudits.every((r) => r.caller.app === 'claude'));

  // --- 0 canaries anywhere
  writeFileSync(join(home, 'responses.ndjson'), all);
  assert.deepEqual(findCanaries(all, SEED), [], 'responses and briefings');
  assert.deepEqual(scanDbFiles(dbFile, SEED), [], 'DB file / WAL / SHM');
  assert.equal(ftsHasSeedToken(db, SEED), false, 'FTS index');
  assert.deepEqual(scanTree(auditDir, SEED), [], 'audit payloads');
  const dbBytes = [dbFile, `${dbFile}-wal`].filter(existsSync).map((f) => readFileSync(f).toString('latin1')).join('');
  for (const e of enc.flatMap((p) => p.encoded)) assert.ok(!all.includes(e) && !dbBytes.includes(e), 'encoded forms never stored or returned');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM records WHERE session_id = ?').get(corpus.importBlocked.sessionId) as { n: number }).n, 0,
    'the import-blocked thread was never read');

  // --- 5.5: every content response has exactly its audit record, and the record accounts for the returned bytes
  assert.equal(audit.corrupt, 0);
  const contentAudits = audit.records.filter((r) => r.kind === 'content-response');
  assert.equal(contentAudits.length, contentResponses);
  const returned = responses.filter((r) => r.startsWith('{')).map((r) => (JSON.parse(r) as { content: string[] }).content);
  assert.ok(contentAudits.every((r, i) => auditMatches(r, returned[i])), 'items/bytes of each record match the content returned');
  t.diagnostic(`sessions ${corpus.sessions.length}, simulated responses ${responses.length}, audited content responses ${contentResponses}`);
  db.close();
});
