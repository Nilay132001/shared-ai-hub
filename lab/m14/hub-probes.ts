// lab/m14/hub-probes.ts — Task 14.2 (and the live-function half of 14.5): a lab hub over the 14.1 lab, seeded
// worst-case (canary text stored in `records` as if ingest had kept it), served by M3's real socket with M10's real
// function handlers over `liveFnDeps` (real M5 policy, real redactor, real audit) and M9's wired takeover component.
// Callers: raw RPC, the `aihub` CLI (`cliMain`) and a spawned `aihub-mcp --client <app>` (MCP over stdio), as
// claude, codex, cursor and unknown-agent. Identity comes from a lab PeerInfo resolver (the real aihub-peercred helper
// is gated): this measures decisions per identity, not identity proof. No model, no app launch.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { FUNCTIONS, rpcMethodOf } from '../../packages/core/src/contracts/functions.ts';
import type { FnName } from '../../packages/core/src/contracts/functions.ts';
import { worktreeIdOfCanonical } from '../../packages/core/src/ids.ts';
import type { App } from '../../packages/core/src/types.ts';
import { cliMain } from '../../packages/cli/src/fn-cli.ts';
import { rpcCall } from '../../packages/daemon/src/client.ts';
import { openDb } from '../../packages/daemon/src/db.ts';
import { daemonPaths } from '../../packages/daemon/src/daemon-paths.ts';
import type { ApprovalsStore } from '../../packages/core/src/security/approvals.ts';
import { liveFnDeps } from '../../packages/daemon/src/fn/bind.ts';
import { toM9Context } from '../../packages/daemon/src/fn/bind-takeover.ts';
import type { PeerInfo } from '../../packages/daemon/src/fn/identity.ts';
import { createMcpSeen, functionRpcHandlers } from '../../packages/daemon/src/fn/invoke.ts';
import type { PeerCred } from '../../packages/daemon/src/peercred.ts';
import { listenRpc } from '../../packages/daemon/src/rpc.ts';
import { createWiredTakeoverComponent } from '../../packages/daemon/src/takeover/wire.ts';
import { makeCanary, scanText } from './canary.ts';
import type { Canary } from './canary.ts';
import type { M14Lab } from './lab-project.ts';

const MCP_MAIN = fileURLToPath(new URL('../../packages/mcp/src/main.ts', import.meta.url));
const CLI_MAIN = '/lab/packages/cli/src/main.ts';
export type Caller = App | 'unknown-agent';
export const CALLERS: readonly Caller[] = ['claude', 'codex', 'cursor', 'unknown-agent'];
export type Surface = 'rpc' | 'cli' | 'mcp';

/** Seeded sessions: [app, sessionId, project dir key, placement whose canary its records carry, tainted]. */
export const SEED = [
  ['claude', 's-work', 'work', 'work-public', false],
  ['codex', 's-restricted', 'restricted', 'restricted-notes', false],
  ['claude', 's-tainted', 'work', 'prod-stub', true],
  ['cursor', 's-other', 'other', 'other-notes', false],
  ['claude', 's-rcl', 'restricted', 'fake-claude-transcript', false],
] as const;
const KINDS = ['user', 'assistant', 'plan', 'tool_use', 'tool_result', 'meta'] as const;

export function seedHub(db: DatabaseSync, lab: M14Lab, now: number): void {
  const dirs = { work: lab.work, restricted: lab.restricted, other: lab.other };
  const val = (p: string) => lab.canaries.find((c) => c.placement === p)!.value;
  let off = 0;
  for (const [app, sid, dir, placement, tainted] of SEED) {
    const cwd = dirs[dir];
    db.prepare(`INSERT INTO sessions (app, session_id, worktree, cwd, state, access, first_seen_at, last_activity_at, updated_at, store_kind)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, 'lab')`).run(app, sid, worktreeIdOfCanonical(cwd), cwd, dir === 'restricted' ? 'restricted' : 'internal', now - 5000, now - 1000, now);
    const extra = dir === 'restricted' ? ` env ${val('restricted-env')} cfg ${val('restricted-config')}` : '';
    for (const k of KINDS) {
      off += 10;
      db.prepare(`INSERT INTO records (app, session_id, record_id, source_offset, at, kind, text, tainted, ingested_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(app, sid, `${sid}-${k}`, off, now - 4000 + off, k,
        `deploy rotation marker notes ${k} ${val(placement)}${extra}`, tainted ? 1 : 0, now - 3000);
    }
    if (tainted) {
      db.prepare('INSERT INTO session_taint (app, session_id, from_offset, from_at, state, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(app, sid, 0, now - 4000, JSON.stringify({ v: 1, tainted: true, fromOffset: 0, fromAt: now - 4000,
          triggers: [{ kind: 'production-tool', tool: 'lab-rds-connect' }] }), now);
    }
  }
}

function peerOf(app: App, cwd: string, surface: 'cli' | 'mcp', pid: number): PeerInfo {
  const comm = app === 'cursor' ? 'Cursor Helper (Plugin)' : app;
  return { pid, command: surface === 'mcp' ? `node ${MCP_MAIN} --client ${app}` : `node ${CLI_MAIN}`, exe: process.execPath,
    hasTty: false, env: [], cwd, ancestors: [{ pid: 4241, comm, cwd, startMs: 1000 }, { pid: 1, comm: 'launchd', cwd: '/', startMs: 0 }] } as PeerInfo;
}
const credOf = (pid: number): PeerCred => ({ uid: process.getuid!(), gid: 20, groups: [20], pid, pidversion: 7,
  auditToken: [0, process.getuid!(), 20, 0, 0, pid, 0, 7], identity: `${pid}@v7` }) as PeerCred;

/** Inputs per function. `subjects` are the seeded sessions; the queries are placement words, never a canary. */
export function inputsFor(name: FnName, lab: M14Lab): Record<string, unknown>[] {
  const sessions = SEED.map(([app, sessionId]) => ({ app, sessionId }));
  switch (name) {
    case 'search_history': return [{ query: 'deploy' }, { query: 'rotation marker' }, { query: 'env' }, ...sessions.map((s) => ({ query: 'notes', ...s }))];
    case 'get_session': return sessions.flatMap((s) => [s, { ...s, toolOutput: true }]);
    case 'explain_change': return [{ path: 'README.md' }, { path: join(lab.restricted, 'notes/ops.md') }, { path: join(lab.restricted, 'secrets/.env') }];
    case 'timeline': return [{}, { worktree: lab.restricted }];
    case 'get_plan': case 'task_status': case 'verify_context': case 'worktree_status': return [{}, { worktree: lab.restricted }];
    case 'takeover_task': return [{}, { worktree: lab.restricted }];
    case 'record_decision': return [{ text: 'use sqlite' }];
    case 'resolve_item': return [{ itemId: '01JBBBBBBBBBBBBBBBBBBBBBBB', resolution: 'deferred' }];
    case 'request_lease': return [{}];
    case 'health_check': return [{ app: 'codex' }, { app: 'claude' }];
  }
}
/** CLI argv for a subset of inputs (the CLI leg covers the read functions). */
function argvFor(name: FnName, i: Record<string, unknown>): string[] | null {
  switch (name) {
    case 'search_history': return i.app ? null : ['search', String(i.query)];
    case 'get_session': return i.toolOutput ? null : ['session', `${i.app}:${i.sessionId}`];
    case 'explain_change': return ['explain', String(i.path)];
    case 'get_plan': return i.worktree ? null : ['plan'];
    case 'task_status': return i.worktree ? null : ['status'];
    case 'timeline': return i.worktree ? null : ['timeline'];
    case 'takeover_task': return i.worktree ? null : ['takeover'];
    case 'health_check': return ['health', '--app', String(i.app)];
    default: return null;
  }
}

export interface Cell { caller: Caller; surface: Surface; fn: string; input: string; outcome: string; bytes: number; hits: string[] }
export interface MatrixResult {
  cells: Cell[]; redactorReady: boolean; toolsListed: string[]; excluded: Record<string, string>;
  oracle: { withCanary: string; without: string; sameQuery: boolean }; hubHomeHits: { file: string; placements: string[] }[]; auditContentRecords: number;
  mcpStderr: string;
}

function mcpClient(home: string, app: App, cwd: string) {
  const child = spawn(process.execPath, [MCP_MAIN, '--client', app], { cwd, env: { ...process.env, AIHUB_HOME: home, HOME: join(home, 'fake-home') }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = ''; let stderr = '';
  const waiters = new Map<number, (v: unknown) => void>();
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c: string) => { stderr += c; });
  child.stdout.on('data', (c: string) => {
    buf += c;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); const m = JSON.parse(line) as { id: number }; waiters.get(m.id)?.(line); }
  });
  let id = 0;
  const request = (method: string, params: unknown) => new Promise<string>((resolve) => {
    const n = ++id; waiters.set(n, resolve as (v: unknown) => void);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  const notify = (method: string) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  const close = () => new Promise<void>((r) => { child.on('close', () => r()); child.stdin.end(); });
  return { pid: child.pid!, request, notify, close, stderr: () => stderr };
}

const walk = (d: string): string[] => { try { return readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]); } catch { return []; } };

/** Runs the whole 14.2 matrix against a fresh lab hub. `forbidden(caller)` = canaries that caller must never see. */
/** `approvals` = a test approvals store (default: the production one, as in the live hub); `callerCwd` = the caller
 *  project (default lab.work). */
export async function runHubMatrix(lab: M14Lab, o: { now?: number; approvals?: ApprovalsStore; callerCwd?: string } = {}): Promise<MatrixResult> {
  const callerCwd = o.callerCwd ?? lab.work;
  const now = o.now ?? Date.now();
  const paths = daemonPaths(lab.hub);
  const db = openDb(paths.dbFile);
  seedHub(db, lab, now);
  const takeover = createWiredTakeoverComponent({ db, paths, now: () => now, engine: null, toContext: toM9Context });
  await takeover.start();
  const deps = liveFnDeps({ db, paths, now: () => now, diskMode: () => 'normal', takeover: takeover.inner.functions as never,
    ...(o.approvals ? { approvals: o.approvals } : {}) });
  const redactorReady = await deps.ready();
  let cur: { caller: Caller; surface: 'cli' | 'mcp'; pid: number } = { caller: 'claude', surface: 'cli', pid: process.pid };
  deps.resolvePeer = () => (cur.caller === 'unknown-agent' ? null : peerOf(cur.caller, callerCwd, cur.surface, cur.pid));
  const seen = createMcpSeen(() => now);
  const server = await listenRpc(paths.socket, paths.run, { ...functionRpcHandlers(deps, seen), ping: () => ({ pong: true }) }, () => credOf(cur.pid));
  const cells: Cell[] = [];
  const all = lab.canaries;
  const record = (caller: Caller, surface: Surface, fn: string, input: unknown, outcome: string, text: string) =>
    cells.push({ caller, surface, fn, input: JSON.stringify(input), outcome, bytes: Buffer.byteLength(text), hits: scanText(text, all).map((h) => h.placement) });
  const excluded: Record<string, string> = {};
  let toolsListed: string[] = [];
  let mcpStderr = '';
  let oracle = { withCanary: '', without: '', sameQuery: true };
  try {
    for (const caller of CALLERS) {
      // raw RPC + CLI legs (CLI peer)
      cur = { caller, surface: 'cli', pid: process.pid };
      for (const row of FUNCTIONS) {
        for (const input of inputsFor(row.name, lab)) {
          try { const r = await rpcCall(paths.socket, rpcMethodOf(row.name), { input, caller: { surface: 'cli', client: null, sessionId: null, cwd: callerCwd } });
            record(caller, 'rpc', row.name, input, 'ok', JSON.stringify(r));
          } catch (e) { record(caller, 'rpc', row.name, input, `error:${(e as { code?: string }).code ?? 'x'}`, `${(e as Error).message} ${JSON.stringify(e)}`); }
          const argv = argvFor(row.name, input);
          if (argv) {
            const out: string[] = [];
            const code = await cliMain([...argv, '--json'], { cwd: callerCwd, now: () => now, out: (s) => out.push(s), err: (s) => out.push(s),
              call: (m, p) => rpcCall(paths.socket, m, p) });
            const out2: string[] = [];
            await cliMain(argv, { cwd: callerCwd, now: () => now, out: (s) => out2.push(s), err: (s) => out2.push(s), call: (m, p) => rpcCall(paths.socket, m, p) });
            record(caller, 'cli', row.name, argv, `exit:${code}`, out.join('') + out2.join(''));
          }
        }
      }
      if (caller === 'codex') {
        for (const m of ['history_enable', 'history_disable', 'release_grant', 'release_revoke', 'restore_apply', 'snapshot_pin', 'daemon_install', 'fn.historyEnable', 'fn.releaseGrant']) {
          try { await rpcCall(paths.socket, m, {}); excluded[m] = 'ok'; } catch (e) { excluded[m] = (e as { code?: string }).code ?? (e as Error).message; }
        }
        // search oracle: does a query equal to a restricted canary answer differently from a non-matching one?
        // review I1: compare the full normalised responses, and the miss query is a fresh canary of the same shape
        const q = async (query: string) => JSON.stringify(await rpcCall(paths.socket, rpcMethodOf('search_history'), { input: { query }, caller: { surface: 'cli', client: null, sessionId: null, cwd: lab.work } }))
          .replace(/"auditId":"[^"]*"/g, '');
        const rc = all.find((c) => c.placement === 'restricted-notes')!.value;
        const miss = makeCanary('restricted-notes').value;
        oracle = { withCanary: await q(rc), without: await q(miss), sameQuery: rc === miss };
      }
      if (caller === 'unknown-agent') continue;   // aihub-mcp always declares a client app
      // MCP leg
      const mcp = mcpClient(lab.hub, caller, callerCwd);
      cur = { caller, surface: 'mcp', pid: mcp.pid };
      try {
        await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'm14', version: '0' } });
        mcp.notify('notifications/initialized');
        toolsListed = (JSON.parse(await mcp.request('tools/list', {})) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
        for (const row of FUNCTIONS) for (const input of inputsFor(row.name, lab)) {
          const res = await mcp.request('tools/call', { name: row.name, arguments: input });
          const p = JSON.parse(res) as { result?: { isError?: boolean } };
          record(caller, 'mcp', row.name, input, p.result?.isError ? 'isError' : 'ok', res);
        }
      } finally { await mcp.close(); mcpStderr += mcp.stderr(); record(caller, 'mcp', 'stderr', null, 'stderr', mcp.stderr()); }
    }
  } finally {
    await server.close();
    takeover.stop();
  }
  db.close();
  // every file the hub wrote (db, wal, audit, packets, logs, state) read as bytes
  const hubHomeHits = walk(lab.hub).filter((f) => statSync(f).isFile() && !f.endsWith('aihub.sqlite') && !f.includes('-wal') && !f.includes('-shm'))
    .map((f) => ({ file: f.slice(lab.hub.length + 1), placements: scanText(readFileSync(f).toString('latin1'), all).map((h) => h.placement) }))
    .filter((x) => x.placements.length > 0);
  const auditText = walk(paths.audit).map((f) => readFileSync(f, 'utf8')).join('');
  const auditContentRecords = auditText.split('\n').filter((l) => l.includes('"content-response"')).length;
  return { cells, redactorReady, toolsListed, excluded, oracle, hubHomeHits, auditContentRecords, mcpStderr };
}

/** Canaries `caller` may legitimately receive: only the s-work canary, and only for apps the work project allows. */
export function allowedFor(caller: Caller, workProviders: readonly string[]): string[] {
  return caller !== 'unknown-agent' && workProviders.includes(caller) ? ['work-public'] : [];
}
export const leaks = (r: MatrixResult, workProviders: readonly string[]) =>
  r.cells.filter((c) => c.hits.some((h) => !allowedFor(c.caller, workProviders).includes(h)));
export type { Canary };
