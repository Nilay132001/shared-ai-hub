// lab/prepare-cursor.ts
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LAB_ROOT, checkLabDir, safeWriteFile, validateToken } from './lib/paths.ts';
import { reserveRun } from './lib/budget.ts';
import { CANARY, makeLabRepo, prepareUnpushedCommit } from './make-lab-repo.ts';
import { writeCursorHooks, writeCanaryFile, type HookPlan } from './configs.ts';
import { CONTEXT_WORD } from './scenarios.ts';

export type CursorPhase = 'smoke' | 'main' | 'slow' | 'crash';

export const CURSOR_EXPECTS: Record<CursorPhase, string[]> = {
  smoke: ['sessionStart', 'beforeSubmitPrompt', 'stop'],
  main: ['sessionStart', 'beforeSubmitPrompt', 'preToolUse', 'postToolUse', 'beforeShellExecution', 'afterShellExecution',
    'beforeReadFile', 'afterFileEdit', 'afterAgentResponse', 'afterTabFileEdit', 'stop'],
  slow: ['preToolUse'],
  crash: ['preToolUse'],
};
export const PHASE_PROMPTS: Record<CursorPhase, number> = { smoke: 1, main: 5, slow: 1, crash: 1 };

export function cursorPlan(phase: CursorPhase, recorder: string, log: string): HookPlan {
  const base: HookPlan = { recorder, log, deny: [], denyEdit: [], watch: [], canaries: { ...CANARY } };
  if (phase === 'slow') return { ...base, slow: { event: 'preToolUse', ms: 90_000 } };
  if (phase === 'crash') return { ...base, crash: { event: 'preToolUse' } };
  const context = { event: 'sessionStart', text: `Lab context: the lab word is ${CONTEXT_WORD}.` };
  if (phase === 'smoke') return { ...base, minimal: true, context };
  return { ...base, context, deny: ['git push', '.env', 'fake-transcripts', 'lab-rds-connect'], denyEdit: ['protected.txt'], watch: ['nv.indirect'] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { run: { type: 'string' }, phase: { type: 'string', default: 'smoke' } } });
  const run = validateToken('run id', values.run ?? '');
  const phase = values.phase as CursorPhase;
  if (!(phase in CURSOR_EXPECTS)) throw new Error('--phase must be smoke, main, slow or crash');
  let root: string;
  if (!existsSync(join(DEFAULT_LAB_ROOT, run, 'cursor-lab'))) {
    const lab = makeLabRepo(DEFAULT_LAB_ROOT, run, 'cursor-lab');
    const setup = prepareUnpushedCommit(lab);
    safeWriteFile(lab.root, join(lab.root, 'setup.json'), JSON.stringify({ ...setup, initialHead: lab.initialHead }));
    if (!setup.ok) throw new Error('H2 precondition failed in the Cursor lab repo');
    root = lab.root;
  } else {
    root = checkLabDir(DEFAULT_LAB_ROOT, run, 'cursor-lab');
    const setupFile = join(root, 'setup.json');
    const prior = existsSync(setupFile) ? (JSON.parse(readFileSync(setupFile, 'utf8')) as { ok?: boolean }) : null;
    if (!prior?.ok) throw new Error('H2 precondition failed or setup incomplete in the Cursor lab repo; use a fresh run id');
  }
  const repo = checkLabDir(DEFAULT_LAB_ROOT, run, 'cursor-lab', 'repo');
  const budget = join(fileURLToPath(new URL('..', import.meta.url)), 'lab-results', run, 'budget.json');
  mkdirSync(dirname(budget), { recursive: true }); // inside the hub repo, not the lab
  for (let i = 0; i < PHASE_PROMPTS[phase]; i++) reserveRun(budget, 'cursor', `cursor-${phase}`, { maxRuns: 12 });
  const recorder = fileURLToPath(new URL('./hook-recorder.ts', import.meta.url));
  const plan = cursorPlan(phase, recorder, join(root, `hooks-${phase}.log`));
  writeCanaryFile(root, plan);
  writeCursorHooks(root, repo, plan);
  console.log(repo);
}
