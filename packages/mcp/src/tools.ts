// packages/mcp/src/tools.ts — MCP tool definitions and tools/call mapping, GENERATED from the function table
// (contract m10-functions.md §3–§5). Transport-free: the SDK stdio server (main.ts, @modelcontextprotocol/sdk 1.32.2)
// uses exactly these two functions, so the tool list and results never depend on the SDK.
import { FUNCTION_BY_NAME, FUNCTIONS, rpcMethodOf, TRANSPORT_CODES } from '../../core/src/contracts/functions.ts';
import { localHealthFallback, safeWorktreeId } from '../../core/src/contracts/mcp-health.ts';
import type { App } from '../../core/src/types.ts';

export interface McpTool { name: string; description: string; inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; openWorldHint: false } }
export interface CallToolResult { content: { type: 'text'; text: string }[]; structuredContent?: unknown; isError: boolean }
export type Call = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export const MCP_SERVER_NAME = 'aihub';
const OFFLINE = new Set(['ENOENT', 'ECONNREFUSED', 'timeout', 'ECONNRESET', 'EPIPE']);

export function toolList(): McpTool[] {
  return FUNCTIONS.filter((r) => r.surfaces.includes('mcp')).map((r) => ({
    name: r.name, description: r.description, inputSchema: r.input as Record<string, unknown>,
    annotations: { readOnlyHint: !r.writes, openWorldHint: false },
  }));
}

export const isTool = (name: string): boolean => FUNCTION_BY_NAME.get(name)?.surfaces.includes('mcp') ?? false;

const errorResult = (code: string, message: string): CallToolResult =>
  ({ content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }], isError: true });

export async function callTool(name: string, args: unknown, client: App, call: Call, now: () => number, cwd: string): Promise<CallToolResult> {
  if (!isTool(name)) return errorResult('surface-not-allowed', 'surface-not-allowed');
  const params = { input: args ?? {}, caller: { surface: 'mcp', client, sessionId: null, cwd } };
  try {
    const res = await call(rpcMethodOf(name), params);
    return { content: [{ type: 'text', text: JSON.stringify(res) }], structuredContent: res, isError: false };
  } catch (e) {
    const code = (e as { code?: string }).code ?? 'internal';
    if (OFFLINE.has(code)) {
      if (name === 'health_check') {
        const a = (args as { app?: App } | undefined)?.app ?? client;
        const wt = (args as { worktree?: string } | undefined)?.worktree ?? cwd;
        const res = { v: 1, fn: 'health_check', fnVersion: 1, data: localHealthFallback(a, safeWorktreeId(wt), code, now()),
          meta: { auditId: null, caller: { app: client, proven: false, surface: 'mcp' }, redactions: 0, truncated: false, offline: true } };
        return { content: [{ type: 'text', text: JSON.stringify(res) }], structuredContent: res, isError: false };
      }
      return errorResult('daemon-unavailable', `daemon-unavailable: ${code}`);
    }
    if (TRANSPORT_CODES.includes(code)) return errorResult('internal', 'internal error');
    return errorResult(code, (e as { message?: string }).message ?? code);
  }
}
