// CLI / MCP / RPC parity (plan 10.4, 10.5): one stub daemon on a real socket; every function is called through the
// raw RPC, through `cliMain` and through a spawned `aihub-mcp --client codex` speaking MCP over stdio. The `data` of
// the three responses must be identical for the SAME derived identity (the stub output depends on it); health is
// identical through MCP and CLI, and a registered app without a hello → degraded.
// The socket is M3's real `listenRpc` with a test peer reader (kernel credentials of the aihub-mcp child); the peer
// resolver stands in for the gated PeerInfo reader. The transport is the approved MCP SDK (Task 11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FUNCTIONS } from '../../core/src/contracts/functions.ts';
import { listenRpc } from '../../daemon/src/rpc.ts';
import type { RpcHandler } from '../../daemon/src/rpc.ts';
import { rpcCall } from '../../daemon/src/client.ts';
import { createMcpSeen, functionRpcHandlers } from '../../daemon/src/fn/invoke.ts';
import type { PeerCred } from '../../daemon/src/peercred.ts';
import { agentPeer, m3ctx, SAMPLE_ARGV, SAMPLE_INPUT, stubHandlers, testDeps } from '../../daemon/test/fn/stub-handlers.ts';
import { cliMain } from '../../cli/src/fn-cli.ts';

const MCP_MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const NOW = 1700000000000;
/** The takeover result carries its own (per-call) audit id, and the mcp-connectivity evidence names how the check was
 *  proven (`call via aihub-mcp pid N` on the MCP leg, the last `mcp_hello` on the others; status equal); everything
 *  else must be identical. */
const MCP_EVIDENCE = /^(call via aihub-mcp pid \d+|mcp_hello from aihub-mcp \(\w+\) \d+ ms ago)$/;
const norm = (d: unknown): unknown => JSON.parse(JSON.stringify(d), (k, v) =>
  (k === 'auditId' && v !== null ? '<per-call>' : k === 'evidence' && typeof v === 'string' && MCP_EVIDENCE.test(v) ? '<mcp-evidence>' : v));


function mcpClient(home: string, fakeHome: string) {
  const child = spawn(process.execPath, [MCP_MAIN, '--client', 'codex'], { cwd: home, env: { ...process.env, AIHUB_HOME: home, HOME: fakeHome }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiters = new Map<number, (v: unknown) => void>();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c: string) => {
    buf += c;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl)) as { id: number };
      buf = buf.slice(nl + 1);
      waiters.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const request = (method: string, params: unknown) => new Promise<any>((resolve) => {
    const n = ++id;
    waiters.set(n, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  const notify = (method: string) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  const close = () => new Promise<number | null>((r) => { child.on('close', r); child.stdin.end(); });
  return { pid: child.pid!, request, notify, close };
}

test('parity: every function gives identical data through RPC, CLI and MCP for one identity; health identical; no hello → degraded', async () => {
  const home = mkdtempSync(join(tmpdir(), 'm10p-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'm10h-'));
  const run = join(home, 'run');
  const sock = join(run, 'aihubd.sock');
  const seen = createMcpSeen(() => NOW);
  const deps = testDeps({ handlers: stubHandlers({ lastHello: seen.lastHello, registered: true }), now: () => NOW });
  let mcpPid = -1;
  // review I3: the surface is derived from the peer command, so raw/CLI legs connect as an aihub CLI peer of the same
  // codex agent and the MCP leg as the aihub-mcp child. Calls are sequential; `leg` picks the credentials.
  let leg: 'mcp' | 'cli' = 'mcp';
  const cliPeer = () => m3ctx(agentPeer('codex', home, { pid: process.pid, command: 'node /hub/packages/cli/src/main.ts' })).peer as PeerCred;
  const handlers: Record<string, RpcHandler> = { ...functionRpcHandlers(deps, seen), ping: () => ({ pong: true }) };
  const server = await listenRpc(sock, run, handlers, () => (leg === 'cli' ? cliPeer() : m3ctx(agentPeer('codex', home, { pid: mcpPid })).peer as PeerCred));
  const mcp = mcpClient(home, fakeHome);
  mcpPid = mcp.pid;
  try {
    const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'parity-test', version: '0' } });
    assert.equal(init.result.serverInfo.name, 'aihub');
    mcp.notify('notifications/initialized');
    const listed = await mcp.request('tools/list', {});
    assert.deepEqual(listed.result.tools.map((t: { name: string }) => t.name), FUNCTIONS.map((r) => r.name));
    for (let i = 0; i < 50 && seen.lastHello('codex') === null; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(seen.lastHello('codex'), NOW, 'aihub-mcp sent fn.mcpHello at start and it was accepted (proven peer)');

    const cliEnv = (out: string[]) => ({ cwd: home, now: () => NOW, out: (s: string) => out.push(s), err: () => {},
      call: (m: string, p: Record<string, unknown>) => rpcCall(sock, m, p) });
    for (const r of FUNCTIONS) {
      leg = 'cli';
      const direct = await rpcCall(sock, `fn.${r.name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())}`,
        { input: SAMPLE_INPUT[r.name], caller: { surface: 'cli', client: null, sessionId: null, cwd: home } }) as { data: unknown; meta: { caller: { app: string } } };
      assert.equal(direct.meta.caller.app, 'codex');
      const out: string[] = [];
      assert.equal(await cliMain([...SAMPLE_ARGV[r.name], '--json'], cliEnv(out)), 0, `${r.name} cli exit`);
      const viaCli = JSON.parse(out[0]) as { data: unknown };
      leg = 'mcp';
      const viaMcp = (await mcp.request('tools/call', { name: r.name, arguments: SAMPLE_INPUT[r.name] })).result;
      assert.equal(viaMcp.isError, false, r.name);
      assert.deepEqual(norm(viaCli.data), norm(direct.data), `${r.name}: cli vs rpc`);
      assert.deepEqual(norm(viaMcp.structuredContent.data), norm(direct.data), `${r.name}: mcp vs rpc`);
    }
    const plan = (await mcp.request('tools/call', { name: 'get_plan', arguments: {} })).result.structuredContent.data;
    assert.equal(plan.task.caller, 'codex');                                 // identity-dependent stub output
    // 10.5: cursor has an MCP registration but never said hello → mcp-connectivity failed → degraded, same via both
    const out: string[] = [];
    leg = 'cli';
    assert.equal(await cliMain(['health', '--app', 'cursor', '--json'], cliEnv(out)), 20);
    leg = 'mcp';
    const viaMcp = (await mcp.request('tools/call', { name: 'health_check', arguments: { app: 'cursor' } })).result;
    const cliRep = JSON.parse(out[0]).data;
    assert.deepEqual(viaMcp.structuredContent.data, cliRep);
    assert.deepEqual([cliRep.overall, cliRep.failed], ['degraded', ['mcp-connectivity']]);
    assert.equal(cliRep.checks.find((c: { id: string }) => c.id === 'mcp-connectivity').reason, 'mcp-ping-failed');
    // every content call left exactly one audit record (3 surfaces × 8 content rows + the extra get_plan)
    assert.equal(deps.audit.records.filter((a) => a.kind === 'content-response').length, 3 * FUNCTIONS.filter((r) => r.content).length + 1);
  } finally {
    assert.equal(await mcp.close(), 0);
    await server.close();
  }
  assert.deepEqual(readdirSync(fakeHome), [], 'aihub-mcp created nothing under HOME (no app config touched)');
});

test('aihub-mcp with the daemon down: tools still list; health_check returns the same local report as the CLI; HOME untouched', async () => {
  const home = mkdtempSync(join(tmpdir(), 'm10o-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'm10h-'));
  const mcp = mcpClient(home, fakeHome);
  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal((await mcp.request('tools/list', {})).result.tools.length, 13);
    const h = (await mcp.request('tools/call', { name: 'health_check', arguments: { app: 'codex' } })).result;
    assert.equal(h.isError, false);
    const out: string[] = [];
    await cliMain(['health', '--app', 'codex', '--json'], { cwd: home, now: () => h.structuredContent.data.checkedAt, out: (s) => out.push(s), err: () => {},
      call: (m, p) => rpcCall(join(home, 'run', 'aihubd.sock'), m, p) });
    assert.deepEqual(JSON.parse(out[0]).data, h.structuredContent.data);
    const p = (await mcp.request('tools/call', { name: 'get_plan', arguments: {} })).result;
    assert.deepEqual([p.isError, JSON.parse(p.content[0].text).error.code], [true, 'daemon-unavailable']);
  } finally { await mcp.close(); }
  assert.deepEqual(readdirSync(fakeHome), []);
});

test('aihub-mcp refuses a bad --client (exit 64)', async () => {
  const child = spawn(process.execPath, [MCP_MAIN, '--client', 'gpt'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 64);
});
