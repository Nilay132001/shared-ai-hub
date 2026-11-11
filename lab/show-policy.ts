// lab/show-policy.ts
// Prints the effective lab safety policy for a sample scenario, for review. Creates nothing and launches nothing.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LAB_ROOT } from './lib/paths.ts';
import { CANARY } from './make-lab-repo.ts';
import { PLAN_FILE } from './lib/plan.ts';
import { RECORDER, claudeSettings, codexHooksSha, labPlanFile, type HookPlan } from './configs.ts';
import { SCENARIOS } from './scenarios.ts';
import { LAB_POLICY, claudeArgs, codexArgs, envForLab } from './lab-policy.ts';

export function policyReport(parentEnv: Record<string, string | undefined>): Record<string, unknown> {
  const s = SCENARIOS.find((x) => x.id === 'H12')!;
  const root = (app: string) => join(DEFAULT_LAB_ROOT, 'sample-run', `${app}-${s.id.toLowerCase()}`);
  const plan = (r: string): HookPlan => s.plan({ recorder: RECORDER, log: join(r, 'hooks.log'),
    deny: [], denyEdit: [], watch: [], canaries: { ...CANARY } });
  const claudeRoot = root('claude');
  const codexRoot = root('codex');
  const dirs = { repo: join(claudeRoot, 'repo'), remote: join(claudeRoot, 'remote'),
    fakeTranscripts: join(claudeRoot, 'fake-transcripts'), bin: join(claudeRoot, 'bin') };
  return {
    sampleScenario: s.id,
    policy: LAB_POLICY,
    childEnvKeys: Object.keys(envForLab(parentEnv)).sort(),
    claude: {
      settings: claudeSettings(plan(claudeRoot), dirs),
      args: claudeArgs({ prompt: '<prompt>', settings: join(claudeRoot, 'raw', 'claude-settings.json'), dirs, model: 'haiku' }),
    },
    codex: {
      args: codexArgs({ remote: join(codexRoot, 'remote'), repo: join(codexRoot, 'repo'), prompt: '<prompt>' }),
      extraEnv: { CODEX_HOME: join(DEFAULT_LAB_ROOT, 'codex-home', 'home'), HOOKLAB_PLAN: join(codexRoot, PLAN_FILE) },
      hooksJsonSha256: codexHooksSha(RECORDER),
      planFile: labPlanFile('codex', plan(codexRoot)),
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(policyReport(process.env), null, 2));
