// packages/daemon/src/takeover/rpc-handlers.ts — how M9's three functions are reached (contracts/m9-takeover.md §7,
// draft v3). m10-functions v5 §5a: `takeover_task`/`verify_context`/`health_check` are `fn.*` rows run through M10's
// `invoke`; the only M9 socket method is the wrapped agent-read `takeover.healthCheck`. Both paths hand M9 an
// `M9FnContext` built from the DERIVED identity and caller project (M10 §1; peer credentials from the m3 v6 handler
// ctx — "needs m3 v6"). Nothing here reads identity, cwd or session from the client's params: `input` carries only
// the function input (m10 §4.1 keys), and a claim only narrows.
// M9 has NO human-only function: edit-gate switch-on is Nilay's M5 policy step; M9 has no lease override and releases
// nothing beyond M5's decisions.
import { isAbsolute } from 'node:path';
import { APPS, type App } from '../../../core/src/types.ts';
import type { CallerIdentityInput, TakeoverRequest } from '../../../core/src/contracts/takeover.ts';
import { evaluateHealth, HEALTH_DEFAULTS } from './health.ts';
import type { Caller, TakeoverPorts } from './ports.ts';
import { decideTrust, takeoverTask, verifyContext } from './takeover.ts';

export type FnErrorCode = 'invalid-input' | 'worktree-unknown' | 'identity-mismatch';
export type MakeError = (code: FnErrorCode, message: string) => Error;
/** M9's projection of M10 v3 `CallerIdentity` + caller project (both DERIVED by the daemon; needs m3 v6 handler ctx). */
export interface M9FnContext {
  identity: { app: App | 'user' | 'unknown-agent'; proven: boolean; sessionId: string | null; cwd: string | null; mismatch: boolean };
  callerProjectRoot: string | null;           // M5 project root of identity.cwd, or null
  surface: 'mcp' | 'cli' | 'app';
}
export const TAKEOVER_COMPONENT_NAME = 'takeover';
/** m10 v5 §5a: the only M9 socket method is `takeover.healthCheck`, kind **agent-read**, wrapped by M10's
 *  `wrapComponentMethod` (identity from the m3 v6 ctx, caller project, path inputs and outputs checked). No content, no
 *  writes. `takeover_task` / `verify_context` are never on the socket (only `fn.*` through `invoke`). */
export const SOCKET_METHODS: readonly string[] = Object.freeze(['healthCheck']);
/** What M10's wrapper passes as the third handler argument (m10 v5 §5a), mapped by the binding to `M9FnContext`. */
export type WrappedCaller = unknown;

function parseApp(x: unknown, err: MakeError): App {
  if (typeof x !== 'string' || !(APPS as readonly string[]).includes(x)) throw err('invalid-input', 'app must be claude, codex or cursor');
  return x as App;
}
/** m10 v3 input key `worktree` (absolute); omitted → the DERIVED cwd (never a claimed one). */
function worktreeOf(input: Record<string, unknown>, ctx: M9FnContext, err: MakeError): string {
  const x = input.worktree ?? ctx.identity.cwd;
  if (typeof x !== 'string' || x === '' || !isAbsolute(x) || x.includes('\0')) throw err('invalid-input', 'worktree must be an absolute path');
  return x;
}
/** Derived identity → M9 identity input; `to` narrows a user's view; an agent may only take over for its own app. */
export function identityInput(ctx: M9FnContext, to: unknown, err: MakeError): { app: App; sessionId: string | null; identity: CallerIdentityInput } {
  const id = ctx.identity;
  const want = to === undefined || to === null ? null : parseApp(to, err);
  if (id.mismatch || id.app === 'unknown-agent' || !id.proven) {
    return { app: want ?? 'claude', sessionId: null, identity: { kind: 'unknown', proven: false, cwd: null, projectRoot: null } };
  }
  if (id.app === 'user') return { app: want ?? 'claude', sessionId: null, identity: { kind: 'user', proven: true, cwd: id.cwd, projectRoot: ctx.callerProjectRoot } };
  if (want !== null && want !== id.app) throw err('identity-mismatch', 'an agent can only take over for its own app');
  return { app: id.app, sessionId: id.sessionId, identity: { kind: 'agent', proven: true, cwd: id.cwd, projectRoot: ctx.callerProjectRoot } };
}

export function takeoverFunctions<E>(ports: TakeoverPorts<E>, err: MakeError) {
  return {
    async takeover_task(input: Record<string, unknown>, ctx: M9FnContext) {
      const c = identityInput(ctx, input.to, err);
      const req: TakeoverRequest = { worktreePath: worktreeOf(input, ctx, err), to: { app: c.app, sessionId: c.sessionId },
        surface: ctx.surface, identity: c.identity };
      if (input.maxBytes !== undefined) {
        if (!Number.isSafeInteger(input.maxBytes) || (input.maxBytes as number) < 1024 || (input.maxBytes as number) > 65_536) throw err('invalid-input', 'maxBytes must be 1024..65536');
        req.maxBytes = input.maxBytes as number;
      }
      const scoped = req.maxBytes === undefined ? ports : { ...ports, config: { ...ports.config, maxBytes: req.maxBytes } };
      const r = await takeoverTask(scoped, req);
      if (r.refusedBecause === 'worktree-unknown') throw err('worktree-unknown', 'not found');     // M10 → not-found
      return r;
    },
    async verify_context(input: Record<string, unknown>, ctx: M9FnContext) {
      const c = identityInput(ctx, undefined, err);
      const r = await verifyContext(ports, { worktreePath: worktreeOf(input, ctx, err), app: c.app, sessionId: c.sessionId, identity: c.identity });
      if (r.error === 'worktree-unknown') throw err('worktree-unknown', 'not found');
      return r;
    },
    /** Agent-callable, identity-checked, policy-filtered (coordinator ruling): the worktree must be in the caller's
     *  derived project, else `worktree-unknown` (no existence oracle). */
    async health_check(input: Record<string, unknown>, ctx: M9FnContext) {
      // Review I2: input and identity are decided BEFORE the path is resolved, so every later failure is the same
      // `worktree-unknown` whether or not the path exists (no existence oracle).
      const path = worktreeOf(input, ctx, err);
      const c = identityInput(ctx, input.app, err);
      const w = ports.resolveWorktree(path);
      if (w === null) throw err('worktree-unknown', 'not found');
      const freshMs = ports.config.hookFreshMs ?? HEALTH_DEFAULTS.hookFreshMs;
      const t = decideTrust(c.identity, { app: c.app, sessionId: c.sessionId }, w, ports.project(w).root, ports.recentSessions(w, c.app, ports.now() - freshMs));
      if (!t.sameProject) throw err('worktree-unknown', 'not found');
      const caller: Caller = { app: c.app, sessionId: t.sessionId, surface: ctx.surface, trust: t.trust, projectRoot: t.projectRoot };
      return evaluateHealth(await ports.healthInputs(w, caller), ports.now());
    },
  };
}

/** The `takeover` component's socket map (m10 v5 §5a): `healthCheck(params, ctx, caller)` with params
 *  `{worktreePath, app?}`; `toContext` (bound in 9.11) maps M10's wrapper caller (+ m3 v6 ctx) to `M9FnContext`. */
export function takeoverSocketMethods<E>(ports: TakeoverPorts<E>, err: MakeError,
  toContext: (ctx: unknown, caller: WrappedCaller) => M9FnContext) {
  const f = takeoverFunctions(ports, err);
  return {
    healthCheck: (params: Record<string, unknown>, ctx?: unknown, caller?: WrappedCaller) =>
      f.health_check({ worktree: params.worktreePath, app: params.app }, toContext(ctx, caller)),
  };
}
