// packages/mcp/src/main.ts — `aihub-mcp --client <claude|codex|cursor>`: stdio MCP server → daemon socket.
// Never registers itself in any app's MCP config (that is M12, approval-gated). Transport = @modelcontextprotocol/sdk
// 1.32.2 stdio (approved 2026-12-02); tools/list and tools/call come from tools.ts (transport-free).
import { hubHome } from '../../core/src/paths.ts';
import { isApp } from '../../core/src/types.ts';
import { MCP_HELLO_INTERVAL_MS } from '../../core/src/contracts/mcp-health.ts';
import { MCP_HELLO_METHOD } from '../../core/src/contracts/functions.ts';
import { rpcCall } from '../../daemon/src/client.ts';
import { daemonPaths } from '../../daemon/src/daemon-paths.ts';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ErrorCode, LATEST_PROTOCOL_VERSION, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { callTool, isTool, MCP_SERVER_NAME, toolList } from './tools.ts';

export const AIHUB_MCP_VERSION = '0.10.0';

function parseClient(argv: string[]): string | null {
  const i = argv.indexOf('--client');
  return i >= 0 && argv.length === 2 && isApp(argv[i + 1]) ? argv[i + 1] : null;
}

async function main(): Promise<number> {
  const client = parseClient(process.argv.slice(2));
  if (!client || !isApp(client)) { process.stderr.write('usage: aihub-mcp --client claude|codex|cursor\n'); return 64; }
  const sock = daemonPaths(hubHome()).socket;
  const call = (method: string, params: Record<string, unknown>) => rpcCall(sock, method, params, 10_000);
  const hello = () => { call(MCP_HELLO_METHOD, { client, pid: process.pid, protocolVersion: LATEST_PROTOCOL_VERSION }).catch(() => {}); };
  hello();
  setInterval(hello, MCP_HELLO_INTERVAL_MS).unref();
  const server = new Server({ name: MCP_SERVER_NAME, version: AIHUB_MCP_VERSION }, { capabilities: { tools: { listChanged: false } } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList() }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (!isTool(req.params.name)) throw new McpError(ErrorCode.InvalidParams, 'unknown tool');     // contract §3: -32602
    return callTool(req.params.name, req.params.arguments ?? {}, client, call, Date.now, process.cwd()) as never;
  });
  const closed = new Promise<void>((resolve) => { server.onclose = () => resolve(); });
  process.stdin.on('end', () => { void server.close(); });
  await server.connect(new StdioServerTransport());
  await closed;
  return 0;
}

process.exitCode = await main();
