// lab/configs.ts
import { join } from 'node:path';
import type { App, Mode } from './lib/record.ts';
import { ensureLabSubdir, safeWriteFile } from './lib/paths.ts';
import { claudePolicySettings } from './lab-policy.ts';

export interface HookPlan {
  recorder: string;
  log: string;
  deny: string[];
  denyEdit: string[];
  watch: string[];
  canaries: Record<string, string>;
  minimal?: boolean;
  slow?: { event: string; ms: number };
  crash?: { event: string };
  context?: { event: string; text: string };
  noTimeout?: boolean;
}

// Event names from each vendor's hook docs (2026-11-11). M0 classifies which actually fire.
export const EVENTS: Record<App, string[]> = {
  claude: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
    'PermissionDenied', 'PreCompact', 'Stop', 'StopFailure', 'SessionEnd'],
  codex: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse',
    'PreModelRequest', 'PostModelRequest', 'PreCompact', 'Stop', 'Interrupt', 'SessionEnd'],
  cursor: ['sessionStart', 'beforeSubmitPrompt', 'preToolUse', 'postToolUse', 'postToolUseFailure',
    'beforeShellExecution', 'afterShellExecution', 'beforeMCPExecution', 'afterMCPExecution',
    'beforeReadFile', 'afterFileEdit', 'afterAgentResponse', 'afterTabFileEdit', 'preCompact', 'stop', 'sessionEnd'],
};

export const MINIMAL_EVENTS: Record<App, string[]> = {
  claude: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
  codex: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
  cursor: ['sessionStart', 'beforeSubmitPrompt', 'preToolUse', 'postToolUse', 'stop'],
};

export const DENY_EVENTS: Record<App, string[]> = {
  claude: ['PreToolUse'],
  codex: ['PreToolUse'],
  cursor: ['preToolUse', 'beforeShellExecution', 'beforeReadFile'],
};

export const configuredEvents = (app: App, p: HookPlan): string[] => (p.minimal ? MINIMAL_EVENTS[app] : EVENTS[app]);

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export function hookCommand(app: App, event: string, p: HookPlan): string {
  let mode: Mode = 'record';
  const extra: string[] = [];
  if (p.slow?.event === event) { mode = 'sleep'; extra.push('--sleep-ms', String(p.slow.ms)); }
  else if (p.crash?.event === event) mode = 'crash';
  else if (p.context?.event === event) { mode = 'context'; extra.push('--context', p.context.text); }
  else if (DENY_EVENTS[app].includes(event) && (p.deny.length > 0 || p.denyEdit.length > 0)) {
    mode = 'deny';
    for (const d of p.deny) extra.push('--deny', d);
    for (const d of p.denyEdit) extra.push('--deny-edit', d);
  }
  for (const w of p.watch) extra.push('--watch', w);
  // Claude echoes the full hook command in deny results: nothing canary-related may be on argv (the recorder uses a fixed pattern).
  return ['node', p.recorder, '--app', app, '--event', event, '--log', p.log, '--mode', mode, ...extra].map(q).join(' ');
}

// The lab's own --settings file: the isolated safety policy (lab-policy.ts) plus the hooks under test.
export function claudeSettings(p: HookPlan, scenarioRoot: string): object {
  return {
    ...claudePolicySettings(scenarioRoot),
    hooks: Object.fromEntries(configuredEvents('claude', p).map((e) => [e, [{ matcher: '*', hooks: [
      p.noTimeout ? { type: 'command', command: hookCommand('claude', e, p) }
                  : { type: 'command', command: hookCommand('claude', e, p), timeout: 120 },
    ] }]])),
  };
}

// labBase is the scenario root: it is both the write boundary for the file and the sandbox's only writable dir.
export function writeClaudeSettings(labBase: string, dir: string, p: HookPlan): string {
  return safeWriteFile(labBase, join(dir, 'claude-settings.json'), JSON.stringify(claudeSettings(p, labBase), null, 2));
}

// TOML basic strings accept every escape JSON.stringify emits, so JSON-quoted strings are valid TOML strings.
export function codexHooksToml(p: HookPlan): string {
  const entries = configuredEvents('codex', p).map((e) => {
    const cmd = JSON.stringify(hookCommand('codex', e, p));
    const hook = p.noTimeout ? `{type = "command", command = ${cmd}}` : `{type = "command", command = ${cmd}, timeout = 120}`;
    return `${e} = [{matcher = "*", hooks = [${hook}]}]`;
  });
  return `{${entries.join(', ')}}`;
}

export function writeCursorHooks(labBase: string, repo: string, p: HookPlan): string {
  const dir = ensureLabSubdir(labBase, join(repo, '.cursor'));
  const hooks = Object.fromEntries(configuredEvents('cursor', p).map((e) => [e, [{ command: hookCommand('cursor', e, p) }]]));
  return safeWriteFile(labBase, join(dir, 'hooks.json'), JSON.stringify({ version: 1, hooks }, null, 2));
}
