// packages/daemon/src/fn/socket-allowlist.ts — contract m10-functions.md §5a: the daemon socket serves ONLY `ping`,
// `status`, the generated `fn.*` methods, `fn.mcpHello` and the component methods of COMPONENT_METHODS, which M10
// WRAPS here (identity from the peer, caller project, same-project inputs, output re-check, gate). `hubComponents` passes every
// component through `guardComponents` (and `startDaemon`'s `onRegistered` runs `assertHandlerSet`); any other method makes the daemon refuse to start
// (fail closed). Human-only actions are therefore unreachable by any socket caller.
import { COMPONENT_METHODS, FN_COMPONENT, SOCKET_ALLOWLIST } from '../../../core/src/contracts/functions.ts';
import type { ComponentMethodRule } from '../../../core/src/contracts/functions.ts';
import { connOf, FnRpcError, resolveCaller } from './invoke.ts';
import type { InvokeDeps } from './invoke.ts';
import type { RpcContext } from '../rpc.ts';
import type { CallerIdentity } from './identity.ts';

export class SocketAllowlistError extends Error {}

/** The caller view a wrapped component method receives as its third argument. */
export interface ComponentCaller { identity: CallerIdentity; callerProject: string; callerProjectRoot: string | null }
type Inner = (params: Record<string, unknown>, ctx: RpcContext, caller?: ComponentCaller) => unknown;
export interface RpcComponent { name: string; rpc?: Record<string, Inner> }
export type WrapDeps = Pick<InvokeDeps, 'identity' | 'projectOf' | 'projectRootOf' | 'resolvePeer'> & {
  /** RepoId of the project a session belongs to (sessions.cwd → projectOf); null when unknown. Absent → every
   *  session-scoped method answers not-found (fail closed). */
  sessionProjectOf?: (app: string, sessionId: string) => string | null;
};
/** Gates of hub-internal methods; all closed by default (snapshots.sync: Nilay's risky snapshot-then-allow switch). */
export interface Gates { open(gate: string): boolean }
export const CLOSED_GATES: Gates = Object.freeze({ open: () => false });
const HOOK_EXE = /\/aihub-hook$/;
const WRITERS = new Set(['claude', 'codex', 'cursor', 'user']);

/** Defence in depth (N2): every location- or project-naming value in a result must belong to the caller project —
 *  path keys (resolved with projectOf), id keys (compared), and ANY absolute path string anywhere (e.g. `paths: [...]`).
 *  Owners must still filter (M6 report/list), and every M6 row carries `repoId` (relayed). */
const PATH_KEYS = new Set(['worktree', 'worktreePath', 'repo', 'repoRoot', 'projectRoot', 'root', 'gitDir', 'commonDir']);
const ID_KEYS = new Set(['repoId', 'project', 'projectId']);
export function outputInProject(x: unknown, project: string, projectOf: (p: string) => string | null, key = ''): boolean {
  if (typeof x === 'string') {
    if (ID_KEYS.has(key)) return x === project;
    if (PATH_KEYS.has(key) || x.startsWith('/')) return projectOf(x) === project;
    return true;
  }
  if (Array.isArray(x)) return x.every((e) => outputInProject(e, project, projectOf, key));
  if (x === null || typeof x !== 'object') return true;
  return Object.entries(x as Record<string, unknown>).every(([k, v]) => outputInProject(v, project, projectOf, k));
}

export function wrapComponentMethod(method: string, rule: ComponentMethodRule | undefined, inner: Inner, deps: WrapDeps, gates: Gates): Inner {
  // review M-f: an allowlisted method without a rule fails at daemon start, never at the first call
  if (!rule) throw new SocketAllowlistError(`no COMPONENT_METHODS rule for ${method}`);
  return async (params, ctx) => {
    const conn = connOf(ctx, deps);
    if (rule.kind === 'hub-internal') {
      if (rule.gate === null || !gates.open(rule.gate)) throw new FnRpcError('policy-denied', 'policy-denied: not-enabled');
      if (!conn.peer || !HOOK_EXE.test(conn.peer.exe ?? '')) throw new FnRpcError('policy-denied', 'policy-denied: hub-internal');
    }
    const { identity, callerProject, callerProjectRoot } = resolveCaller({}, conn, deps as InvokeDeps);
    if ((rule.kind === 'agent-write' || rule.kind === 'hub-internal') && !WRITERS.has(identity.app)) {
      throw new FnRpcError('policy-denied', 'policy-denied: identity-unproven');
    }
    if (callerProject === null) throw new FnRpcError('not-found', 'not-found');
    for (const k of rule.pathParams) {
      const v = params[k];
      if (v !== undefined && (typeof v !== 'string' || deps.projectOf(v) !== callerProject)) throw new FnRpcError('not-found', 'not-found');
    }
    for (const k of rule.repoParams) {
      const v = params[k];
      if (v !== undefined && v !== callerProject) throw new FnRpcError('not-found', 'not-found');
    }
    if (rule.sessionParams) {                                   // review I1: same answer for other-project and unknown
      const [ak, sk] = rule.sessionParams;
      const a = params[ak], s = params[sk];
      if (typeof a !== 'string' || typeof s !== 'string' || !deps.sessionProjectOf || deps.sessionProjectOf(a, s) !== callerProject) {
        throw new FnRpcError('not-found', 'not-found');
      }
    }
    const out = await inner(params, ctx, { identity, callerProject, callerProjectRoot });
    if (!outputInProject(out, callerProject, deps.projectOf)) throw new FnRpcError('internal', 'internal error');
    return out;
  };
}

export function allowedMethods(): Set<string> { return new Set(SOCKET_ALLOWLIST); }

/** Checks every component's methods against the allowlist and returns the components with their non-fn methods
 *  wrapped. Throws SocketAllowlistError (→ daemon start failure) on any unlisted method, or `fn.*` outside `fn`. */
export function guardComponents<C extends RpcComponent>(components: C[], deps: WrapDeps, gates: Gates = CLOSED_GATES): C[] {
  const bad: string[] = [];
  for (const c of components) {
    for (const m of Object.keys(c.rpc ?? {})) {
      if (!SOCKET_ALLOWLIST.has(m)) bad.push(`${c.name}:${m}`);
      else if (c.name !== FN_COMPONENT && m.startsWith(`${FN_COMPONENT}.`)) bad.push(`${c.name}:${m}`);
      else if (c.name === FN_COMPONENT && !m.startsWith(`${FN_COMPONENT}.`)) bad.push(`${c.name}:${m}`);
    }
  }
  if (bad.length) throw new SocketAllowlistError(`RPC methods not allowed on the daemon socket: ${bad.join(', ')}`);
  return components.map((c) => {
    if (c.name === FN_COMPONENT || !c.rpc) return c;
    const rpc: Record<string, Inner> = {};
    for (const [m, f] of Object.entries(c.rpc)) rpc[m] = wrapComponentMethod(m, COMPONENT_METHODS[m], f, deps, gates);
    return { ...c, rpc };
  });
}

/** Post-registration check of the complete handler map (`DaemonOptions.onRegistered`, added in Task 5). */
export function assertHandlerSet(handlers: Record<string, unknown>): void {
  const extra = Object.keys(handlers).filter((m) => !SOCKET_ALLOWLIST.has(m));
  if (extra.length) throw new SocketAllowlistError(`RPC methods not allowed on the daemon socket: ${extra.join(', ')}`);
}
