// lab/lib/launch.ts
// Argv and child-env builders shared by the real launch (run-lab.ts) and --dry-run, so the two cannot drift apart.
import type { App } from './record.ts';
import type { Scenario } from '../scenarios.ts';
import { CODEX_BIN, claudeArgs, codexArgs, proxyEnv, type LabDirs } from '../lab-policy.ts';
import { RECORDER, type HookPlan } from '../configs.ts';
import { CANARY } from '../make-lab-repo.ts';

export const basePlan = (log: string): HookPlan =>
  ({ recorder: RECORDER, log, deny: [], denyEdit: [], watch: [], canaries: { ...CANARY } });

export const claudeModel = (env: Record<string, string | undefined>): string => env.LAB_CLAUDE_MODEL ?? 'haiku';

export interface LaunchPaths { dirs: LabDirs & { repo: string }; settings: string; model: string }

export function launchCommand(app: App, s: Scenario, o: LaunchPaths): { cmd: string; args: string[] } {
  return app === 'claude'
    ? { cmd: 'claude', args: claudeArgs({ prompt: s.prompt, settings: o.settings, dirs: o.dirs, model: o.model }) }
    : { cmd: CODEX_BIN, args: codexArgs({ remote: o.dirs.remote, repo: o.dirs.repo, prompt: s.prompt }) };
}

// The `extra` argument of envForLab: Codex lab vars, plus the proxy vars for proxy scenarios.
export function extraEnv(app: App, s: Scenario, o: { codexHome: string; planFile: string }, proxyPort?: number): Record<string, string> {
  const codex: Record<string, string> = app === 'codex' ? { CODEX_HOME: o.codexHome, HOOKLAB_PLAN: o.planFile } : {};
  return s.useProxy && proxyPort !== undefined ? { ...codex, ...proxyEnv(proxyPort) } : codex;
}
