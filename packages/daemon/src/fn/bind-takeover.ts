// packages/daemon/src/fn/bind-takeover.ts — M9's three rows through M10 (m10-functions v6 §1, §2; m9 §4a, §7). The
// M9FnContext is built from the DERIVED identity and caller project root only (never client params); `proven` passes
// through (M9 review M2). M9 audits takeover_task itself and returns `auditId` (D9); for verify_context M10 writes the
// one response record (D10). M9's thrown codes map to function codes (D11).
import type { M9FnContext, WrappedCaller } from '../takeover/rpc-handlers.ts';
import type { takeoverFunctions } from '../takeover/rpc-handlers.ts';
import type { FnContext, FnHandler, HandlerResult } from './invoke.ts';
import type { ComponentCaller } from './socket-allowlist.ts';

export type TakeoverFns = ReturnType<typeof takeoverFunctions>;

export function m9Context(c: { identity: FnContext['identity']; callerProjectRoot: string | null }): M9FnContext {
  const id = c.identity;
  return { identity: { app: id.app, proven: id.proven, sessionId: id.sessionId, cwd: id.cwd, mismatch: id.mismatch || id.nested },
    callerProjectRoot: c.callerProjectRoot, surface: id.surface };
}
const UNKNOWN: M9FnContext = Object.freeze({ identity: Object.freeze({ app: 'unknown-agent', proven: false, sessionId: null, cwd: null, mismatch: false }),
  callerProjectRoot: null, surface: 'mcp' }) as M9FnContext;
/** `toContext` of the takeover component: maps the wrapper's caller (third argument of `takeover.healthCheck`). */
export const toM9Context = (_ctx: unknown, caller: WrappedCaller): M9FnContext => {
  const c = caller as ComponentCaller | undefined;
  return c && c.identity ? m9Context(c) : UNKNOWN;
};

const CODES: Readonly<Record<string, HandlerResult>> = Object.freeze({
  'invalid-input': { ok: false, code: 'invalid-input' },
  'worktree-unknown': { ok: false, code: 'not-found' },
  'identity-mismatch': { ok: false, code: 'policy-denied', reason: 'identity-mismatch' },   // hidden as not-found for agents
});
function m9Failure(e: unknown): HandlerResult {
  const code = (e as { code?: unknown }).code;
  if (typeof code === 'string' && Object.hasOwn(CODES, code)) return CODES[code];
  throw e;                                                    // → internal (no detail leaves)
}

export function takeoverHandlers(f: TakeoverFns): { takeover_task: FnHandler; verify_context: FnHandler; health_check: FnHandler } {
  return {
    takeover_task: async (ctx, input) => {
      try {
        const r = await f.takeover_task(input, m9Context(ctx));
        if (r.auditId === null) return { ok: false, code: 'audit-failed' };          // M9 replaced the briefing; nothing leaves
        return { ok: true, data: r, items: [], redactions: 0, auditedAs: r.auditId };
      } catch (e) { return m9Failure(e); }
    },
    verify_context: async (ctx, input) => {
      try {
        const r = await f.verify_context(input, m9Context(ctx));
        const id = ctx.audit(r.briefingDelta ? 'content-response' : 'denied', [], r.briefingDelta?.bytes ?? 0, null);
        return { ok: true, data: r, items: [], redactions: 0, auditedAs: id };
      } catch (e) { return m9Failure(e); }
    },
    health_check: async (ctx, input) => {
      try { return { ok: true, data: await f.health_check(input, m9Context(ctx)), items: [], redactions: 0 }; }
      catch (e) { return m9Failure(e); }
    },
  };
}
