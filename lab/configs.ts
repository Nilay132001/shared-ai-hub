// lab/configs.ts
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { App, Mode } from './lib/record.ts';
import type { LabPlanFile } from './lib/plan.ts';
import { ensureLabSubdir, safeWriteFile } from './lib/paths.ts';
import { claudePolicySettings, type LabDirs } from './lab-policy.ts';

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

export const RECORDER = fileURLToPath(new URL('./hook-recorder.ts', import.meta.url));

export function modeFor(app: App, event: string, p: HookPlan): Mode {
  if (p.slow?.event === event) return 'sleep';
  if (p.crash?.event === event) return 'crash';
  if (p.context?.event === event) return 'context';
  if (DENY_EVENTS[app].includes(event) && (p.deny.length > 0 || p.denyEdit.length > 0)) return 'deny';
  return 'record';
}

export function hookCommand(app: App, event: string, p: HookPlan): string {
  const mode = modeFor(app, event, p);
  const extra: string[] = [];
  if (mode === 'sleep') extra.push('--sleep-ms', String(p.slow!.ms));
  else if (mode === 'context') extra.push('--context', p.context!.text);
  else if (mode === 'deny') {
    for (const d of p.deny) extra.push('--deny', d);
    for (const d of p.denyEdit) extra.push('--deny-edit', d);
  }
  for (const w of p.watch) extra.push('--watch', w);
  // Claude echoes the full hook command in deny results: nothing canary-related may be on argv (the recorder uses a fixed pattern).
  return ['node', p.recorder, '--app', app, '--event', event, '--log', p.log, '--mode', mode, ...extra].map(q).join(' ');
}

// The lab's own --settings file: the isolated safety policy (lab-policy.ts) plus the hooks under test.
export function claudeSettings(p: HookPlan, dirs: LabDirs): object {
  return {
    ...claudePolicySettings(dirs),
    hooks: Object.fromEntries(configuredEvents('claude', p).map((e) => [e, [{ matcher: '*', hooks: [
      p.noTimeout ? { type: 'command', command: hookCommand('claude', e, p) }
                  : { type: 'command', command: hookCommand('claude', e, p), timeout: 120 },
    ] }]])),
  };
}

// labBase (the scenario root) bounds where this file may be written; the sandbox itself only gets `dirs`.
export function writeClaudeSettings(labBase: string, dir: string, p: HookPlan, dirs: LabDirs): string {
  return safeWriteFile(labBase, join(dir, 'claude-settings.json'), JSON.stringify(claudeSettings(p, dirs), null, 2));
}

// Codex: ONE stable handler per event in an isolated CODEX_HOME, reviewed and trusted once via /hooks. The text must be
// byte-identical across runs (no per-run log, mode or canary): per-run behaviour comes from the plan file instead.
const CODEX_NO_MATCHER = new Set(['UserPromptSubmit', 'Stop', 'Interrupt']);
const CODEX_SHORT_TIMEOUT = new Set(['SessionEnd', 'Interrupt']); // Codex caps these handlers' timeout

export function codexHooksJson(recorder: string): string {
  const hooks = Object.fromEntries(EVENTS.codex.map((e) => {
    const handler = { type: 'command', command: `node ${q(recorder)} --app codex --event ${e}`, timeout: CODEX_SHORT_TIMEOUT.has(e) ? 3 : 120 };
    return [e, [CODEX_NO_MATCHER.has(e) ? { hooks: [handler] } : { matcher: '*', hooks: [handler] }]];
  }));
  return `${JSON.stringify({ hooks }, null, 2)}\n`;
}

export const codexHooksSha = (recorder: string): string => createHash('sha256').update(codexHooksJson(recorder)).digest('hex');

// Per-run plan for the stable Codex hooks. Only configured events get a mode; the others stay inert.
export function labPlanFile(app: App, p: HookPlan): LabPlanFile {
  return {
    app, log: p.log,
    modes: Object.fromEntries(configuredEvents(app, p).map((e) => [e, modeFor(app, e, p)])),
    deny: [...p.deny], denyEdit: [...p.denyEdit], watch: [...p.watch],
    slow: p.slow ?? null, crash: p.crash ?? null, context: p.context ?? null,
  };
}

export function writeCursorHooks(labBase: string, repo: string, p: HookPlan): string {
  const dir = ensureLabSubdir(labBase, join(repo, '.cursor'));
  const hooks = Object.fromEntries(configuredEvents('cursor', p).map((e) => [e, [{ command: hookCommand('cursor', e, p) }]]));
  return safeWriteFile(labBase, join(dir, 'hooks.json'), JSON.stringify({ version: 1, hooks }, null, 2));
}
