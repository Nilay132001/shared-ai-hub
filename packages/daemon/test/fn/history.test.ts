// search_history / get_session over M3 schema v1 with a policy stub that follows m5-policy.md §1's order.
// Synthetic data; canaries and token-shaped strings are built at runtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../../src/schema.ts';
import { invoke } from '../../src/fn/invoke.ts';
import type { FnContext } from '../../src/fn/invoke.ts';
import { ftsQuery, getSession, searchHistory } from '../../src/fn/history.ts';
import type { Decision, HistoryDeps, SubjectInfo } from '../../src/fn/history.ts';
import { agentPeer, testDeps } from './stub-handlers.ts';

const canary = (tag: string) => ['LAB', 'CANARY', tag, randomBytes(6).toString('hex')].join('_');
const C_TAINT = canary('TAINT'), C_RESTR = canary('RESTR'), C_OTHER = canary('OTHER'), C_TOOL = canary('TOOL');
const TOKEN = ['tok', randomBytes(12).toString('hex')].join('_');          // matches the stub redactor below

const PROJECTS: Record<string, { access: string; providers: string[] }> = {
  '/fake/open-proj': { access: 'open', providers: ['claude', 'codex'] },
  '/fake/restricted-proj': { access: 'restricted', providers: ['claude', 'codex', 'cursor'] },
  '/fake/other-proj': { access: 'internal', providers: ['claude'] },
};
const SESSIONS: Record<string, SubjectInfo> = {
  'codex:s-open': { projectRoot: '/fake/open-proj', store: 'synthetic', drift: false, isolation: 'not-restricted', worktree: '/fake/open-proj', branch: 'main' },
  'codex:s-taint': { projectRoot: '/fake/open-proj', store: 'synthetic', drift: false, isolation: 'not-restricted', worktree: '/fake/open-proj', branch: 'main' },
  'claude:s-restr': { projectRoot: '/fake/restricted-proj', store: 'synthetic', drift: false, isolation: 'hooks-only (not isolated)', worktree: null, branch: null },
  'claude:s-other': { projectRoot: '/fake/other-proj', store: 'synthetic', drift: false, isolation: 'not-restricted', worktree: null, branch: null },
  'codex:s-real': { projectRoot: '/fake/open-proj', store: 'real', drift: false, isolation: 'not-restricted', worktree: null, branch: null },
};

/** Stub of M5 decideAccess (m5-policy.md draft v1 §1 order, gate closed, no releases, no never-ingest hits). */
function decide(ctx: FnContext, s: { app: string; sessionId: string; kind: string; tainted: boolean; info: SubjectInfo }): Decision {
  if (s.kind === 'thinking') return { allow: 'none', reason: 'thinking-never' };
  if (s.info.store === 'real') return { allow: 'none', reason: 'gate-closed' };
  const callerProject = ctx.callerProjectRoot;           // M5 project root derived from the peer (review C2), never claimed
  if (callerProject !== s.info.projectRoot) return { allow: 'none', reason: 'cross-project-read-off' };
  if (s.kind === 'metadata') return { allow: 'metadata-only', reason: 'metadata' };
  const p = s.info.projectRoot ? PROJECTS[s.info.projectRoot] : undefined;
  if (!p) return { allow: 'metadata-only', reason: 'unknown-project' };
  if (p.access === 'restricted') return { allow: 'metadata-only', reason: 'restricted-project' };
  if (s.tainted) return { allow: 'metadata-only', reason: 'tainted-session' };
  const app = ctx.identity.app;
  const ok = app === 'user' || (app === 'unknown-agent' ? ['claude', 'codex', 'cursor'].every((a) => p.providers.includes(a)) : p.providers.includes(app));
  if (!ok) return { allow: 'metadata-only', reason: 'provider-not-allowed' };
  return { allow: 'content', releaseId: null, reason: p.access === 'open' ? 'open-project' : 'internal-project' };
}

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(MIGRATIONS[0].sql);
  const sess = db.prepare('INSERT INTO sessions (app, session_id, worktree, state, access, first_seen_at, last_activity_at, updated_at) VALUES (?,?,?,?,?,?,?,?)');
  const rec = db.prepare('INSERT INTO records (app, session_id, record_id, source_offset, at, kind, text, tainted, ingested_at) VALUES (?,?,?,?,?,?,?,?,0)');
  sess.run('codex', 's-open', '/fake/open-proj', 'ended', 'open', 1, 10, 10);
  rec.run('codex', 's-open', 'r1', 1, 1, 'user', 'please refactor the needle module', 0);
  rec.run('codex', 's-open', 'r2', 2, 2, 'assistant', `needle refactored, used ${TOKEN}`, 0);
  rec.run('codex', 's-open', 'r3', 3, 3, 'tool_result', null, 0);
  sess.run('codex', 's-taint', '/fake/open-proj', 'ended', 'open', 1, 10, 10);
  rec.run('codex', 's-taint', 't1', 1, 4, 'user', 'needle before taint', 0);
  rec.run('codex', 's-taint', 't2', 2, 5, 'assistant', `needle after ${C_TAINT}`, 1);
  sess.run('claude', 's-restr', null, 'ended', 'restricted', 1, 10, 10);
  rec.run('claude', 's-restr', 'x1', 1, 6, 'assistant', `needle ${C_RESTR}`, 0);        // defence in depth: stored text still withheld
  sess.run('claude', 's-other', null, 'ended', 'internal', 1, 10, 10);
  rec.run('claude', 's-other', 'o1', 1, 7, 'assistant', `needle ${C_OTHER}`, 0);
  sess.run('codex', 's-real', null, 'ended', 'open', 1, 10, 10);
  rec.run('codex', 's-real', 'z1', 1, 8, 'assistant', 'needle real', 0);
  // review I1: many withheld matches of one word (restricted project) to probe `truncated`
  for (let i = 0; i < 12; i++) rec.run('claude', 's-restr', `w${i}`, 10 + i, 20 + i, 'assistant', `${C_RESTR} filler`, 0);
  const deps: HistoryDeps = {
    db, decide: decide as HistoryDeps['decide'],
    redact: (t) => { let count = 0; const text = t.replace(/tok_[0-9a-f]{24}/g, () => { count++; return '[REDACTED:token]'; }); return { text, count }; },
    subject: (app, id) => SESSIONS[`${app}:${id}`] ?? null,
    toolOutput: () => `tool said ${C_TOOL} and ${TOKEN}`,
  };
  const d = testDeps();
  d.handlers.search_history = searchHistory(deps);
  d.handlers.get_session = getSession(deps);
  return d;
}

const asCodex = (cwd: string) => ({ peer: agentPeer('codex', cwd), caller: { surface: 'mcp' as const, client: 'codex' as const, sessionId: null, cwd } });
const run = (d: ReturnType<typeof setup>, fn: string, input: unknown, who = asCodex('/fake/open-proj')) =>
  invoke(fn, { input, caller: who.caller }, { peer: who.peer }, d);
const noCanary = (x: unknown) => { const s = JSON.stringify(x); for (const c of [C_TAINT, C_RESTR, C_OTHER, C_TOOL, TOKEN]) assert.ok(!s.includes(c), `leaked ${c.slice(0, 16)}`); };

test('search returns only content-decided hits, redacted, newest first, and audits each', async () => {
  const d = setup();
  const env = await run(d, 'search_history', { query: 'needle' });
  noCanary(env);
  const hits = (env.data as { hits: { sessionId: string; recordId: string; snippet: string }[] }).hits;
  assert.deepEqual(hits.map((h) => `${h.sessionId}/${h.recordId}`), ['s-taint/t1', 's-open/r2', 's-open/r1']);
  assert.match(hits[1].snippet, /\[REDACTED:token\]/);
  assert.equal(env.meta.caller.app, 'codex');
  assert.equal(env.meta.redactions, 1);
  const a = d.audit.records[0];
  assert.equal(a.kind, 'content-response');
  assert.equal(a.caller.app, 'codex');
  assert.deepEqual(a.items.map((i) => i.recordId), ['t1', 'r2', 'r1']);
  noCanary(a);
});

test('no oracle: a query matching only withheld records looks exactly like a query matching nothing', async () => {
  const d = setup();
  const withheld = await run(d, 'search_history', { query: C_RESTR });
  const nothing = await run(d, 'search_history', { query: 'zzzz-no-such-word' });
  assert.deepEqual(withheld, nothing);
  // review I1 probe: limit 1 (scan 5) with 13 withheld matches must not answer truncated:true
  const w1 = await run(d, 'search_history', { query: C_RESTR, limit: 1 });
  const n1 = await run(d, 'search_history', { query: 'zzzz-no-such-word', limit: 1 });
  assert.deepEqual(w1, n1);
  assert.equal((w1.data as { truncated: boolean }).truncated, false);
  assert.equal(withheld.meta.auditId, null);
  assert.equal(d.audit.records.length, 0);
});

test('unknown-agent caller sees only content every app may see (open-proj lacks cursor → nothing)', async () => {
  const d = setup();
  const env = await invoke('search_history', { input: { query: 'needle' }, caller: { surface: 'cli', client: null, sessionId: null, cwd: '/fake/open-proj' } }, undefined, d);
  assert.deepEqual((env.data as { hits: unknown[] }).hits, []);
});

test('FTS syntax in the query is inert', async () => {
  assert.equal(ftsQuery('a "b" OR c*'), '"a" """b""" "OR" "c*"');
  assert.equal(ftsQuery('   '), null);
  const d = setup();
  for (const q of ['needle" OR "x', 'NEAR(needle', '*', '"', 'needle AND']) {
    const env = await run(d, 'search_history', { query: q });
    noCanary(env);
  }
});

test('get_session: tainted records are metadata-only with text null; tool output only on request and redacted', async () => {
  const d = setup();
  const t = await run(d, 'get_session', { app: 'codex', sessionId: 's-taint' });
  noCanary(t);
  const recs = (t.data as { records: { recordId: string; text: string | null; decision: string; reason: string | null }[] }).records;
  assert.deepEqual(recs.map((r) => [r.recordId, r.decision, r.reason, r.text === null]),
    [['t1', 'content', null, false], ['t2', 'metadata-only', 'tainted-session', true]]);
  assert.equal((t.data as { session: { tainted: boolean } }).session.tainted, true);
  const o = await run(d, 'get_session', { app: 'codex', sessionId: 's-open' });
  const r3 = (o.data as { records: { recordId: string; text: string | null; decision: string }[] }).records.find((r) => r.recordId === 'r3')!;
  assert.deepEqual([r3.text, r3.decision], [null, 'metadata-only']);
  const a3 = d.audit.records.at(-1)!.items.find((i) => i.recordId === 'r3')!;
  assert.equal(a3.decision, 'metadata-only');                 // review Minor 4: audit what was returned
  const o2 = await run(d, 'get_session', { app: 'codex', sessionId: 's-open', toolOutput: true });
  const r3b = (o2.data as { records: { recordId: string; text: string | null }[] }).records.find((r) => r.recordId === 'r3')!;
  assert.match(r3b.text!, /\[REDACTED:token\]/);
  assert.ok(!r3b.text!.includes(TOKEN));
  // tool output content is the caller's own project's, not a canary leak; the canary check covers TOKEN only here
});

test('get_session: restricted → metadata only; cross-project, real store and unknown all answer not-found to an agent (review I5), denials audited', async () => {
  const d = setup();
  const r = await run(d, 'get_session', { app: 'claude', sessionId: 's-restr' }, asCodex('/fake/restricted-proj'));
  noCanary(r);
  assert.ok((r.data as { records: { text: unknown; reason: string }[] }).records.every((x) => x.text === null && x.reason === 'restricted-project'));
  const before = d.audit.records.length;
  const nf = (e: Error & { code: string }) => e.code === 'not-found' && e.message === 'not-found';
  await assert.rejects(run(d, 'get_session', { app: 'claude', sessionId: 's-other' }), nf);
  assert.equal(d.audit.records.length, before + 1);
  assert.equal(d.audit.records.at(-1)!.kind, 'denied');
  await assert.rejects(run(d, 'get_session', { app: 'codex', sessionId: 's-real' }), nf);
  assert.equal(d.audit.records.length, before + 2);
  await assert.rejects(run(d, 'get_session', { app: 'codex', sessionId: 'nope' }), nf);
});

test('get_session paging: limit, nextOffset, truncated', async () => {
  const d = setup();
  const p1 = (await run(d, 'get_session', { app: 'codex', sessionId: 's-open', limit: 2 })).data as { records: { recordId: string }[]; nextOffset: number; truncated: boolean };
  assert.deepEqual([p1.records.map((r) => r.recordId), p1.nextOffset, p1.truncated], [['r1', 'r2'], 2, true]);
  const p2 = (await run(d, 'get_session', { app: 'codex', sessionId: 's-open', fromOffset: 2, limit: 2 })).data as { records: { recordId: string }[]; truncated: boolean };
  assert.deepEqual([p2.records.map((r) => r.recordId), p2.truncated], [['r3'], false]);
});
