// packages/daemon/test/fn/stub-handlers.ts — deterministic stand-ins for the M7/M8/M9/M11 handlers (and M10's own,
// for parity tests), each returning data that satisfies its row's output schema; plus test peers and a stub of M5's
// detectAgentContext (m5-policy v1 §7.3 names). Synthetic data only.
import type { FnName } from '../../../core/src/contracts/functions.ts';
import { failedOf, mcpConnectivityCheck, overallOf } from '../../../core/src/contracts/mcp-health.ts';
import type { App } from '../../../core/src/types.ts';
import type { AuditItem, AuditRecordV1, FnHandler, InvokeDeps, RpcConn } from '../../src/fn/invoke.ts';
import type { PeerInfo } from '../../src/fn/identity.ts';
import type { PeerCred } from '../../src/peercred.ts';
import type { RpcContext } from '../../src/rpc.ts';
import { detectAgentContext } from '../../../core/src/security/approval.ts';

export const ULID_A = '01JAAAAAAAAAAAAAAAAAAAAAAA';
export const ULID_B = '01JBBBBBBBBBBBBBBBBBBBBBBB';
const contentItem = (recordId: string): AuditItem =>
  ({ app: 'codex', sessionId: 's-1', recordId, kind: 'reply', decision: 'content', releaseId: null, redactions: 0 });

/** M5's real detector (one agent list for the hub; names measured in M14). */
export const m5Detect = detectAgentContext;

/** A peer whose nearest agent ancestor is `app`, started in `cwd`. `command` defaults to an aihub-mcp process. */
export function agentPeer(app: App, cwd: string, o: { pid?: number; command?: string } = {}): PeerInfo {
  const comm = app === 'cursor' ? 'Cursor Helper (Plugin)' : app;
  return { pid: o.pid ?? 4242, command: o.command ?? `node /hub/packages/mcp/src/main.ts --client ${app}`, exe: '/usr/local/bin/node',
    hasTty: false, env: [], cwd, ancestors: [{ pid: 4241, comm, cwd, startMs: 1000 }, { pid: 1, comm: 'launchd', cwd: '/', startMs: 0 }] };
}
export const conn = (peer: PeerInfo | null): RpcConn => ({ peer });

/** Stand-in for the PeerInfo reader (fn/peer-info.ts): m3 v7 `ctx.peer` (PeerCred) → the PeerInfo registered for
 *  that pid@pidversion. */
const PEERS = new Map<string, PeerInfo>();
let conns = 0;
export function peerCred(peer: PeerInfo, uid = process.getuid!(), pidversion = 7): PeerCred {
  return { uid, gid: 20, groups: [20], pid: peer.pid, pidversion, auditToken: [0, uid, 20, 0, 0, peer.pid, 0, pidversion],
    identity: `${peer.pid}@v${pidversion}` };
}
export function m3ctx(peer: PeerInfo, uid = process.getuid!(), pidversion = 7): RpcContext {
  const cred = peerCred(peer, uid, pidversion);
  PEERS.set(cred.identity, peer);
  return Object.freeze({ peer: Object.freeze(cred), connectionId: ++conns });
}
/** foreign uid → null; an identity never registered (another pidversion = pid reuse) → null */
export const resolvePeerStub = (c: Readonly<PeerCred>): PeerInfo | null =>
  c.uid === process.getuid!() ? PEERS.get(c.identity) ?? null : null;

export function healthReport(app: App, mcp: ReturnType<typeof mcpConnectivityCheck>, now: number) {
  const checks = [
    { id: 'hook-availability', required: true, status: 'ok' as const, evidence: 'hook event PreToolUse from this session', reason: null },
    { id: 'daemon-socket', required: true, status: 'ok' as const, evidence: 'ping answered', reason: null },
    mcp,
    { id: 'context-freshness', required: true, status: 'ok' as const, evidence: 'packet verified at HEAD', reason: null },
    { id: 'isolation-layers', required: false, status: 'ok' as const, evidence: 'not-restricted', reason: null },
  ];
  return { v: 1, app, worktreeId: 'f'.repeat(64), overall: overallOf(checks), checks, failed: failedOf(checks), checkedAt: now };
}

export interface StubOptions { lastHello?: (app: App) => number | null; registered?: boolean }

export function stubHandlers(o: StubOptions = {}): Partial<Record<FnName, FnHandler>> {
  const health: FnHandler = (ctx, input) => {
    const a = ctx.identity.app;
    const target = (input.app as App | undefined) ?? (a === 'claude' || a === 'codex' || a === 'cursor' ? a : 'claude');
    const mcp = mcpConnectivityCheck({ target, caller: { app: a, proven: ctx.identity.proven, surface: ctx.identity.surface },
      viaMcpPid: ctx.via.mcpPid, lastHello: o.lastHello?.(target) ?? null, registered: o.registered ?? false, now: ctx.now });
    return { ok: true, data: healthReport(target, mcp, ctx.now), items: [], redactions: 0 };
  };
  return {
    health_check: health,
    takeover_task: (ctx, input) => {
      // M9 audits once through ctx.audit BEFORE it reports a complete handoff (review I3)
      const h = health(ctx, {}) as { ok: true; data: ReturnType<typeof healthReport> };
      const complete = h.data.overall === 'ok';
      const items = [contentItem('r-1')];
      const auditId = ctx.audit('content-response', items, 16, null);
      return { ok: true, items, redactions: 0, auditedAs: auditId, data: {
        v: 1, status: complete ? 'complete' : 'degraded', handoff: complete ? 'complete' : 'incomplete', refusedBecause: null,
        health: h.data, freshness: { v: 1, status: 'fresh' }, recovery: { v: 1, items: [] },
        briefing: { text: complete ? 'Task: synthetic' : 'AI Hub: DEGRADED handoff (incomplete)', bytes: 16, sections: [], refs: [], truncated: false },
        lease: { granted: true }, snapshot: { pinned: ULID_A, error: null }, editGate: { verifiedWritten: complete, enforcement: 'off', blockedBy: [] },
        isolation: 'not-restricted', handoffId: ULID_B, auditId, to: input.to ?? null } };
    },
    verify_context: (ctx) => {
      const h = health(ctx, {}) as { ok: true; data: ReturnType<typeof healthReport> };
      return { ok: true, items: [contentItem('r-2')], redactions: 0,
        data: { v: 1, freshness: { v: 1, status: 'fresh' }, health: h.data, verifiedWritten: true, blockedBy: [], briefingDelta: null } };
    },
    search_history: (_ctx, input) => ({ ok: true, items: [contentItem('r-3')], redactions: 0, data: { v: 1, truncated: false,
      hits: [{ app: 'codex', sessionId: 's-1', recordId: 'r-3', offset: 3, at: 1700000000000, atSource: 'fallback', kind: 'assistant', snippet: `match ${String(input.query)}` }] } }),
    get_session: (_ctx, input) => ({ ok: true, items: [contentItem('r-4')], redactions: 0, data: { v: 1, nextOffset: 4, truncated: false,
      session: { app: input.app, sessionId: input.sessionId, state: 'ended', worktree: null, branch: null, firstSeenAt: 1, lastActivityAt: 2,
        endedAt: 3, access: 'internal', tainted: false, isolation: 'not-restricted' },
      records: [{ recordId: 'r-4', offset: 4, at: 2, atSource: 'fallback', kind: 'assistant', text: 'hello', decision: 'content', reason: null }] } }),
    // identity-dependent output (review Minor 5): parity must compare same-identity calls
    get_plan: (ctx) => ({ ok: true, items: [contentItem('r-5')], redactions: 0, data: { v: 1, task: { id: ULID_A, caller: ctx.identity.app, project: ctx.callerProject }, plan: null } }),
    explain_change: (_ctx, input) => ({ ok: true, items: [contentItem('r-6')], redactions: 0, data: { v: 1, path: input.path, truncated: false,
      changes: [{ at: 5, change: 'modified', source: { kind: 'unknown' }, confidence: 'none', revertOf: null, conflict: null, snapshot: null,
        diff: null, decision: 'metadata-only', reason: 'restricted-project' }] } }),
    timeline: () => ({ ok: true, items: [contentItem('r-7')], redactions: 0, data: { v: 1, nextCursor: null, truncated: false,
      entries: [{ at: 6, atSource: 'recorded', app: 'claude', sessionId: 's-2', kind: 'tool_use', tool: 'Edit', paths: ['src/a.ts'], summary: 'edit', decision: 'content', reason: null }] } }),
    task_status: () => ({ ok: true, items: [contentItem('r-8')], redactions: 0, data: { v: 1, task: { id: ULID_A }, items: [], lease: null,
      counts: { done: 0, probablyDone: 0, uncertain: 0, remaining: 0 } } }),
    record_decision: () => ({ ok: true, items: [], redactions: 0, data: { v: 1, itemId: ULID_B, task: ULID_A, provenance: 'declared' } }),
    worktree_status: () => ({ ok: true, items: [], redactions: 0, data: { v: 1, worktrees: [] } }),
    request_lease: () => ({ ok: true, items: [], redactions: 0, data: { granted: false, reason: 'held-by-active', holder: null, suggestion: null } }),
    resolve_item: (_ctx, input) => ({ ok: true, items: [], redactions: 0, data: { v: 1, itemId: input.itemId, resolution: input.resolution, blockedBy: [], verifiedWritten: true } }),
  };
}

export function memoryAudit(failing = false) {
  const records: AuditRecordV1[] = [];
  return { records,
    append: (r: AuditRecordV1) => { if (failing) return { ok: false as const }; records.push(r); return { ok: true as const }; },
    get: (id: string) => records.find((r) => r.id === id) ?? null };
}

/** Project = the first two path segments (`/fake/A/x` → `/fake/A`), with macOS `/private/var` → `/var` (what the
 *  production realpath-based projectOf does); tests only. */
export const twoSegmentProject = (p: string): string | null => {
  const m = /^\/[^/]+\/[^/]+/.exec(p.replace(/^\/private\/var\//, '/var/'));
  return m ? m[0] : null;
};

let n = 0;
export function testDeps(over: Partial<InvokeDeps> = {}): InvokeDeps & { audit: ReturnType<typeof memoryAudit> } {
  const audit = memoryAudit();
  return { handlers: stubHandlers(), audit, diskMode: () => 'normal', now: () => 1700000000000,
    newId: () => `01JZ${String(++n).padStart(22, '0')}`,
    identity: { detect: m5Detect, userEnabled: false },
    projectOf: twoSegmentProject, projectRootOf: twoSegmentProject,
    sessionOf: () => 's-1',
    resolvePeer: resolvePeerStub,
    ...over } as InvokeDeps & { audit: ReturnType<typeof memoryAudit> };
}

/** Minimal valid input per function (used by parity and surface tests). */
export const SAMPLE_INPUT: Record<FnName, Record<string, unknown>> = {
  takeover_task: {}, verify_context: {}, search_history: { query: 'needle' },
  get_session: { app: 'codex', sessionId: 's-1' }, get_plan: {}, explain_change: { path: 'src/a.ts' }, timeline: {},
  task_status: {}, record_decision: { text: 'use sqlite' }, worktree_status: {}, request_lease: {},
  resolve_item: { itemId: ULID_B, resolution: 'deferred' }, health_check: { app: 'codex' },
};
/** The same calls as CLI argv. */
export const SAMPLE_ARGV: Record<FnName, string[]> = {
  takeover_task: ['takeover'], verify_context: ['verify'], search_history: ['search', 'needle'],
  get_session: ['session', 'codex:s-1'], get_plan: ['plan'], explain_change: ['explain', 'src/a.ts'], timeline: ['timeline'],
  task_status: ['status'], record_decision: ['decide', 'use sqlite'], worktree_status: ['worktrees'], request_lease: ['lease', 'request'],
  resolve_item: ['resolve', ULID_B, '--deferred'], health_check: ['health', '--app', 'codex'],
};
