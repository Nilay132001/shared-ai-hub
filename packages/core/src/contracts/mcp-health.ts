// packages/core/src/contracts/mcp-health.ts — the 9.9 `mcp-connectivity` check M10 computes (contract
// m10-functions.md §4.4) and the report both the CLI and aihub-mcp return when the daemon is down. Shapes, check ids,
// order and failure reasons follow m9-takeover.md draft v1 §4 (HealthReportV1); M9 owns them.
import { worktreeId } from '../ids.ts';
import type { App } from '../types.ts';

export const MCP_HELLO_INTERVAL_MS = 60_000;
export const MCP_HELLO_FRESH_MS = 120_000;

export interface HealthCheck { id: string; required: boolean; status: 'ok' | 'failed' | 'not-applicable'; evidence: string; reason: string | null }
export interface HealthReportV1 { v: 1; app: App; worktreeId: string; overall: 'ok' | 'degraded'; checks: HealthCheck[];
  failed: string[]; checkedAt: number }

export interface McpCheckInput {
  target: App;
  caller: { app: string; proven: boolean; surface: string };
  viaMcpPid: number | null;          // the peer pid when the call came through aihub-mcp
  lastHello: number | null;          // last mcp_hello from an aihub-mcp of the target app
  registered: boolean;               // M12 install manifest has an `aihub` MCP entry for the target app
  now: number;
}

export function mcpConnectivityCheck(i: McpCheckInput): HealthCheck {
  const base = { id: 'mcp-connectivity', required: true };
  // viaMcpPid is set by invoke only when the PEER process is a proven aihub-mcp (never from a claimed surface)
  if (i.viaMcpPid !== null && i.caller.proven && i.caller.app === i.target) {
    return { ...base, status: 'ok', evidence: `call via aihub-mcp pid ${i.viaMcpPid}`, reason: null };
  }
  if (i.lastHello !== null && i.now - i.lastHello <= MCP_HELLO_FRESH_MS) {
    return { ...base, status: 'ok', evidence: `mcp_hello from aihub-mcp (${i.target}) ${i.now - i.lastHello} ms ago`, reason: null };
  }
  if (!i.registered) return { ...base, status: 'not-applicable', evidence: 'cli-fallback: daemon-socket', reason: null };
  return { ...base, status: 'failed', reason: 'mcp-ping-failed',
    evidence: i.lastHello === null ? 'aihub-mcp never sent mcp_hello' : `no mcp_hello for ${i.now - i.lastHello} ms` };
}

export const overallOf = (checks: HealthCheck[]): 'ok' | 'degraded' =>
  checks.every((c) => !c.required || c.status !== 'failed') ? 'ok' : 'degraded';
export const failedOf = (checks: HealthCheck[]): string[] => checks.filter((c) => c.required && c.status === 'failed').map((c) => c.id);

/** worktreeId (M1: sha256 of realpath) or '' when the path cannot be resolved. Reads the file system (realpath). */
export function safeWorktreeId(path: string): string {
  try { return worktreeId(path); } catch { return ''; }
}

/** Built by the CLI and by aihub-mcp themselves when the daemon socket does not answer (M9 §4 check order). */
export function localHealthFallback(app: App, wtId: string, errno: string, now: number): HealthReportV1 {
  const na = (id: string, required = true): HealthCheck => ({ id, required, status: 'not-applicable', evidence: 'daemon offline', reason: null });
  const checks: HealthCheck[] = [
    na('hook-availability'),
    { id: 'daemon-socket', required: true, status: 'failed', evidence: `rpc failed: ${errno}`, reason: 'socket-down' },
    { id: 'mcp-connectivity', required: true, status: 'failed', evidence: 'daemon offline', reason: 'mcp-ping-failed' },
    na('context-freshness'),
    na('isolation-layers', false),
  ];
  return { v: 1, app, worktreeId: wtId, overall: overallOf(checks), checks, failed: failedOf(checks), checkedAt: now };
}
