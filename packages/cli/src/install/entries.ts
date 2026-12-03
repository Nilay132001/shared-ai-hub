// packages/cli/src/install/entries.ts — exactly what AI Hub adds to each user-level config (spec §10, master plan 12.2).
// Hook command lines mirror M2 Task 2.12 `HookCommand` byte for byte (Codex trust is bound to each hook's hash), and
// carry no secret, canary, time or per-run value. Cursor hooks are BLOCKED on the unrun Cursor M0 phases.
import { join } from 'node:path';
import type { App } from '../../../core/src/types.ts';

export type { App };
export type TargetId = 'claude-settings' | 'codex-hooks' | 'codex-config' | 'cursor-hooks' | 'cursor-mcp';

export const TARGETS: Readonly<Record<TargetId, { rel: string[]; format: 'json' | 'toml' }>> = Object.freeze({
  'claude-settings': { rel: ['.claude', 'settings.json'], format: 'json' },
  'codex-hooks': { rel: ['.codex', 'hooks.json'], format: 'json' },
  'codex-config': { rel: ['.codex', 'config.toml'], format: 'toml' },
  'cursor-hooks': { rel: ['.cursor', 'hooks.json'], format: 'json' },
  'cursor-mcp': { rel: ['.cursor', 'mcp.json'], format: 'json' },
});
export const targetPath = (home: string, t: TargetId): string => join(home, ...TARGETS[t].rel);

/** M2 Task 2.12 `HookCommand.events`. */
export const HOOK_EVENTS: Readonly<Record<App, readonly string[]>> = Object.freeze({
  claude: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'],
  codex: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd'],
  cursor: [],
});

/** POSIX single quoting, as `HookCommand.quote`. */
export const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** `HookCommand.line`: null for a relative binary, a Cursor event or an unknown event. */
export function hookLine(binary: string, app: App, event: string): string | null {
  if (!binary.startsWith('/') || !HOOK_EVENTS[app].includes(event)) return null;
  return `${shQuote(binary)} --app ${app} --event ${event}`;
}

// Handler shapes as M0 measured them firing (lab/configs.ts): Claude matcher "*" on every event; Codex has no matcher
// on UserPromptSubmit / Stop and caps the SessionEnd timeout. Timeouts are fixed (never per run).
const CODEX_NO_MATCHER = new Set(['UserPromptSubmit', 'Stop']);
export const HOOK_TIMEOUT_S = 10;
const CODEX_SHORT = new Set(['SessionEnd']);

export function hookGroup(binary: string, app: 'claude' | 'codex', event: string): Record<string, unknown> {
  const command = hookLine(binary, app, event);
  if (command === null) throw new Error(`no hook line for ${app} ${event}`);
  const handler = { type: 'command', command, timeout: app === 'codex' && CODEX_SHORT.has(event) ? 3 : HOOK_TIMEOUT_S };
  return app === 'codex' && CODEX_NO_MATCHER.has(event) ? { hooks: [handler] } : { matcher: '*', hooks: [handler] };
}

export const MCP_NAME = 'aihub';
export const mcpServer = (mcpBinary: string, client: App): Record<string, unknown> => ({ command: mcpBinary, args: ['--client', client] });

/** Claude's user-scope MCP servers live in ~/.claude.json, a restricted path the hub never writes: a Nilay step. */
export const claudeMcpCommand = (mcpBinary: string): string =>
  `claude mcp add --scope user ${MCP_NAME} -- ${shQuote(mcpBinary)} --client claude`;
