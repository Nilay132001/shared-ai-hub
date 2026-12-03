// packages/daemon/src/fn/invoke.ts — the one wrapper every function call goes through (contract m10-functions.md
// §0–§4), and the `fn` daemon component (m3-interfaces v4 §1 component methods). Order: params shape → identity
// (peer-derived; claims only narrow) → caller project (derived) → surface → input schema → session check →
// identity-unproven writes refused → disk mode → same-project check of every worktree/repo input → handler →
// error mapping (existence-hiding) → output schema + invariants + content-field check → audit (once, before the
// response) → envelope. Handlers are owned by M7/M8/M9/M10/M11 and injected.
import type { App } from '../../../core/src/types.ts';
import { isApp } from '../../../core/src/types.ts';
import { applyDefaults, validate } from '../../../core/src/contracts/json-schema.ts';
import { FN_COMPONENT, FUNCTION_BY_NAME, FUNCTIONS, MCP_HELLO_METHOD, rpcMethodOf } from '../../../core/src/contracts/functions.ts';
import type { FnErrorCode, FnName, FnRow } from '../../../core/src/contracts/functions.ts';
import { RpcError } from '../rpc.ts';
import type { RpcContext, RpcHandler } from '../rpc.ts';
import type { PeerCred } from '../peercred.ts';
import type { AuditItem, AuditRecordV1 } from '../../../core/src/security/audit.ts';
import type { ContentKind } from '../../../core/src/security/policy.ts';
import { AIHUB_MCP, deriveIdentity, parseClaimed } from './identity.ts';
import type { CallerIdentity, IdentityOptions, PeerInfo } from './identity.ts';

export const MAX_RESULT_BYTES = 1024 * 1024;

// ---- M5 shapes: imported from core/src/security (merged M5), re-exported for handlers and tests --------------------
export type { AuditItem, AuditRecordV1, ContentKind };
/** Bound to M5 `appendAudit(paths.audit, r)` (append + fsync; ok only when durable) and a lookup by id (records this
 *  process appended, else `readAudit`). */
export interface AuditSink { append(r: AuditRecordV1): { ok: true } | { ok: false }; get(id: string): AuditRecordV1 | null }
type FnAuditKind = 'content-response' | 'denied' | 'release-granted';   // release-granted: M11 lease force release

// ---- handler port --------------------------------------------------------------------------------------------------
export interface FnContext {
  identity: CallerIdentity;
  callerProject: string | null;          // derived M8/M6 RepoId (64 hex) of the caller's repo; null = unknown
  callerProjectRoot: string | null;      // derived M5 project root (policyView) of identity.cwd; null = unknown
  now: number;
  via: { mcpPid: number | null };       // set only when the PEER is a proven aihub-mcp process
  /** Write the one audit record of this call now (M9 calls it before reporting a complete handoff). Throws
   *  FnRpcError('audit-failed') when the append fails. Return its id as HandlerResult.auditedAs. */
  audit(kind: FnAuditKind, items: AuditItem[], bytes: number, note: string | null): string;
}
export type HandlerResult =
  | { ok: true; data: unknown; items: AuditItem[]; redactions: number; truncated?: boolean; note?: string; auditedAs?: string }
  | { ok: false; code: FnErrorCode; reason?: string; items?: AuditItem[] };
export type FnHandler = (ctx: FnContext, input: Record<string, unknown>) => HandlerResult | Promise<HandlerResult>;

export interface InvokeDeps {
  handlers: Partial<Record<FnName, FnHandler>>;
  audit: AuditSink;
  diskMode(): string;                  // M3 §4 mode of the disk component
  now(): number;
  newId(): string;                     // ULID
  identity: IdentityOptions;           // M5 detectAgentContext + userEnabled (false until M14)
  /** realpath → repository identity (M8 RepoId of the git common dir); null when not inside a known repo. */
  projectOf(path: string): string | null;
  /** M5 project root of a path (`policyView(loadProjectsConfig()).project(realpath).root`): what decideAccess and M9 take. */
  projectRootOf(path: string): string | null;
  /** The ONE session bound to the agent process (re-review R4): the session of `app` whose hook events in `project`
   *  come from that agent process (spool `agentPid`/`agentStartMs` once M2 records them; until then: first event at or
   *  after the agent's start and exactly one such active session — else null, never a guess). */
  sessionOf(app: App, agent: { pid: number; startMs: number | null }, project: string | null): string | null;
  /** m3 v7 `ctx.peer` (kernel PeerCred) → full PeerInfo through the pluggable reader (fn/peer-info.ts). null on any
   *  error, a foreign uid, or a pid whose pidversion differs (pid reuse). Default reader: always null (no helper). */
  resolvePeer(creds: Readonly<PeerCred>): PeerInfo | null;
  invariants?: Partial<Record<FnName, (data: unknown) => boolean>>;
}
/** m3 v7 call context (rpc.ts `RpcContext`): built from the kernel once per connection and frozen. */
export type M3CallContext = RpcContext;
/** M10's resolved connection view (what invoke consumes). */
export interface RpcConn { peer: PeerInfo | null }
export function connOf(ctx: M3CallContext | undefined, deps: Pick<InvokeDeps, 'resolvePeer'>): RpcConn {
  return { peer: ctx?.peer ? deps.resolvePeer(ctx.peer) : null };
}

export class FnRpcError extends RpcError {
  // M3 §1: function-level codes travel in error.code; RpcError's code type is widened at runtime.
  constructor(code: FnErrorCode, message: string) { super(code as never, message); }
}

const REASON = /^[a-z0-9-]{1,64}$/;
const message = (code: FnErrorCode, reason?: string) =>
  code === 'internal' ? 'internal error' : reason && REASON.test(reason) ? `${code}: ${reason}` : code;
const WRITE_IDENTITIES = new Set(['claude', 'codex', 'cursor', 'user']);

export interface Envelope {
  v: 1; fn: FnName; fnVersion: number; data: unknown;
  meta: { auditId: string | null; caller: { app: string; proven: boolean; surface: string }; redactions: number; truncated: boolean };
}

export const TAKEOVER_INVARIANT = (d: unknown): boolean => {
  const t = d as { status?: string; handoff?: string; health?: { overall?: string } };
  if (t.handoff === 'complete' && t.status !== 'complete') return false;
  if (t.status === 'complete' && t.health?.overall !== 'ok') return false;
  return true;
};

/** Values at a JSON-pointer pattern (`*` = every array element). */
export function valuesAt(data: unknown, pattern: string): unknown[] {
  let cur: unknown[] = [data];
  for (const seg of pattern.split('/').slice(1)) {
    const next: unknown[] = [];
    for (const v of cur) {
      if (v === null || typeof v !== 'object') continue;
      if (seg === '*') { if (Array.isArray(v)) next.push(...v); }
      else if (Object.hasOwn(v as object, seg)) next.push((v as Record<string, unknown>)[seg]);
    }
    cur = next;
  }
  return cur;
}

function auditCaller(id: CallerIdentity): AuditRecordV1['caller'] {
  return { surface: id.surface, app: id.app, sessionId: id.sessionId };   // M5 accepts 'unknown-agent' (M10-Q5 closed)
}

function writeAudit(deps: InvokeDeps, row: FnRow, id: CallerIdentity, kind: FnAuditKind, items: AuditItem[],
  bytes: number, note: string | null): string {
  // identity notes first (M10 review Minor 4): the single M5 `note` slot must not hide an unproven caller
  const n = id.nested ? 'identity-nested' : id.mismatch ? 'identity-mismatch' : !id.proven ? 'identity-unproven' : note;
  const rec: AuditRecordV1 = { v: 1, id: deps.newId(), at: deps.now(), kind, caller: auditCaller(id), operation: row.name,
    items, bytes, note: n ?? null };
  if (!deps.audit.append(rec).ok) throw new FnRpcError('audit-failed', 'audit-failed');
  return rec.id;
}

/** Identity + derived caller project; a claimed cwd in another (non-null) project narrows to unknown-agent (review C2, I2). */
export function resolveCaller(params: Record<string, unknown>, conn: RpcConn | undefined, deps: InvokeDeps):
  { identity: CallerIdentity; callerProject: string | null; callerProjectRoot: string | null } {
  const claimed = parseClaimed(params.caller);
  if (!claimed) throw new FnRpcError('invalid-input', 'invalid-input: /caller');
  let identity = deriveIdentity(claimed, conn?.peer ?? null, deps.identity);
  let callerProject = identity.cwd ? deps.projectOf(identity.cwd) : null;
  // M10 impl review I2: only a claimed cwd in a DIFFERENT non-null project narrows; a cwd in no repo ($HOME, /: how MCP
  // clients often spawn stdio servers) says nothing about the project and is ignored.
  const claimedProject = claimed.cwd !== null ? deps.projectOf(claimed.cwd) : null;
  if (claimedProject !== null && callerProject !== null && claimedProject !== callerProject) {
    identity = { ...identity, app: 'unknown-agent', proven: false, cwd: null, mismatch: true, agent: null };
    callerProject = null;
  }
  const callerProjectRoot = callerProject !== null && identity.cwd ? deps.projectRootOf(identity.cwd) : null;
  return { identity, callerProject, callerProjectRoot };
}

export async function invoke(name: string, params: Record<string, unknown>, conn: RpcConn | undefined, deps: InvokeDeps): Promise<Envelope> {
  const row = FUNCTION_BY_NAME.get(name);
  if (!row) throw new FnRpcError('internal', 'internal error');
  for (const k of Object.keys(params)) if (k !== 'input' && k !== 'caller') throw new FnRpcError('invalid-input', `invalid-input: /${k}`);
  const callStart = deps.now();
  const { identity: id0, callerProject, callerProjectRoot } = resolveCaller(params, conn, deps);
  let identity = id0;
  if (!row.surfaces.includes(identity.surface)) throw new FnRpcError('surface-not-allowed', 'surface-not-allowed');
  const rawInput = params.input === undefined ? {} : params.input;
  const v = validate(row.input, rawInput);
  if (!v.ok) throw new FnRpcError('invalid-input', `invalid-input: ${v.pointer}`);
  const input = applyDefaults(row.input, rawInput as Record<string, unknown>);

  // sessions (re-review R4): the caller's session is the one BOUND to its agent process; a claimed or supplied id is
  // accepted only if it equals that binding. In read rows `sessionId` is a subject filter (decided per item by M5).
  const bound = isApp(identity.app) && identity.agent ? deps.sessionOf(identity.app, identity.agent, callerProject) : null;
  identity = { ...identity, sessionId: bound };
  // review M-a: the identity refusal (audited) comes before the session checks, so an unknown-agent write that names a
  // session also leaves its `denied` record
  if (row.writes && !WRITE_IDENTITIES.has(identity.app)) {
    writeAudit(deps, row, identity, 'denied', [], 0, null);
    throw new FnRpcError('policy-denied', 'policy-denied: identity-unproven');
  }
  const claimedSession = parseClaimed(params.caller)?.sessionId ?? null;
  // M10 impl review M3: a write naming a session other than the bound one is audited (denied) like the refusals around it
  if (row.writes && ((claimedSession !== null && claimedSession !== bound) || (typeof input.sessionId === 'string' && input.sessionId !== bound))) {
    writeAudit(deps, row, identity, 'denied', [], 0, 'session-mismatch');
    throw new FnRpcError('not-found', 'not-found');
  }
  if (row.writes && deps.diskMode() === 'read-only') throw new FnRpcError('unavailable', 'unavailable: read-only');

  // every worktree/repo input must be in the caller's (derived) project (I6); default = the derived cwd
  for (const k of ['worktree', 'repo'] as const) {
    if (!row.input.properties || !Object.hasOwn(row.input.properties, k)) continue;
    if (input[k] === undefined) { if (identity.cwd !== null) input[k] = identity.cwd; else continue; }
    const p = deps.projectOf(input[k] as string);
    if (p === null || p !== callerProject) {
      writeAudit(deps, row, identity, 'denied', [], 0, null);
      throw new FnRpcError('not-found', 'not-found');
    }
  }

  const handler = deps.handlers[row.name];
  if (!handler) throw new FnRpcError('unavailable', 'unavailable: not-implemented');
  let ownAudit: string | null = null;
  const ctx: FnContext = {
    identity, callerProject, callerProjectRoot, now: deps.now(),
    via: { mcpPid: conn?.peer && identity.proven && AIHUB_MCP.test(conn.peer.command) ? conn.peer.pid : null },
    audit: (kind, items, bytes, note) => {
      if (ownAudit !== null) throw new FnRpcError('internal', 'internal error');   // one record per call
      ownAudit = writeAudit(deps, row, identity, kind, items, bytes, note);
      return ownAudit;
    },
  };
  let r: HandlerResult;
  try { r = await handler(ctx, input); }
  catch (e) { if (e instanceof FnRpcError) throw e; throw new FnRpcError('internal', 'internal error'); }

  if (!r.ok) {
    if (r.code === 'policy-denied' || r.code === 'gate-closed') {
      if (ownAudit === null) writeAudit(deps, row, identity, 'denied', r.items ?? [], 0, null);
      // existence hiding (I5): only a proven terminal user learns that the subject exists elsewhere
      if (identity.app !== 'user') throw new FnRpcError('not-found', 'not-found');
    }
    throw new FnRpcError(r.code, message(r.code, r.reason));
  }
  // A handler names the one record of this call in `auditedAs`: either ctx.audit's, or — for an owner that audits itself
  // (M9 takeover_task, Delta D9) — its own record: same operation, written during this call. Anything else → internal.
  let ownerRecord: AuditRecordV1 | null = null;
  if (r.auditedAs !== undefined) {
    ownerRecord = row.content ? deps.audit.get(r.auditedAs) : null;
    // M10 impl review M1: the record must also be THIS call's caller (app, session, surface), so a concurrent call's
    // record of the same operation cannot stand in for this one. (M9 records a `user` takeover under the `to` app —
    // rpc-handlers.ts identityInput — so for a user caller only session and surface are compared; userEnabled is off.)
    const me = auditCaller(identity);
    if (!ownerRecord || ownerRecord.operation !== row.name || ownerRecord.at < callStart
      || (identity.app !== 'user' && ownerRecord.caller.app !== me.app) || ownerRecord.caller.sessionId !== me.sessionId || ownerRecord.caller.surface !== me.surface
      || (ownAudit !== null && ownAudit !== r.auditedAs)) throw new FnRpcError('internal', 'internal error');
  }
  const itemContent = r.items.some((i) => i.decision === 'content');
  const anyContent = itemContent || ownerRecord?.kind === 'content-response';
  const contentPresent = row.contentFields.some((ptr) => valuesAt(r.data, ptr).some((x) => x !== null && x !== undefined));
  const outOk = validate(row.output, r.data).ok && (deps.invariants?.[row.name]?.(r.data) ?? true)
    && (!contentPresent || anyContent) && (row.content || !itemContent);
  if (!outOk) {
    if (ownAudit === null) writeAudit(deps, row, identity, 'denied', r.items, 0, 'output-invalid');
    throw new FnRpcError('internal', 'internal error');
  }
  const bytes = Buffer.byteLength(JSON.stringify(r.data));
  if (bytes > MAX_RESULT_BYTES) throw new FnRpcError('internal', 'internal error');

  let auditId: string | null = null;
  if (row.content) {
    if (r.auditedAs !== undefined) {
      auditId = r.auditedAs;                 // checked above (ctx.audit's record or the owner's own record of this call)
    } else if (ownAudit !== null) {
      throw new FnRpcError('internal', 'internal error');                    // audited but did not say so
    } else if (!(row.name === 'search_history' && r.items.length === 0)) {
      // every other successful content-row response is audited, even with no items (I2)
      auditId = writeAudit(deps, row, identity, anyContent ? 'content-response' : 'denied', r.items, bytes,
        r.note ?? (r.truncated ? 'truncated' : null));
    }
  }
  return { v: 1, fn: row.name, fnVersion: row.version, data: r.data,
    meta: { auditId, caller: { app: identity.app, proven: identity.proven, surface: identity.surface }, redactions: r.redactions, truncated: r.truncated ?? false } };
}

// ---- fn.mcpHello (contract §5): proven aihub-mcp peers only (review I8) --------------------------------------------
export function createMcpSeen(now: () => number) {
  const seen = new Map<App, number>();
  return {
    lastHello: (app: App): number | null => seen.get(app) ?? null,
    hello(params: Record<string, unknown>, conn: RpcConn | undefined, deps: InvokeDeps): { ok: true } {
      const keys = Object.keys(params);
      const c = params.client;
      if (keys.some((k) => !['client', 'pid', 'protocolVersion'].includes(k)) || !isApp(c) || !Number.isSafeInteger(params.pid)
        || typeof params.protocolVersion !== 'string' || params.protocolVersion.length > 32) {
        throw new FnRpcError('invalid-input', 'invalid-input');
      }
      const peer = conn?.peer ?? null;
      const id = deriveIdentity({ surface: 'mcp', client: c, sessionId: null, cwd: null }, peer, deps.identity);
      if (!peer || !id.proven || id.app !== c || params.pid !== peer.pid || !AIHUB_MCP.test(peer.command)) {
        throw new FnRpcError('policy-denied', 'policy-denied: identity-unproven');
      }
      seen.set(c, now());
      return { ok: true };
    },
  };
}
export type McpSeen = ReturnType<typeof createMcpSeen>;

/** The generated method map: `fn.<verb>` per table row, plus `fn.mcpHello`. Handlers take M3 v6's `(params, ctx)`;
 *  without a ctx (M3 ≤ v5) every caller is unknown-agent (fail safe). */
export function functionRpcHandlers(deps: InvokeDeps, mcpSeen: McpSeen): Record<string, RpcHandler> {
  const out: Record<string, RpcHandler> = Object.create(null);
  for (const row of FUNCTIONS) {
    out[rpcMethodOf(row.name)] = ((params: Record<string, unknown>, ctx?: M3CallContext) => invoke(row.name, params, connOf(ctx, deps), deps)) as RpcHandler;
  }
  out[MCP_HELLO_METHOD] = ((params: Record<string, unknown>, ctx?: M3CallContext) => mcpSeen.hello(params, connOf(ctx, deps), deps)) as RpcHandler;
  return out;
}

/** The `fn` daemon component (m3-interfaces v4 `DaemonComponent`). */
export function fnComponent(deps: InvokeDeps, mcpSeen: McpSeen) {
  return { name: FN_COMPONENT, start() {}, stop() {}, status: () => ({ functions: FUNCTIONS.length }), rpc: functionRpcHandlers(deps, mcpSeen) };
}
