// packages/daemon/test/security/pipeline.test.ts — ingestSessionContent: never-ingest and the gate stop reading first;
// spool flags and the M2 marker taint; taint persists across passes (retroactive on the next pass).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProjectsToml } from '../../../core/src/config.ts';
import { eventId } from '../../../core/src/ids.ts';
import { DEFAULT_SECRET_PATTERNS } from '../../../core/src/pathclass.ts';
import { parseNeverIngest } from '../../../core/src/security/never-ingest.ts';
import { DEFAULT_PRODUCTION_TOOLS, policyView } from '../../../core/src/security/policy.ts';
import type { TaintInput } from '../../../core/src/security/taint.ts';
import { openDb } from '../../src/db.ts';
import { ingestSessionContent } from '../../src/security/pipeline.ts';
import type { PipelineCtx, SessionContentInput } from '../../src/security/pipeline.ts';

const LAB = '/Users/fake/dev/lab-repo';
const view = policyView(parseProjectsToml(`[projects."${LAB}"]\naccess = "internal"\nproviders = ["claude", "codex"]\n`));
const never = (() => { const r = parseNeverIngest(JSON.stringify({ v: 1, entries: [{ app: 'codex', sessionId: 'p1-like', reason: 'p1-imported-thread', neverImport: true, addedAt: 0 }] })); assert.ok(r.ok); return r.value; })();
const ctx = (over: Partial<PipelineCtx> = {}): PipelineCtx => ({ view, gate: { state: 'closed', why: 'no-gate' }, never,
  rules: { productionTools: DEFAULT_PRODUCTION_TOOLS, secretPatterns: DEFAULT_SECRET_PATTERNS, productionMcpServers: [] }, redactCtx: { homeDir: '/Users/fake', extraHosts: [] }, now: 1, ...over });
const db = () => openDb(join(mkdtempSync(join(tmpdir(), 'aihub-m5-pipe-')), 'db', 'aihub.sqlite'));
const item = (offset: number, over: Partial<TaintInput> = {}) => ({ recordId: `r${offset}`, offset, at: 1000 + offset, kind: 'user_prompt',
  text: `prompt ${offset}`, tool: null, toolOutput: null, ...over });
const input = (over: Partial<SessionContentInput> = {}): SessionContentInput => ({ app: 'claude', sessionId: 's-1', projectRoot: LAB,
  store: 'synthetic', drift: false, importedFrom: null, items: [item(100), item(200)], spool: [], marker: null, ...over });
const texts = (d: ReturnType<typeof db>, sid = 's-1') => (d.prepare('SELECT text FROM records WHERE session_id = ? ORDER BY source_offset').all(sid) as { text: string | null }[]).map((r) => r.text);

test('clean internal session: content stored', () => {
  const d = db();
  assert.deepEqual(ingestSessionContent(d, input(), ctx()), { read: true, stored: 2, taint: { v: 1, tainted: false, fromOffset: null, fromAt: null, triggers: [] }, retroTainted: 0, durable: true });
  assert.deepEqual(texts(d), ['prompt 100', 'prompt 200']);
});

test('never-ingest and the closed gate stop the read; a missing list blocks lab and real stores', () => {
  const d = db();
  assert.deepEqual(ingestSessionContent(d, input({ app: 'codex', sessionId: 'P1-LIKE' }), ctx()), { read: false, why: 'never-ingest' });
  assert.deepEqual(ingestSessionContent(d, input({ store: 'real' }), ctx()), { read: false, why: 'gate-closed' });
  assert.deepEqual(ingestSessionContent(d, input({ store: 'lab' }), ctx({ never: null })), { read: false, why: 'never-ingest' });
  // review I5: a thread imported from a listed session (its source id) is never read
  const bySource = parseNeverIngest(JSON.stringify({ v: 1, entries: [{ app: 'claude', sessionId: 'p1-source', reason: 'p1-imported-thread', neverImport: true, addedAt: 0 }] }));
  assert.ok(bySource.ok);
  assert.deepEqual(ingestSessionContent(d, input({ app: 'codex', sessionId: 'later-import', importedFrom: { app: 'claude', externalSessionId: 'P1-SOURCE' } }),
    ctx({ never: bySource.value })), { read: false, why: 'never-ingest' });
  // review I8: an open gate that does not list the app keeps that app's real store unread
  const claudeOnly = { state: 'open', file: { apps: ['claude'] } } as unknown as PipelineCtx['gate'];
  assert.deepEqual(ingestSessionContent(d, input({ app: 'cursor', store: 'real' }), ctx({ gate: claudeOnly })), { read: false, why: 'gate-closed' });
  assert.equal((d.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n, 0);
});

test('a spool production-tool flag links to its record and taints from there', () => {
  const d = db();
  const id = eventId('claude', 's-1', 'PreToolUse', { recordId: 'toolu_7' });
  const r = ingestSessionContent(d, input({
    items: [item(100), item(200, { kind: 'tool_call', text: null, tool: { name: 'Bash', form: 'structured', command: 'make db', paths: [], toolUseId: 'toolu_7', mcp: null } }), item(300)],
    spool: [{ id, at: 1200, event: 'PreToolUse', flags: ['production-tool:psql'] }],
  }), ctx());
  assert.ok(r.read && r.taint.fromOffset === 200);
  assert.deepEqual(texts(d), ['prompt 100', null, null]);
});

test('the M2 marker taints the whole session; taint persists and applies to rows stored in an earlier pass', () => {
  const d = db();
  ingestSessionContent(d, input(), ctx());
  assert.deepEqual(texts(d), ['prompt 100', 'prompt 200']);
  const r = ingestSessionContent(d, input({ items: [item(300)], marker: { v: 1, app: 'claude', sessionId: 's-1', at: 5, reasons: ['production-tool:aws'] } }), ctx());
  assert.ok(r.read && r.retroTainted === 2);
  assert.deepEqual(texts(d), [null, null, null]);
  const again = ingestSessionContent(d, input({ items: [item(400)] }), ctx());
  assert.ok(again.read && again.taint.tainted, 'taint state is loaded from session_taint on the next pass');
  assert.deepEqual(texts(d), [null, null, null, null]);
});

test('review I11: records without a time (Cursor) are stored with a fallback time and still caught by a later time-based taint', () => {
  const d = db();
  ingestSessionContent(d, input({ app: 'cursor', items: [item(100, { at: null }), item(200, { at: null })] }), ctx());
  assert.deepEqual(texts(d), ['prompt 100', 'prompt 200']);
  const r = ingestSessionContent(d, input({ app: 'cursor', items: [item(300)],
    spool: [{ id: 'e'.repeat(64), at: 1250, event: 'PreToolUse', flags: ['tainted'] }] }), ctx());
  assert.ok(r.read && r.retroTainted === 2, JSON.stringify(r));   // the two fallback-time rows; the new one is stored tainted
  assert.deepEqual(texts(d), [null, null, null]);
});
