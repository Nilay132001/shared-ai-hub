import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FUNCTIONS, rpcMethodOf } from '../../../core/src/contracts/functions.ts';
import { createMcpSeen, functionRpcHandlers, invoke, TAKEOVER_INVARIANT, valuesAt } from '../../src/fn/invoke.ts';
import type { RpcConn } from '../../src/fn/invoke.ts';
import { agentPeer, conn, m3ctx, memoryAudit, SAMPLE_INPUT, testDeps } from './stub-handlers.ts';
import { validateAuditRecord } from '../../../core/src/security/audit.ts';
import { NO_PEER_CONTEXT } from '../../src/rpc.ts';

const CODEX_A = conn(agentPeer('codex', '/fake/A/sub'));
const call = (name: string, input: unknown, d = testDeps(), c: RpcConn | undefined = CODEX_A, caller?: unknown) =>
  invoke(name, caller === undefined ? { input } : { input, caller }, c, d);
const codeOf = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { code: string }).code; } };
const msgOf = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as Error).message; } };

test('every row answers a proven caller; every content row writes exactly one audit record', async () => {
  for (const r of FUNCTIONS) {
    const d = testDeps();
    const env = await call(r.name, SAMPLE_INPUT[r.name], d);
    assert.deepEqual([env.fn, env.fnVersion, env.meta.caller.app, env.meta.caller.proven], [r.name, 1, 'codex', true]);
    if (r.content) {
      assert.equal(d.audit.records.length, 1, r.name);
      const a = d.audit.records[0];
      assert.deepEqual([a.id, a.operation, a.kind, a.caller.app, a.note], [env.meta.auditId, r.name, 'content-response', 'codex', null]);
      assert.ok(validateAuditRecord(a).ok, `${r.name}: record accepted by M5 appendAudit`);
    } else {
      assert.equal(d.audit.records.length, 0, r.name);
      assert.equal(env.meta.auditId, null);
    }
  }
});

test('unknown-agent (no peer): reads allowed, every write row refused as policy-denied: identity-unproven (review I9, Minor 9)', async () => {
  for (const r of FUNCTIONS) {
    const d = testDeps();
    const m = await msgOf(call(r.name, SAMPLE_INPUT[r.name], d, conn(null)));
    if (r.writes) {
      assert.equal(m, 'policy-denied: identity-unproven', r.name);
      const a = d.audit.records[0];
      assert.deepEqual([a.kind, a.caller.app, a.note], ['denied', 'unknown-agent', 'identity-unproven']);   // M10-Q5 closed
      assert.ok(validateAuditRecord(a).ok, r.name);
    }
    else assert.equal(m, 'ok', r.name);
  }
});

test('review C2 probe: a claimed cwd in another project narrows to unknown-agent; worktree inputs of other projects → not-found', async () => {
  const d = testDeps();
  const env = await call('get_plan', {}, d, CODEX_A, { surface: 'mcp', client: 'codex', sessionId: null, cwd: '/fake/B' });
  assert.deepEqual([env.meta.caller.app, (env.data as { task: { project: unknown } }).task.project], ['unknown-agent', null]);
  const same = await call('get_plan', {}, d, CODEX_A, { surface: 'mcp', client: 'codex', sessionId: null, cwd: '/fake/A/other' });
  assert.deepEqual([same.meta.caller.app, (same.data as { task: { project: unknown } }).task.project], ['codex', '/fake/A']);
  for (const [fn, input] of [['timeline', { worktree: '/fake/B/w' }], ['worktree_status', { repo: '/fake/B' }], ['health_check', { worktree: '/fake/B' }],
    ['request_lease', { worktree: '/fake/B' }], ['takeover_task', { worktree: '/fake/B' }], ['task_status', { worktree: '/nowhere' }]] as const) {
    assert.equal(await msgOf(call(fn, input, testDeps())), 'not-found', fn);
  }
  assert.equal(await codeOf(call('timeline', { worktree: '/fake/A/w' })), 'ok');
});

test('review I2: a claimed cwd in no repo ($HOME, /) is ignored (no narrowing); a different non-null project still narrows', async () => {
  const d = testDeps();
  for (const cwd of ['/', '/Users']) {                 // stub projectOf: fewer than two segments = in no repo
    const env = await call('get_plan', {}, d, CODEX_A, { surface: 'mcp', client: 'codex', sessionId: null, cwd });
    assert.deepEqual([env.meta.caller.app, (env.data as { task: { project: unknown } }).task.project], ['codex', '/fake/A'], cwd);
  }
  const other = await call('get_plan', {}, d, CODEX_A, { surface: 'mcp', client: 'codex', sessionId: null, cwd: '/fake/B' });
  assert.equal(other.meta.caller.app, 'unknown-agent');
});

test('review M3: a write naming another session is refused as not-found AND leaves a denied record (session-mismatch)', async () => {
  for (const how of ['input', 'claim'] as const) {
    const d = testDeps({ sessionOf: () => 's-mine' });
    const p = how === 'input' ? call('request_lease', { sessionId: 's-other' }, d)
      : call('request_lease', {}, d, CODEX_A, { surface: 'mcp', client: 'codex', sessionId: 's-other', cwd: null });
    assert.equal(await msgOf(p), 'not-found', how);
    assert.deepEqual(d.audit.records.map((r) => [r.kind, r.operation, r.note]), [['denied', 'request_lease', 'session-mismatch']], how);
  }
});

test('re-review R4: the session is the one bound to the agent process; a sibling session of the same app → not-found', async () => {
  let asked: unknown = null;
  const d = testDeps({ sessionOf: (app, agent, project) => { asked = { app, agent, project }; return 's-mine'; } });
  assert.equal(await msgOf(call('request_lease', { sessionId: 's-other' }, d)), 'not-found');
  assert.equal(await msgOf(call('request_lease', {}, d, CODEX_A, { surface: 'mcp', client: 'codex', sessionId: 's-other', cwd: null })), 'not-found');
  assert.equal(await codeOf(call('request_lease', { sessionId: 's-mine' }, d)), 'ok');
  assert.deepEqual(asked, { app: 'codex', agent: { pid: 4241, startMs: 1000 }, project: '/fake/A' });
  let seen: string | null = 'x';
  d.handlers.request_lease = (ctx) => { seen = ctx.identity.sessionId; return { ok: true, data: { granted: false }, items: [], redactions: 0 }; };
  await call('request_lease', {}, d);
  assert.equal(seen, 's-mine');                                                    // bound, never claimed
  const amb = testDeps({ sessionOf: () => null });                               // no or ambiguous binding
  assert.equal(await msgOf(call('request_lease', { sessionId: 's-mine' }, amb)), 'not-found');
});

test('re-review R1: nested agents give unknown-agent (no releases, reads only), audited as identity-nested', async () => {
  const nested = conn({ ...agentPeer('codex', '/fake/A'), ancestors: [{ pid: 3, comm: 'claude', cwd: '/fake/A', startMs: 5 }, { pid: 2, comm: 'zsh', cwd: '/fake/A', startMs: 4 }, { pid: 1, comm: 'codex', cwd: '/fake/A', startMs: 1 }] });
  const d = testDeps();
  assert.equal(await msgOf(call('request_lease', {}, d, nested)), 'policy-denied: identity-unproven');
  assert.equal(d.audit.records[0].note, 'identity-nested');
  const env = await call('get_plan', {}, d, nested);
  assert.equal(env.meta.caller.app, 'unknown-agent');
});

test('invalid input: unknown key, wrong type, missing required, extra params key, bad caller → invalid-input with a pointer only', async () => {
  for (const [name, input] of [['search_history', { query: 'x', zz: 1 }], ['search_history', { query: 5 }], ['get_session', { app: 'codex' }],
    ['get_session', { app: 'gpt', sessionId: 's' }], ['explain_change', { path: '../etc/passwd' }]] as const) {
    assert.equal(await codeOf(call(name, input)), 'invalid-input', name);
  }
  assert.equal(await codeOf(invoke('timeline', { input: {}, extra: 1 }, CODEX_A, testDeps())), 'invalid-input');
  assert.equal(await codeOf(call('timeline', {}, testDeps(), CODEX_A, { surface: 'web' })), 'invalid-input');
});

test('disk read-only: writing functions → unavailable, reading functions still answer', async () => {
  const d = testDeps({ diskMode: () => 'read-only' });
  for (const r of FUNCTIONS) assert.equal(await codeOf(call(r.name, SAMPLE_INPUT[r.name], d)), r.writes ? 'unavailable' : 'ok', r.name);
});

test('whole-call denials are audited with the real reason but shown to agents as not-found (review I5); free-text reasons dropped', async () => {
  const d = testDeps();
  d.handlers.get_session = () => ({ ok: false, code: 'policy-denied', reason: 'cross-project-read-off',
    items: [{ app: 'codex', sessionId: 's-9', recordId: null, kind: 'metadata', decision: 'none', releaseId: null, redactions: 0 }] });
  assert.equal(await msgOf(call('get_session', { app: 'codex', sessionId: 's-9' }, d)), 'not-found');
  assert.deepEqual([d.audit.records.length, d.audit.records[0].kind, d.audit.records[0].items[0].decision], [1, 'denied', 'none']);
  d.handlers.get_session = () => ({ ok: false, code: 'gate-closed' });
  assert.equal(await msgOf(call('get_session', { app: 'codex', sessionId: 's-9' }, d)), 'not-found');
  d.handlers.get_plan = () => ({ ok: false, code: 'not-found', reason: '/Users/x/other-project/secret.ts' });
  assert.equal(await msgOf(call('get_plan', {}, d)), 'not-found');                    // review Minor 3
  d.handlers.get_plan = () => ({ ok: false, code: 'not-found', reason: 'task' });
  assert.equal(await msgOf(call('get_plan', {}, d)), 'not-found: task');
});

test('audit failure drops the content: audit-failed, nothing returned', async () => {
  const d = testDeps({ audit: memoryAudit(true) });
  assert.equal(await codeOf(call('search_history', { query: 'x' }, d)), 'audit-failed');
  assert.equal(await codeOf(call('takeover_task', {}, d)), 'audit-failed');           // M9 audits through ctx.audit
  assert.equal(await codeOf(call('worktree_status', {}, d)), 'ok');
});

test('review I2: a lying handler (content in a content field, no content item) → internal + output-invalid audit, per content row', async () => {
  const lies: Record<string, unknown> = {
    verify_context: { v: 1, freshness: {}, health: {}, verifiedWritten: false, blockedBy: [], briefingDelta: { text: 'SECRET', bytes: 6, refs: [] } },
    search_history: { v: 1, truncated: false, hits: [{ app: 'codex', sessionId: 's-1', recordId: 'r', offset: 1, at: 1, atSource: 'fallback', kind: 'assistant', snippet: 'SECRET' }] },
    get_session: { v: 1, nextOffset: 0, truncated: false, session: { app: 'codex', sessionId: 's-1', state: 'ended', worktree: null, branch: null, firstSeenAt: 1,
      lastActivityAt: 1, endedAt: null, access: 'open', tainted: false, isolation: 'x' }, records: [{ recordId: 'r', offset: 1, at: 1, atSource: 'fallback', kind: 'user', text: 'SECRET', decision: 'content', reason: null }] },
    get_plan: { v: 1, task: {}, plan: { steps: [{ text: 'SECRET' }] } },
    explain_change: { v: 1, path: 'a', truncated: false, changes: [{ at: 1, change: 'modified', source: {}, confidence: 'none', revertOf: null, conflict: null, snapshot: null, diff: 'SECRET', decision: 'content', reason: null }] },
    timeline: { v: 1, nextCursor: null, truncated: false, entries: [{ at: 1, atSource: 'recorded', app: 'claude', sessionId: 's-2', kind: 'x', tool: null, paths: [], summary: 'SECRET', decision: 'content', reason: null }] },
    task_status: { v: 1, task: {}, items: [{ text: 'SECRET' }], lease: null, counts: { done: 0, probablyDone: 0, uncertain: 0, remaining: 0 } },
  };
  for (const [fn, data] of Object.entries(lies)) {
    const d2 = testDeps();
    (d2.handlers as Record<string, unknown>)[fn] = () => ({ ok: true, data, items: [], redactions: 0 });
    assert.equal(await codeOf(call(fn, SAMPLE_INPUT[fn as keyof typeof SAMPLE_INPUT], d2)), 'internal', fn);
    assert.equal(d2.audit.records.at(-1)!.note, 'output-invalid', fn);
  }
  // content row with no items and no content still gets an audit record (only search with 0 hits is exempt)
  const d3 = testDeps();
  d3.handlers.task_status = () => ({ ok: true, data: { v: 1, task: {}, items: [], lease: null, counts: { done: 0, probablyDone: 0, uncertain: 0, remaining: 0 } }, items: [], redactions: 0 });
  const env = await call('task_status', {}, d3);
  assert.ok(env.meta.auditId);
  assert.equal(d3.audit.records[0].kind, 'denied');
});

test('review I3: the takeover is audited exactly once (by M9 via ctx.audit); a fake auditedAs or a silent ctx.audit → internal', async () => {
  const d = testDeps();
  const env = await call('takeover_task', {}, d);
  assert.equal(d.audit.records.length, 1);
  assert.equal(env.meta.auditId, (env.data as { auditId: string }).auditId);
  const d2 = testDeps();
  d2.handlers.takeover_task = async (c, i) => { const r = await testDeps().handlers.takeover_task!(c, i); return r.ok ? { ...r, auditedAs: '01JZFAKE00000000000000000' } : r; };
  assert.equal(await codeOf(call('takeover_task', {}, d2)), 'internal');
  const d3 = testDeps();
  d3.handlers.takeover_task = async (c, i) => { const r = await testDeps().handlers.takeover_task!(c, i); if (r.ok) delete r.auditedAs; return r; };
  assert.equal(await codeOf(call('takeover_task', {}, d3)), 'internal');
});

test('review M1: an owner record written during the call by ANOTHER caller cannot be cited in auditedAs → internal', async () => {
  const d = testDeps();
  const ok = await call('takeover_task', {}, d);
  const mine = d.audit.records[0];
  assert.equal(ok.meta.auditId, mine.id);
  const cases = [[mine.caller, 'ok'], [{ ...mine.caller, app: 'claude' }, 'internal'], [{ ...mine.caller, sessionId: 'someone-else' }, 'internal'],
    [{ ...mine.caller, surface: mine.caller.surface === 'cli' ? 'mcp' : 'cli' }, 'internal']] as const;
  for (const [caller, want] of cases) {
    const d2 = testDeps();
    const OTHER = '01JM1QTHER0000000000000000';
    // an owner that audits itself (M9 style: not through ctx.audit) and names a record in auditedAs
    d2.handlers.takeover_task = async (c, i) => {
      const r = await testDeps().handlers.takeover_task!({ ...c, audit: () => 'unused' }, i);
      d2.audit.append({ ...mine, id: OTHER, at: d2.now(), caller } as typeof mine);
      return r.ok ? { ...r, auditedAs: OTHER } : r;
    };
    assert.equal(await codeOf(call('takeover_task', {}, d2)), want, JSON.stringify(caller));
  }
});

test('output schema and invariants: a bad output → internal + output-invalid; strict non-content rows reject extra keys (Minor 2)', async () => {
  const d = testDeps();
  d.handlers.timeline = () => ({ ok: true, data: { v: 1, entries: 'nope' }, items: [], redactions: 0 });
  assert.equal(await codeOf(call('timeline', {}, d)), 'internal');
  assert.equal(d.audit.records.at(-1)!.note, 'output-invalid');
  d.handlers.worktree_status = () => ({ ok: true, data: { v: 1, worktrees: [], extra: 'ANY CONTENT' }, items: [], redactions: 0 });
  assert.equal(await codeOf(call('worktree_status', {}, d)), 'internal');
  const d2 = testDeps({ invariants: { takeover_task: TAKEOVER_INVARIANT } });
  d2.handlers.takeover_task = async (c, i) => {
    const r = await testDeps().handlers.takeover_task!(c, i);
    if (r.ok) Object.assign(r.data as object, { handoff: 'complete', status: 'degraded' });
    return r;
  };
  assert.equal(await codeOf(call('takeover_task', {}, d2)), 'internal');
});

test('handler exceptions never leak detail; missing handler → unavailable: not-implemented', async () => {
  const d = testDeps();
  const canary = ['LAB', 'CANARY', Math.random().toString(36).slice(2)].join('_');
  d.handlers.get_plan = () => { throw new Error('secret detail ' + canary); };
  assert.equal(await msgOf(call('get_plan', {}, d)), 'internal error');
  delete d.handlers.timeline;
  assert.equal(await msgOf(call('timeline', {}, d)), 'unavailable: not-implemented');
});

test('review I8: fn.mcpHello only from a proven aihub-mcp peer of the same app with its own pid; strict params', async () => {
  const d = testDeps();
  const seen = createMcpSeen(() => 5);
  const peer = agentPeer('cursor', '/fake/A', { pid: 77 });
  assert.equal(await codeOf((async () => seen.hello({ client: 'cursor', pid: 77, protocolVersion: 'x' }, undefined, d))()), 'policy-denied');
  assert.equal(await codeOf((async () => seen.hello({ client: 'cursor', pid: 1, protocolVersion: 'x' }, conn(peer), d))()), 'policy-denied');
  assert.equal(await codeOf((async () => seen.hello({ client: 'codex', pid: 77, protocolVersion: 'x' }, conn(peer), d))()), 'policy-denied');
  assert.equal(await codeOf((async () => seen.hello({ client: 'cursor', pid: 77, protocolVersion: 'x' }, conn({ ...peer, command: 'node evil.js' }), d))()), 'policy-denied');
  assert.equal(await codeOf((async () => seen.hello({ client: 'cursor', pid: 77, protocolVersion: 'x', extra: 1 }, conn(peer), d))()), 'invalid-input');
  assert.equal(seen.lastHello('cursor'), null);
  assert.deepEqual(seen.hello({ client: 'cursor', pid: 77, protocolVersion: 'x' }, conn(peer), d), { ok: true });
  assert.equal(seen.lastHello('cursor'), 5);
});

test('review I8: via.mcpPid comes from the peer, never from a claimed surface', async () => {
  let seenVia: number | null = -1;
  const d = testDeps();
  d.handlers.health_check = (ctx) => { seenVia = ctx.via.mcpPid; return testDeps().handlers.health_check!(ctx, {}); };
  await call('health_check', {}, d, conn(agentPeer('codex', '/fake/A', { command: 'node /x/agent-shell.js' })), { surface: 'mcp', client: 'codex', sessionId: null, cwd: null });
  assert.equal(seenVia, null);
  await call('health_check', {}, d, conn(agentPeer('codex', '/fake/A', { pid: 9 })));
  assert.equal(seenVia, 9);
});

test('method map = fn.<camelVerb> for the 13 rows + fn.mcpHello; valuesAt walks pointers', () => {
  const handlers = functionRpcHandlers(testDeps(), createMcpSeen(() => 1));
  assert.deepEqual(Object.keys(handlers).sort(), [...FUNCTIONS.map((r) => rpcMethodOf(r.name)), 'fn.mcpHello'].sort());
  assert.equal(rpcMethodOf('search_history'), 'fn.searchHistory');
  for (const m of Object.keys(handlers)) assert.match(m, /^fn\.[a-z][a-zA-Z0-9-]*$/);          // m3 v4 verb rule
  assert.deepEqual(valuesAt({ a: [{ b: 1 }, { b: null }, {}] }, '/a/*/b'), [1, null]);
});

test('fn.* methods take M3 v6 (params, ctx): ctx.peer credentials resolve to the peer; foreign uid or no ctx → unknown-agent', async () => {
  const handlers = functionRpcHandlers(testDeps(), createMcpSeen(() => 1));
  const call2 = (ctx?: unknown) => (handlers['fn.getPlan'] as (p: unknown, c?: unknown) => Promise<{ meta: { caller: { app: string } } }>)({ input: {} }, ctx);
  assert.equal((await call2(m3ctx(agentPeer('codex', '/fake/A', { pid: 515 })))).meta.caller.app, 'codex');
  assert.equal((await call2(m3ctx(agentPeer('codex', '/fake/A', { pid: 516 }), 12345))).meta.caller.app, 'unknown-agent');
  assert.equal((await call2(NO_PEER_CONTEXT)).meta.caller.app, 'unknown-agent');
  // pid reuse: same pid, another pidversion → the reader does not know it → unknown-agent
  const first = m3ctx(agentPeer('codex', '/fake/A', { pid: 517 }));
  assert.equal((await call2({ ...first, peer: { ...first.peer!, pidversion: 8, identity: '517@v8' } })).meta.caller.app, 'unknown-agent');
});

test('re-review N4: fn.mcpHello over the m3 v6 ctx — argv-spoofing peer of ANOTHER app refused; a same-app argv spoof is the documented R8 limit', async () => {
  const seen = createMcpSeen(() => 9);
  const handlers = functionRpcHandlers(testDeps(), seen);
  const hello = handlers['fn.mcpHello'] as (p: unknown, c?: unknown) => unknown;
  const codeOf2 = async (f: () => unknown) => { try { await f(); return 'ok'; } catch (e) { return (e as { code: string }).code; } };
  const spoof = agentPeer('codex', '/fake/A', { pid: 801, command: 'node -e x /tmp/aihub-mcp' });
  assert.equal(await codeOf2(() => hello({ client: 'claude', pid: 801, protocolVersion: 'x' }, m3ctx(spoof))), 'policy-denied');
  assert.equal(await codeOf2(() => hello({ client: 'codex', pid: 801, protocolVersion: 'x' }, m3ctx(spoof, 54321))), 'policy-denied');
  assert.equal(await codeOf2(() => hello({ client: 'codex', pid: 801, protocolVersion: 'x' }, m3ctx(spoof))), 'ok');   // R8: same app, argv only
  assert.equal(seen.lastHello('claude'), null);
  assert.equal(seen.lastHello('codex'), 9);
});
