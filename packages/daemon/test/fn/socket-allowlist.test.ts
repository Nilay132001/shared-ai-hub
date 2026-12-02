// Contract §5a (review C3; coordinator ruling in fix round 2): the daemon socket serves only the allowlist; the
// component methods of COMPONENT_METHODS are wrapped by M10 (identity, caller project, output check, gate). Uses M3's
// real `registerComponentRpc` (v4 text) and `listenRpc`; a component that registers anything else stops the start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMPONENT_METHODS, FORBIDDEN_SOCKET_METHODS, FUNCTIONS, NEVER_EXPOSED, rpcMethodOf, SOCKET_ALLOWLIST } from '../../../core/src/contracts/functions.ts';
import { registerComponentRpc, startDaemon } from '../../src/daemon.ts';
import type { DaemonComponent } from '../../src/daemon.ts';
import { listenRpc, NO_PEER_CONTEXT } from '../../src/rpc.ts';
import type { RpcHandler } from '../../src/rpc.ts';
import { rpcCall } from '../../src/client.ts';
import { createMcpSeen, fnComponent } from '../../src/fn/invoke.ts';
import { assertHandlerSet, CLOSED_GATES, guardComponents, outputInProject, SocketAllowlistError, wrapComponentMethod } from '../../src/fn/socket-allowlist.ts';
import { agentPeer, m3ctx, peerCred, testDeps, twoSegmentProject } from './stub-handlers.ts';

type Fn = (p: Record<string, unknown>, ctx?: unknown, caller?: unknown) => unknown;
const comp = (name: string, methods: Record<string, Fn> | string[]): DaemonComponent =>
  ({ name, start() {}, stop() {}, status: () => ({}),
     rpc: Array.isArray(methods) ? Object.fromEntries(methods.map((m) => [m, () => ({ ok: true })])) : methods as Record<string, RpcHandler> });
const codeOf = async (p: unknown) => { try { await p; return 'ok'; } catch (e) { return (e as { code: string }).code; } };
const deps = testDeps();
const M6_V4 = ['snapshots.capture', 'snapshots.list', 'snapshots.report', 'snapshots.sync'];

test('review I1: drift.check is session-scoped — a session of project B asked from A answers exactly like a nonexistent one', async () => {
  const d = { ...testDeps(), sessionProjectOf: (_a: string, s: string) => (s === 's-A' ? twoSegmentProject('/fake/A') : s === 's-B' ? twoSegmentProject('/fake/B') : null) };
  const w = wrapComponentMethod('drift.check', COMPONENT_METHODS['drift.check'], async () => ({ restricted: true }), d, CLOSED_GATES);
  const ctx = m3ctx(agentPeer('codex', '/fake/A'));
  const answer = async (s: string) => { try { return JSON.stringify(await w({ app: 'codex', sessionId: s }, ctx)); }
    catch (e) { return `${(e as { code: string }).code}:${(e as Error).message}`; } };
  assert.deepEqual([await answer('s-A'), await answer('s-B'), await answer('nope')], ['{"restricted":true}', 'not-found:not-found', 'not-found:not-found']);
  assert.throws(() => wrapComponentMethod('x.y', undefined, async () => ({}), d, CLOSED_GATES), SocketAllowlistError);   // review M-f
});

test('allowlist = ping, status, 13 fn methods, fn.mcpHello, and the 5 wrapped component methods (m6 v4 + m9 v2 start)', () => {
  assert.deepEqual([...SOCKET_ALLOWLIST].sort(),
    ['ping', 'status', 'whoami', ...FUNCTIONS.map((r) => rpcMethodOf(r.name)), 'fn.mcpHello', ...Object.keys(COMPONENT_METHODS)].sort());
  for (const m of [...FORBIDDEN_SOCKET_METHODS, ...NEVER_EXPOSED]) assert.equal(SOCKET_ALLOWLIST.has(m), false, m);
  // re-review R3: the components m6 v4 and m9 v2 publish now pass the guard
  assert.doesNotThrow(() => guardComponents([comp('snapshots', M6_V4), comp('takeover', ['takeover.healthCheck']), comp('drift', ['drift.check'])], deps));
});

test('guardComponents refuses every forbidden method, fn.* outside fn, non-fn names inside fn', () => {
  const fn = fnComponent(deps, createMcpSeen(() => 1)) as unknown as DaemonComponent;
  for (const m of FORBIDDEN_SOCKET_METHODS) {
    const owner = m.includes('.') ? m.split('.')[0] : 'legacy';
    assert.throws(() => guardComponents([fn, comp(owner, [m])], deps), SocketAllowlistError, m);
  }
  assert.throws(() => guardComponents([comp('evil', ['fn.searchHistory'])], deps), SocketAllowlistError);
  assert.throws(() => guardComponents([comp('fn', ['snapshots.list'])], deps), SocketAllowlistError);
});

test('wrapped reads: identity from the peer, caller project only, inputs and outputs re-checked', async () => {
  let got: unknown = null;
  const [snap] = guardComponents([comp('snapshots', {
    'snapshots.list': (p, _c, caller) => { got = caller; return { snapshots: [{ id: 'x', worktree: (p.worktree as string) ?? '/fake/A/w' }] }; },
    'snapshots.report': (p) => ({ id: p.id, worktree: p.id === 'leak' ? '/fake/B/w' : '/fake/A/w' }),
  })], deps);
  const list = snap.rpc!['snapshots.list'] as Fn;
  const report = snap.rpc!['snapshots.report'] as Fn;
  const A = m3ctx(agentPeer('codex', '/fake/A', { pid: 601 }));
  assert.deepEqual(await list({}, A), { snapshots: [{ id: 'x', worktree: '/fake/A/w' }] });
  assert.deepEqual([(got as { identity: { app: string } }).identity.app, (got as { callerProject: string }).callerProject], ['codex', '/fake/A']);
  assert.equal(await codeOf(list({ worktree: '/fake/B/w' }, A)), 'not-found');               // other project input
  assert.equal(await codeOf(list({ repoId: '/fake/B' }, A)), 'not-found');
  assert.equal(await codeOf(list({}, NO_PEER_CONTEXT)), 'not-found');                                // no peer → no project
  assert.equal(await codeOf(report({ id: 'ok' }, A)), 'ok');
  assert.equal(await codeOf(report({ id: 'leak' }, A)), 'internal');                           // output of another project
  assert.equal(outputInProject({ a: [{ repoId: '/fake/A' }] }, '/fake/A', twoSegmentProject), true);
  // re-review N2: other location keys and any absolute path string are checked too
  for (const leak of [{ repo: '/fake/B' }, { paths: ['/fake/B/x.ts'] }, { project: '/fake/B' }, { note: '/fake/B/secret' }, { nested: { root: '/fake/B' } }]) {
    assert.equal(outputInProject(leak, '/fake/A', twoSegmentProject), false, JSON.stringify(leak));
  }
  assert.equal(outputInProject({ paths: ['src/a.ts'], label: 'x' }, '/fake/A', twoSegmentProject), true);
});

test('takeover.healthCheck is a wrapped read; snapshots.capture needs a proven caller (R9); snapshots.sync refused until its gate', async () => {
  const [tk, sn] = guardComponents([comp('takeover', { 'takeover.healthCheck': () => ({ v: 1 }) }),
    comp('snapshots', { 'snapshots.capture': () => ({ id: 'c' }), 'snapshots.sync': () => ({ snapshot: 's' }) })], deps);
  const A = m3ctx(agentPeer('codex', '/fake/A', { pid: 602 }));
  assert.equal(await codeOf((tk.rpc!['takeover.healthCheck'] as Fn)({ worktreePath: '/fake/A/w' }, A)), 'ok');
  assert.equal(await codeOf((tk.rpc!['takeover.healthCheck'] as Fn)({ worktreePath: '/fake/B/w' }, A)), 'not-found');
  assert.equal(await codeOf((sn.rpc!['snapshots.capture'] as Fn)({ worktreePath: '/fake/A/w' }, A)), 'ok');
  assert.equal(await codeOf((sn.rpc!['snapshots.capture'] as Fn)({ worktreePath: '/fake/A/w' }, NO_PEER_CONTEXT)), 'policy-denied');
  for (const ctx of [A, NO_PEER_CONTEXT, m3ctx({ ...agentPeer('codex', '/fake/A', { pid: 603 }), exe: '/hub/bin/aihub-hook' })]) {
    assert.equal(await codeOf((sn.rpc!['snapshots.sync'] as Fn)({ worktreePath: '/fake/A/w' }, ctx)), 'policy-denied');
  }
  const [open] = guardComponents([comp('snapshots', { 'snapshots.sync': () => ({ snapshot: 's' }) })], deps, { open: (g) => g === 'risky-snapshot-then-allow' });
  assert.equal(await codeOf((open.rpc!['snapshots.sync'] as Fn)({ worktreePath: '/fake/A/w' }, A)), 'policy-denied');          // not the hook binary
  assert.equal(await codeOf((open.rpc!['snapshots.sync'] as Fn)({ worktreePath: '/fake/A/w' },
    m3ctx({ ...agentPeer('codex', '/fake/A', { pid: 604 }), exe: '/hub/bin/aihub-hook' }))), 'ok');
});

test('over M3 registration and the socket: method set = allowlist; human-only probes unknown-method; no peer → unauthenticated (m3 v7)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm10a-'));
  const handlers: Record<string, RpcHandler> = { ping: () => ({ pong: true }), status: () => ({}), whoami: () => ({}) };   // m3 built-ins
  const components = guardComponents([fnComponent(deps, createMcpSeen(() => 1)) as unknown as DaemonComponent,
    comp('snapshots', M6_V4), comp('takeover', ['takeover.healthCheck']), comp('drift', ['drift.check'])], deps);
  registerComponentRpc(components, handlers, () => true);
  assertHandlerSet(handlers);
  assert.deepEqual(Object.keys(handlers).sort(), [...SOCKET_ALLOWLIST].sort());
  registerComponentRpc([comp('extra', ['extra.thing'])], handlers, () => true);
  assert.throws(() => assertHandlerSet(handlers), SocketAllowlistError);
  delete handlers['extra.thing'];
  // (a) no kernel credentials: M3's registerComponentRpc refuses every component call before M10 runs
  const a = join(dir, 'a', 'aihubd.sock');
  const anon = await listenRpc(a, join(dir, 'a'), handlers, null);
  try {
    for (const m of [...FORBIDDEN_SOCKET_METHODS, ...NEVER_EXPOSED, 'search_history', 'takeover_task']) {
      assert.equal(await codeOf(rpcCall(a, m, {})), 'unknown-method', m);
    }
    assert.equal(await codeOf(rpcCall(a, 'fn.searchHistory', { input: { query: 'x' } })), 'unauthenticated');
  } finally { await anon.close(); }
  // (b) kernel credentials the PeerInfo reader cannot resolve (the default) → unknown-agent: reads only, no project
  const unknownCred = peerCred(agentPeer('codex', '/fake/A', { pid: 999_001 }));     // never registered via m3ctx
  const b = join(dir, 'b', 'aihubd.sock');
  const known = await listenRpc(b, join(dir, 'b'), handlers, () => unknownCred);
  try {
    assert.equal(await codeOf(rpcCall(b, 'fn.searchHistory', { input: { query: 'x' } })), 'ok');
    assert.equal(await codeOf(rpcCall(b, 'fn.requestLease', { input: {} })), 'policy-denied');
    assert.equal(await codeOf(rpcCall(b, 'snapshots.list', {})), 'not-found');
    assert.equal(await codeOf(rpcCall(b, 'snapshots.sync', {})), 'policy-denied');
  } finally { await known.close(); }
});

test('startDaemon refuses a component outside the allowlist (guard in the factory) and an unguarded method (onRegistered)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'm10d-'));
  await assert.rejects(startDaemon({ home, peerReader: null,
    components: () => guardComponents([comp('snapshots', ['snapshots.restoreApply'])] as DaemonComponent[], deps) }), SocketAllowlistError);
  const home2 = mkdtempSync(join(tmpdir(), 'm10d-'));
  await assert.rejects(startDaemon({ home: home2, peerReader: null, components: () => [comp('extra', ['extra.thing'])],
    onRegistered: assertHandlerSet }), SocketAllowlistError);
});
