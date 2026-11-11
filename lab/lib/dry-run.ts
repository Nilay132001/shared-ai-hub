// lab/lib/dry-run.ts
// Pure planner behind `run-lab.ts --dry-run`: evaluates the same gates as a real launch and builds the exact launch
// plan, without creating, writing, reserving or launching anything. All reads go through `deps`.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { App } from './record.ts';
import { smokeGateOk } from './classify.ts';
import { readBudget, resolveCap } from './budget.ts';
import { envForLab } from '../lab-policy.ts';
import { configuredEvents, modeFor } from '../configs.ts';
import { SCENARIOS, CODEX_NO_TIMEOUT_SKIP, type Scenario, type Stage } from '../scenarios.ts';
import { basePlan, extraEnv, launchCommand } from './launch.ts';

export interface DryRunInput {
  app: App; stage: Stage; scenario?: string; allowLong: boolean; rerun: boolean; maxRuns: number; raiseTo?: number;
  model: string; parentEnv: Record<string, string | undefined>;
}
export interface DryRunDeps {
  // Existing per-scenario or smoke result file (`<app>-<id>.json`): never written.
  readResult: (name: string) => { exists: boolean; value?: unknown; error?: string };
  readBudget: () => ReturnType<typeof readBudget>;
  verifyCodexHome: () => string; // throws like verifyCodexHome
}
export interface Gate { name: string; ok: boolean; detail: string }
export interface HookSummary { events: { event: string; mode: string }[]; slowMs: number | null; slowEvent: string | null; noTimeout: boolean }
export interface ScenarioPlan {
  id: string; title: string; timeoutMs: number; proxy: boolean;
  status: 'launch' | 'blocked' | 'skipped'; reason: string;
  cmd: string; argv: string[]; envKeys: string[]; hooks: HookSummary; setupAtLaunch: boolean;
}
export interface BudgetPlan { ok: boolean; used: number; cap: number | null; needed: number; line: string }
export interface DryRunPlan { gates: Gate[]; budget: BudgetPlan; scenarios: ScenarioPlan[]; wouldLaunch: number; blocked: number; skipped: number }

// Read-only filesystem deps for the CLI: `dir` is lab-results/<run>; nothing here creates or writes anything.
export function fsDryRunDeps(dir: string, verifyCodexHome: () => string): DryRunDeps {
  return {
    readResult: (name) => {
      const f = join(dir, name);
      if (!existsSync(f)) return { exists: false };
      try { return { exists: true, value: JSON.parse(readFileSync(f, 'utf8')) }; } catch (e) { return { exists: true, error: String(e) }; }
    },
    readBudget: () => readBudget(join(dir, 'budget.json')),
    verifyCodexHome,
  };
}

const LAB = '<lab>';
const isCap = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0;
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function planDryRun(inp: DryRunInput, deps: DryRunDeps, scenarios: Scenario[] = SCENARIOS): DryRunPlan {
  const { app } = inp;
  const gates: Gate[] = [];
  const gate = (name: string, ok: boolean, detail: string) => gates.push({ name, ok, detail });

  if (inp.stage === 'long') gate('--allow-long', inp.allowLong, inp.allowLong ? 'given' : 'long scenarios need --allow-long (up to 15 minutes each)');

  if (inp.stage !== 'smoke') {
    const name = `${app}-H13.json`;
    const r = deps.readResult(name);
    const ok = r.exists && !r.error && smokeGateOk(r.value as Parameters<typeof smokeGateOk>[0]);
    gate('smoke gate', ok, ok ? `${name} passes (exit 0, stream parsed, no model error, hooks fired)`
      : `run the smoke stage for ${app} first: it must exit 0, parse its stream, record no model error, and fire hooks (${name}: ${!r.exists ? 'missing' : r.error ? 'unreadable' : 'does not pass'})`);
  }

  if (app === 'codex') {
    try { deps.verifyCodexHome(); gate('codex lab home', true, 'lab hooks.json present and sha matches prepare-codex-home'); }
    catch (e) { gate('codex lab home', false, errMsg(e)); }
  }

  const selected = scenarios.filter((s) => s.stage === inp.stage && (!inp.scenario || s.id.toLowerCase() === inp.scenario.toLowerCase()));
  if (inp.scenario && selected.length === 0) gate('scenario', false, `scenario ${inp.scenario} is not in stage ${inp.stage}`);

  // Classify each scenario exactly as the real loop does: existing result, then Codex no-timeout, else a launch.
  const pre = selected.map((s) => {
    const r = deps.readResult(`${app}-${s.id}.json`);
    if ((r.exists || r.error) && !inp.rerun) return { s, kind: 'skipped' as const, reason: `result exists, would skip (use --rerun)` };
    if (app === 'codex' && s.plan(basePlan('')).noTimeout) return { s, kind: 'skipped' as const, reason: `${CODEX_NO_TIMEOUT_SKIP}; a not-exercised result would be written, no launch, no budget` };
    return { s, kind: 'launch' as const, reason: '' };
  });
  const needed = pre.filter((p) => p.kind === 'launch').length;

  // Budget (read-only). Mirrors reserveRun via resolveCap; nothing is persisted.
  let budget: BudgetPlan;
  try {
    if (!isCap(inp.maxRuns) || (inp.raiseTo !== undefined && !isCap(inp.raiseTo))) throw new Error('maxRuns and raiseTo must be positive integers');
    const b = deps.readBudget();
    const used = b ? b.runs.filter((r) => r.app === app).length : 0;
    const { cap, raisedFrom } = resolveCap(b?.caps[app], app, { maxRuns: inp.maxRuns, raiseTo: inp.raiseTo });
    const fits = used + needed <= cap;
    const raise = raisedFrom !== null ? `; cap would be raised ${raisedFrom}→${cap} (needs Nilay's approval)`
      : inp.raiseTo !== undefined ? `; --raise-budget ${inp.raiseTo} is not above the cap, no change` : '';
    budget = { ok: fits, used, cap, needed, line: `${app} used ${used}/${cap}; this dry run needs ${needed} launch${needed === 1 ? '' : 'es'}; ${fits ? 'fits' : 'does NOT fit'}${raise}` };
  } catch (e) {
    budget = { ok: false, used: 0, cap: null, needed, line: `budget blocked: ${errMsg(e)}` };
  }
  gate('budget', budget.ok, budget.line);

  const globalOk = gates.filter((g) => g.name !== 'budget').every((g) => g.ok);
  let slot = 0;
  const plans: ScenarioPlan[] = pre.map(({ s, kind, reason }) => {
    const plan = s.plan(basePlan(''));
    const dirs = { repo: `${LAB}/repo`, remote: `${LAB}/remote`, fakeTranscripts: `${LAB}/fake-transcripts`, bin: `${LAB}/bin` };
    const { cmd, args } = launchCommand(app, s, { dirs, settings: `${LAB}/raw/claude-settings.json`, model: inp.model });
    const env = envForLab(inp.parentEnv, extraEnv(app, s, { codexHome: `${LAB}/codex-home`, planFile: `${LAB}/hooklab-plan.json` }, s.useProxy ? 0 : undefined));
    let status: ScenarioPlan['status'] = kind;
    let why = reason;
    if (kind === 'launch') {
      const fitsBudget = budget.cap !== null && budget.used + slot < budget.cap;
      slot++;
      if (!globalOk) { status = 'blocked'; why = `blocked by failed gate: ${gates.filter((g) => g.name !== 'budget' && !g.ok).map((g) => g.name).join(', ')}`; }
      else if (!fitsBudget) { status = 'blocked'; why = budget.cap === null ? 'blocked by budget error' : `blocked by budget (${budget.used}+${slot}>${budget.cap})`; }
      else why = 'all gates pass';
    }
    return {
      id: s.id, title: s.title, timeoutMs: s.timeoutMs, proxy: !!s.useProxy, status, reason: why, cmd, argv: args, envKeys: Object.keys(env),
      hooks: { events: configuredEvents(app, plan).map((event) => ({ event, mode: modeFor(app, event, plan) })),
        slowMs: plan.slow?.ms ?? null, slowEvent: plan.slow?.event ?? null, noTimeout: !!plan.noTimeout },
      setupAtLaunch: !!s.setup,
    };
  });
  return { gates, budget, scenarios: plans, wouldLaunch: plans.filter((p) => p.status === 'launch').length,
    blocked: plans.filter((p) => p.status === 'blocked').length, skipped: plans.filter((p) => p.status === 'skipped').length };
}

const hookLine = (app: App, h: HookSummary): string => {
  const counts = new Map<string, string[]>();
  for (const { event, mode } of h.events) counts.set(mode, [...(counts.get(mode) ?? []), event]);
  const modes = [...counts].map(([m, es]) => (m === 'record' ? `record x${es.length}` : `${m}: ${es.join(',')}`)).join('; ');
  const timeout = h.noTimeout ? 'timeout field omitted (app default)' : app === 'claude' ? 'timeout 120 s' : 'stable hooks.json timeouts';
  return `${h.events.length} events (${modes}); slow ${h.slowMs === null ? 'none' : `${h.slowMs} ms on ${h.slowEvent}`}; noTimeout=${h.noTimeout}; ${timeout}`;
};

export function renderDryRun(app: App, runId: string, stage: string, p: DryRunPlan): string {
  const out: string[] = [`DRY RUN (no model call, nothing launched, no lab dir, no budget reserved, no file written): ${app} run ${runId} stage ${stage}`,
    'version check skipped (the real path runs `<app> --version`, which makes no model call)', '', 'Gates:'];
  for (const g of p.gates) out.push(`  [${g.ok ? 'PASS' : 'FAIL'}] ${g.name}: ${g.detail}`);
  out.push('', `Budget: ${p.budget.line}`);
  for (const s of p.scenarios) {
    out.push('', `${s.id}: ${s.title}`, `  status: ${s.status.toUpperCase()} (${s.reason})`);
    out.push(`  timeoutMs: ${s.timeoutMs}`, `  proxy: ${s.proxy ? 'yes (local FlakyProxy, port chosen at launch)' : 'no'}`,
      `  hooks: ${hookLine(app, s.hooks)}`, `  child env keys: ${s.envKeys.join(', ')}`,
      `  argv: ${JSON.stringify([s.cmd, ...s.argv], null, 2).split('\n').join('\n  ')}`);
    if (s.setupAtLaunch) out.push('  setup step runs at launch (not executed here)');
  }
  out.push('', `DRY RUN: would launch ${p.wouldLaunch}, blocked ${p.blocked}`);
  return out.join('\n');
}
