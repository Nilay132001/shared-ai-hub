// packages/core/src/security/taint.ts — Task 5.2: session taint (spec §7.1 step 2). A session is tainted from its first
// production-tool run (structured or Codex text-form), secret-file read or secret-pattern tool output, and from any hook
// flag or marker M2 wrote (m2-formats.md §1 flags, §2 marker). Monotone: nothing untaints. Contract: m5-policy.md §3.
// Detection is pattern-based and best effort (spec §11); the tool output it scans is transient and never stored.
import { eventId } from '../ids.ts';
import { isSecretPath, normalizePath } from '../pathclass.ts';
import { redactForRelease } from '../redact.ts';
import type { RedactClass } from '../redact.ts';
import type { App } from '../types.ts';
import { extractTextFormCalls, scanCommand, scanTextFormCall } from './command-scan.ts';
import type { ScanRules } from './command-scan.ts';

export type TaintReason = 'production-tool' | 'production-tool-text-form' | 'production-mcp' | 'secret-file-read'
  | 'secret-pattern-output' | 'hook-flag' | 'manual';
export interface TaintTrigger {
  reason: TaintReason; offset: number | null; at: number | null; spoolEventId: string | null;
  detail: { tool?: string; pattern?: string; classes?: string[] };     // names only, never values
}
export interface TaintState { v: 1; tainted: boolean; fromOffset: number | null; fromAt: number | null; triggers: TaintTrigger[] }
export interface TaintInput {
  offset: number; at: number | null; kind: string; text: string | null;
  tool: { name: string; form: 'structured' | 'text-form'; command: string | null; paths: string[]; toolUseId: string | null;
          mcp: { server: string; tool: string } | null } | null;
  toolOutput: string | null;
}
/** `productionMcpServers`: MCP servers whose calls count as production access (policy-settings, review I4). */
export interface TaintRules extends ScanRules { productionMcpServers: readonly string[] }

/** MCP server of a tool call: the M4 `mcp` field, else the `mcp__<server>__<tool>` naming convention. */
export function mcpServerOf(t: NonNullable<TaintInput['tool']>): string | null {
  if (t.mcp != null) return t.mcp.server;
  const m = /^mcp__([^_](?:[^_]|_(?!_))*)__/.exec(t.name);
  return m ? m[1] : null;
}
export interface SpoolView { id: string; at: number; event: string; flags: readonly string[] }
export interface TaintMarkerView { v: 1; app: App; sessionId: string; at: number; reasons: readonly string[] }
export interface TaintTracker {
  observe(r: TaintInput): { tainted: boolean; newTriggers: TaintTrigger[] };
  observeSpool(e: SpoolView): TaintTrigger[];
  observeMarker(m: TaintMarkerView): TaintTrigger[];
  isTainted(offset: number, at: number | null): boolean;
  state(): TaintState;
}

export const MAX_TRIGGERS = 50;
/** Redaction classes that mean "a secret was in the output". Home paths, hosts and emails alone do not taint. */
const SECRET_CLASSES: readonly RedactClass[] = ['token', 'key', 'connection-string', 'vendored'];
const NO_CTX = { homeDir: '/nonexistent-home', extraHosts: [] as string[] };

export function emptyTaint(): TaintState { return { v: 1, tainted: false, fromOffset: null, fromAt: null, triggers: [] }; }

export function createTaintTracker(s: { app: App; sessionId: string }, rules: TaintRules, prior: TaintState | null): TaintTracker {
  const st: TaintState = prior ? { ...prior, triggers: [...prior.triggers] } : emptyTaint();
  const toolUses = new Map<string, number>();                 // toolUseId → record offset
  const pending: SpoolView[] = [];                            // flagged spool events not yet linked to a record
  const linked = new Set<string>();                           // spool ids already linked

  const add = (t: TaintTrigger, out: TaintTrigger[]) => {
    if (t.offset !== null && (st.fromOffset === null || t.offset < st.fromOffset)) st.fromOffset = t.offset;
    if (t.offset === null && t.at !== null && (st.fromAt === null || t.at < st.fromAt)) st.fromAt = t.at;
    st.tainted = st.fromOffset !== null || st.fromAt !== null;
    if (st.triggers.length < MAX_TRIGGERS) st.triggers.push(t);
    out.push(t);
  };
  const isTainted = (offset: number, at: number | null) =>
    (st.fromOffset !== null && offset >= st.fromOffset) || (st.fromAt !== null && (at === null || at >= st.fromAt));
  const flagTools = (flags: readonly string[]) => flags.filter((f) => f.startsWith('production-tool:')).map((f) => f.slice(16));
  const matches = (e: SpoolView, toolUseId: string) => {
    try { return eventId(s.app, s.sessionId, e.event, { recordId: toolUseId }) === e.id; } catch { return false; }
  };

  return {
    observe(r) {
      const out: TaintTrigger[] = [];
      const at = r.at;
      const t = r.tool;
      if (t !== null) {
        const reason: TaintReason = t.form === 'text-form' ? 'production-tool-text-form' : 'production-tool';
        if (t.command !== null && t.command !== '') {
          const sc = t.form === 'text-form' ? scanTextFormCall(t.command, rules) : scanCommand(t.command, rules);
          for (const tool of sc.productionTools) add({ reason, offset: r.offset, at, spoolEventId: null, detail: { tool } }, out);
          for (const pattern of sc.secretPatterns) add({ reason: 'secret-file-read', offset: r.offset, at, spoolEventId: null, detail: { pattern } }, out);
        }
        const server = mcpServerOf(t);
        if (server !== null && rules.productionMcpServers.some((x) => x.toLowerCase() === server.toLowerCase())) {
          add({ reason: 'production-mcp', offset: r.offset, at, spoolEventId: null, detail: { tool: `mcp:${server}` } }, out);
        }
        for (const p of t.paths) {
          const n = normalizePath(p, '/');
          const hit = rules.secretPatterns.find((pat) => isSecretPath(n, [pat]));
          if (hit !== undefined) add({ reason: 'secret-file-read', offset: r.offset, at, spoolEventId: null, detail: { pattern: hit } }, out);
        }
        if (t.toolUseId !== null) {
          toolUses.set(t.toolUseId, r.offset);
          for (let i = pending.length - 1; i >= 0; i--) {
            const e = pending[i];
            if (!matches(e, t.toolUseId)) continue;
            pending.splice(i, 1);
            linked.add(e.id);
            add({ reason: 'hook-flag', offset: r.offset, at, spoolEventId: e.id, detail: { tool: flagTools(e.flags)[0] } }, out);
          }
        }
      }
      if (r.text !== null && r.text.includes('[external_agent_tool_call:')) {
        for (const body of extractTextFormCalls(r.text)) {
          const sc = scanTextFormCall(body, rules);
          for (const tool of sc.productionTools) add({ reason: 'production-tool-text-form', offset: r.offset, at, spoolEventId: null, detail: { tool } }, out);
          for (const pattern of sc.secretPatterns) add({ reason: 'secret-file-read', offset: r.offset, at, spoolEventId: null, detail: { pattern } }, out);
        }
      }
      if (r.toolOutput !== null && r.toolOutput !== '') {
        const red = redactForRelease(r.toolOutput, NO_CTX);
        const classes = SECRET_CLASSES.filter((c) => (red.classes[c] ?? 0) > 0);
        if (classes.length > 0) add({ reason: 'secret-pattern-output', offset: r.offset, at, spoolEventId: null, detail: { classes } }, out);
      }
      return { tainted: isTainted(r.offset, r.at), newTriggers: out };
    },
    observeSpool(e) {
      const out: TaintTrigger[] = [];
      if (linked.has(e.id)) return out;
      const tools = flagTools(e.flags);
      if (tools.length === 0 && !e.flags.includes('tainted')) return out;
      for (const [id, offset] of toolUses) {
        if (!matches(e, id)) continue;
        linked.add(e.id);
        add({ reason: 'hook-flag', offset, at: e.at, spoolEventId: e.id, detail: { tool: tools[0] } }, out);
        return out;
      }
      // Not linked to a record (yet): taint everything at or after the event's time (conservative, m5-policy.md §3).
      if (tools.length > 0) pending.push(e);
      add({ reason: 'hook-flag', offset: null, at: e.at, spoolEventId: e.id, detail: tools.length > 0 ? { tool: tools[0] } : {} }, out);
      return out;
    },
    observeMarker(m) {
      const out: TaintTrigger[] = [];
      if (m.v !== 1 || m.app !== s.app || m.sessionId !== s.sessionId) return out;
      // The marker's `at` is the time of the LAST merge, so it gives no start point: the whole session is tainted.
      if (st.fromOffset !== 0) add({ reason: 'hook-flag', offset: 0, at: null, spoolEventId: null, detail: { tool: m.reasons.map((x) => x.replace(/^production-tool:/, ''))[0] } }, out);
      return out;
    },
    isTainted,
    state: () => ({ ...st, triggers: [...st.triggers] }),
  };
}
