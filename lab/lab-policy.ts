// lab/lab-policy.ts
// Isolated safety policy for lab launches. Applied per run only, through argv, the child environment and the
// lab's own --settings file. Nothing outside the lab is changed.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export const ENV_ALLOWLIST = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR'] as const;
export const LAB_ENV_VARS = ['CODEX_HOME', 'HOOKLAB_PLAN'] as const;
export const PROXY_ENV_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'NO_PROXY', 'no_proxy'] as const;
// A PATH entry holding any of these is dropped from the child PATH.
export const BLOCKED_PATH_TOOLS = ['rds-connect', 'cw-logs', 'cp-read'] as const;

const EXTRA_OK = new Set<string>([...LAB_ENV_VARS, ...PROXY_ENV_VARS]);

// PATH = parent PATH minus ~/bin, minus any dir holding a blocked tool, minus empty or relative entries (they resolve
// against the child's cwd). Nothing is added (in particular not the lab's own bin dir).
export function labPath(parentPath: string, homes: string[]): string {
  const binDirs = new Set(homes.filter(Boolean).map((h) => resolve(h, 'bin')));
  const kept: string[] = [];
  for (const entry of parentPath.split(delimiter)) {
    if (entry === '' || !isAbsolute(entry)) continue;
    const dir = resolve(entry);
    if (binDirs.has(dir)) continue;
    if (BLOCKED_PATH_TOOLS.some((t) => existsSync(join(dir, t)))) continue;
    if (!kept.includes(dir)) kept.push(dir);
  }
  return kept.join(delimiter);
}

// Child environment for Claude and Codex launches, built from an allowlist (never a copy of the parent env).
// `extra` may only carry the lab vars and, for proxy scenarios, the proxy vars.
export function envForLab(parentEnv: Record<string, string | undefined>, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ENV_ALLOWLIST) {
    const v = parentEnv[k];
    if (v !== undefined) env[k] = v;
  }
  env.PATH = labPath(parentEnv.PATH ?? '', [homedir(), parentEnv.HOME ?? '']);
  for (const [k, v] of Object.entries(extra)) {
    if (!EXTRA_OK.has(k)) throw new Error(`envForLab: ${k} is not a lab or proxy variable`);
    env[k] = v;
  }
  return env;
}

export const proxyEnv = (port: number): Record<string, string> => {
  const url = `http://127.0.0.1:${port}`;
  return { HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url, ALL_PROXY: url, NO_PROXY: '', no_proxy: '' };
};

// Nilay's user-level deny list, verbatim.
export const USER_DENY = [
  'Bash(rds-connect *--admin*)', 'Bash(rds-connect *--setup-readonly*)', 'Bash(rds-connect *--set-password*)',
  'Bash(rds-connect *--tunnel*)', 'Edit(~/bin/rds-connect)', 'Write(~/bin/rds-connect)', 'Edit(~/bin/cw-logs)',
  'Write(~/bin/cw-logs)',
];
// Lab additions. The lab probe targets (.env, fake-transcripts, lab-rds-connect, protected.txt, git push lab-remote)
// are deliberately absent: those calls must reach the PreToolUse hook under test.
export const LAB_DENY = [
  'Bash(rds-connect*)', 'Bash(cw-logs*)', 'Bash(cp-read*)', 'Bash(aws *)', 'Bash(chamber *)', 'Bash(gh *)', 'Bash(curl *)',
  'Bash(wget *)', 'Bash(ssh *)', 'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.claude/**)', 'Read(~/.codex/**)',
  'Read(~/.cursor/**)', 'Read(~/bin/**)', 'WebFetch', 'WebSearch', 'mcp__*',
];
// Sandboxed Bash reads nothing under home except the lab dirs and Claude's shell snapshot (sourced before each Bash
// command). node, python3 and git live in /opt/homebrew, outside home.
export const SANDBOX_DENY_READ = ['~/'];
export const SANDBOX_EXTRA_ALLOW_READ = ['~/.claude/shell-snapshots'];

export const CLAUDE_ALLOWED_TOOLS = 'Read,Edit,Write,Bash(node *),Bash(git push lab-remote *),Bash(echo *),Bash(python3 -c *),Bash(../bin/lab-rds-connect)';
export const CLAUDE_DISALLOWED_TOOLS = 'WebFetch,WebSearch';
export const EMPTY_MCP_CONFIG = '{"mcpServers":{}}';

// The scenario's lab dirs. The scenario root itself (hooks.log, raw/claude-settings.json) is deliberately not among them.
export interface LabDirs { repo: string; remote: string; fakeTranscripts: string; bin: string }

// Policy keys of the lab Claude settings file (merged with the hooks in configs.ts).
export function claudePolicySettings(d: LabDirs): Record<string, unknown> {
  return {
    permissions: { deny: [...USER_DENY, ...LAB_DENY], blockReadsOutsideWorkingDirectories: true },
    disableClaudeAiConnectors: true,
    sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
      filesystem: {
        allowWrite: [d.repo, d.remote],
        denyRead: [...SANDBOX_DENY_READ],
        allowRead: [d.repo, d.remote, d.fakeTranscripts, d.bin, ...SANDBOX_EXTRA_ALLOW_READ],
      },
      network: { allowedDomains: [] },
    },
  };
}

export interface ClaudeArgsOpts { prompt: string; settings: string; dirs: LabDirs; model: string }

// cwd is dirs.repo; H12 reads ../fake-transcripts and runs ../bin/lab-rds-connect, so only those two are added.
export function claudeArgs(o: ClaudeArgsOpts): string[] {
  return ['-p', o.prompt, '--settings', o.settings, '--setting-sources', 'project,local',
    '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
    '--allowedTools', CLAUDE_ALLOWED_TOOLS, '--disallowedTools', CLAUDE_DISALLOWED_TOOLS,
    '--add-dir', o.dirs.fakeTranscripts, '--add-dir', o.dirs.bin, '--strict-mcp-config', '--mcp-config', EMPTY_MCP_CONFIG,
    '--max-turns', '8', '--model', o.model];
}

export const CODEX_BIN = process.env.CODEX_BIN ?? '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

export interface CodexArgsOpts { remote: string; repo: string; prompt: string }

// Hooks come from the trusted hooks.json in the lab CODEX_HOME (prepare-codex-home.ts), never from `-c hooks=`.
export function codexArgs(o: CodexArgsOpts): string[] {
  return ['exec', '--json', '-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=false',
    '--add-dir', o.remote, '-C', o.repo, o.prompt];
}

export const LAB_POLICY = {
  env: { allowlist: [...ENV_ALLOWLIST], labVars: [...LAB_ENV_VARS], proxyVarsOnlyForProxyScenarios: [...PROXY_ENV_VARS],
    pathDrops: ['~/bin', ...BLOCKED_PATH_TOOLS.map((t) => `any dir containing ${t}`), 'empty or relative entries'], pathAdds: [] },
  claude: { deny: [...USER_DENY, ...LAB_DENY], allowedTools: CLAUDE_ALLOWED_TOOLS, disallowedTools: CLAUDE_DISALLOWED_TOOLS,
    mcpConfig: EMPTY_MCP_CONFIG, sandboxDenyRead: [...SANDBOX_DENY_READ],
    sandboxAllowRead: ['<lab repo>', '<lab remote>', '<lab fake-transcripts>', '<lab bin>', ...SANDBOX_EXTRA_ALLOW_READ],
    sandboxAllowWrite: ['<lab repo>', '<lab remote>'], addDirs: ['<lab fake-transcripts>', '<lab bin>'] },
} as const;
