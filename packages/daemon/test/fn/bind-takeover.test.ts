import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpConnectivityCheck } from '../../../core/src/contracts/mcp-health.ts';
import { invoke } from '../../src/fn/invoke.ts';
import { takeoverHandlers, toM9Context } from '../../src/fn/bind-takeover.ts';
import type { TakeoverFns } from '../../src/fn/bind-takeover.ts';
import { agentPeer, conn, healthReport, testDeps } from './stub-handlers.ts';

const health = healthReport('codex', mcpConnectivityCheck({ target: 'codex', caller: { app: 'codex', proven: true, surface: 'mcp' },
  viaMcpPid: null, lastHello: null, registered: false, now: 1 }), 1);
const codeOf = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { code: string }).code; } };
const OWN = '01JM9AAAAAAAAAAAAAAAAAAAAA';
const CODEX = conn(agentPeer('codex', '/fake/A'));

function bind(d: ReturnType<typeof testDeps>, o: { throwCode?: string; audit?: boolean } = {}) {
  const seen: unknown[] = [];
  const fail = () => { if (o.throwCode) throw Object.assign(new Error('m9'), { code: o.throwCode }); };
  const fns = {
    takeover_task: async (_i: Record<string, unknown>, c: unknown) => {
      seen.push(c); fail();
      if (o.audit !== false) d.audit.append({ v: 1, id: OWN, at: d.now(), kind: 'content-response', caller: { surface: 'mcp', app: 'codex', sessionId: 's-1' },
        operation: 'takeover_task', items: [], bytes: 4, note: null });
      return { v: 1, status: 'complete', handoff: 'complete', refusedBecause: null, health, freshness: null, recovery: null,
        briefing: { text: 'Task', bytes: 4, sections: [], refs: [], truncated: false }, lease: null, snapshot: { pinned: null, error: null },
        editGate: { verifiedWritten: true, enforcement: 'off', blockedBy: [] }, isolation: 'not-restricted',
        handoffId: '01JM9BBBBBBBBBBBBBBBBBBBBB', auditId: o.audit === false ? null : OWN };
    },
    verify_context: async (_i: Record<string, unknown>, c: unknown) => { seen.push(c); fail();
      return { v: 1, freshness: null, health, verifiedWritten: false, blockedBy: [], briefingDelta: { text: 'Since: 0 changes', bytes: 16, refs: [] }, error: null }; },
    health_check: async (_i: Record<string, unknown>, c: unknown) => { seen.push(c); fail(); return health; },
  } as unknown as TakeoverFns;
  Object.assign(d.handlers, takeoverHandlers(fns));
  return seen;
}

test('M9 rows get the DERIVED identity; proven passes through (M9 review M2); unknown-agent stays unproven', async () => {
  const d = testDeps();
  const seen = bind(d);
  await invoke('health_check', { input: {} }, CODEX, d);
  assert.deepEqual(seen[0], { identity: { app: 'codex', proven: true, sessionId: 's-1', cwd: '/fake/A', mismatch: false },
    callerProjectRoot: '/fake/A', surface: 'mcp' });   // D24: surface derived from the peer command (aihub-mcp)
  await invoke('health_check', { input: {} }, conn(null), d);
  assert.deepEqual((seen[1] as { identity: { app: string; proven: boolean } }).identity, { app: 'unknown-agent', proven: false, sessionId: null, cwd: null, mismatch: false });
  assert.equal(toM9Context(undefined, undefined).identity.app, 'unknown-agent');
});

test('takeover_task: M9 own record is the one audit; no M9 record → audit-failed; M9 errors map to function codes', async () => {
  const d = testDeps();
  bind(d);
  const env = await invoke('takeover_task', { input: {} }, CODEX, d);
  assert.deepEqual([env.meta.auditId, d.audit.records.length], [OWN, 1]);
  const d2 = testDeps();
  bind(d2, { audit: false });
  assert.equal(await codeOf(invoke('takeover_task', { input: {} }, CODEX, d2)), 'audit-failed');
  for (const [m9, code] of [['worktree-unknown', 'not-found'], ['identity-mismatch', 'not-found'], ['invalid-input', 'invalid-input']] as const) {
    const d3 = testDeps();
    bind(d3, { throwCode: m9 });
    assert.equal(await codeOf(invoke('takeover_task', { input: {} }, CODEX, d3)), code, m9);
  }
});

test('verify_context: M10 writes exactly one response record (D10)', async () => {
  const d = testDeps();
  bind(d);
  const env = await invoke('verify_context', { input: {} }, CODEX, d);
  assert.equal(d.audit.records.length, 1);
  assert.deepEqual([d.audit.records[0].operation, d.audit.records[0].kind, env.meta.auditId], ['verify_context', 'content-response', d.audit.records[0].id]);
});
