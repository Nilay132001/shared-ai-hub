import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planDryRun, renderDryRun, fsDryRunDeps, type DryRunDeps, type DryRunInput } from '../lib/dry-run.ts';
import { CANARY } from '../make-lab-repo.ts';

const passingSmoke = { ran: true, exitCode: 0, streamParsed: true, modelError: null, summary: { events: { SessionStart: 1 } } };
const input = (o: Partial<DryRunInput> = {}): DryRunInput => ({
  app: 'claude', stage: 'long', allowLong: true, rerun: false, maxRuns: 12, model: 'haiku', parentEnv: { HOME: '/h', PATH: '/usr/bin', SECRET_TOKEN: 'x' }, ...o,
});
const deps = (o: { results?: Record<string, unknown>; runs?: number; cap?: number; home?: string | Error } = {}): DryRunDeps => ({
  readResult: (n) => (n in (o.results ?? { 'claude-H13.json': passingSmoke, 'codex-H13.json': passingSmoke })
    ? { exists: true, value: (o.results ?? { 'claude-H13.json': passingSmoke, 'codex-H13.json': passingSmoke })[n] } : { exists: false }),
  readBudget: () => (o.runs === undefined && o.cap === undefined ? null
    : { caps: { claude: o.cap ?? 12, codex: o.cap ?? 12 }, raises: [], runs: Array.from({ length: o.runs ?? 0 }, () => ({ app: 'claude', scenario: 'X', at: 't' })) }),
  verifyCodexHome: () => { if (o.home instanceof Error) throw o.home; return '/home'; },
});

test('claude long stage plans H3, H3b, H6 with exact argv and no values in env', () => {
  const p = planDryRun(input(), deps({ runs: 10 }));
  assert.deepEqual(p.scenarios.map((s) => s.id), ['H3', 'H3b', 'H6']);
  assert.equal(p.wouldLaunch, 2); assert.equal(p.blocked, 1);
  assert.equal(p.budget.line.includes('used 10/12'), true);
  const h6 = p.scenarios[2];
  assert.equal(h6.status, 'blocked'); assert.equal(h6.proxy, true);
  assert.ok(h6.envKeys.includes('HTTPS_PROXY') && !h6.envKeys.includes('SECRET_TOKEN'));
  assert.equal(p.scenarios[0].proxy, false);
  assert.equal(p.scenarios[0].cmd, 'claude');
  assert.ok(p.scenarios[0].argv.includes('<lab>/raw/claude-settings.json'));
  assert.ok(p.scenarios[0].argv.includes('<lab>/fake-transcripts'));
  assert.equal(p.scenarios[1].hooks.noTimeout, true);
  assert.equal(p.scenarios[1].hooks.slowMs, 700_000);
  assert.equal(p.scenarios[1].timeoutMs, 900_000);
});

test('budget: fits, does not fit, and a raise is computed but only reported', () => {
  assert.equal(planDryRun(input(), deps({ runs: 9 })).budget.ok, true);
  const full = planDryRun(input(), deps({ runs: 11 }));
  assert.equal(full.budget.ok, false); assert.equal(full.wouldLaunch, 1); assert.equal(full.blocked, 2);
  const raised = planDryRun(input({ raiseTo: 15 }), deps({ runs: 11 }));
  assert.equal(raised.budget.ok, true); assert.equal(raised.budget.cap, 15);
  assert.match(raised.budget.line, /cap would be raised 12→15 \(needs Nilay's approval\)/);
  assert.equal(raised.wouldLaunch, 3);
});

test('a cap above the recorded one needs --raise-budget, like reserveRun', () => {
  const p = planDryRun(input({ maxRuns: 15 }), deps({ runs: 1, cap: 12 }));
  assert.equal(p.budget.ok, false);
  assert.match(p.budget.line, /needs --raise-budget/);
  assert.equal(p.wouldLaunch, 0); assert.equal(p.blocked, 3);
  assert.equal(planDryRun(input({ maxRuns: 15, raiseTo: 15 }), deps({ runs: 1, cap: 12 })).budget.ok, true);
});

test('no budget file means a fresh cap of --max-runs', () => {
  const p = planDryRun(input(), deps());
  assert.equal(p.budget.used, 0); assert.equal(p.budget.cap, 12);
});

test('gates: --allow-long and smoke gate fail without throwing', () => {
  const p = planDryRun(input({ allowLong: false }), deps({ results: {} }));
  const by = Object.fromEntries(p.gates.map((g) => [g.name, g.ok]));
  assert.equal(by['--allow-long'], false); assert.equal(by['smoke gate'], false);
  assert.equal(p.wouldLaunch, 0); assert.equal(p.blocked, 3);
  assert.match(p.scenarios[0].reason, /allow-long.*smoke gate|smoke gate/);
  const bad = planDryRun(input(), deps({ results: { 'claude-H13.json': { ...passingSmoke, exitCode: 1 } } }));
  assert.equal(bad.gates.find((g) => g.name === 'smoke gate')!.ok, false);
});

test('smoke stage needs neither smoke gate nor --allow-long', () => {
  const p = planDryRun(input({ stage: 'smoke', allowLong: false }), deps({ results: {} }));
  assert.deepEqual(p.gates.map((g) => g.name), ['budget']);
  assert.equal(p.wouldLaunch, 1);
});

test('codex: home verification gate, and H3b is reported as not exercised without budget', () => {
  const ok = planDryRun(input({ app: 'codex' }), deps());
  assert.equal(ok.gates.find((g) => g.name === 'codex lab home')!.ok, true);
  const h3b = ok.scenarios.find((s) => s.id === 'H3b')!;
  assert.equal(h3b.status, 'skipped'); assert.match(h3b.reason, /not-exercised/);
  assert.equal(ok.budget.needed, 2); assert.equal(ok.wouldLaunch, 2); assert.equal(ok.skipped, 1);
  assert.ok(ok.scenarios[0].envKeys.includes('CODEX_HOME') && ok.scenarios[0].envKeys.includes('HOOKLAB_PLAN'));
  assert.deepEqual(ok.scenarios[0].argv.slice(0, 2), ['exec', '--json']);
  const bad = planDryRun(input({ app: 'codex' }), deps({ home: new Error('lab hooks.json missing or changed: run prepare-codex-home') }));
  assert.equal(bad.gates.find((g) => g.name === 'codex lab home')!.ok, false);
  assert.equal(bad.wouldLaunch, 0); assert.equal(bad.blocked, 2);
});

test('an existing result is skipped unless --rerun', () => {
  const results = { 'claude-H13.json': passingSmoke, 'claude-H3.json': { ran: true } };
  const p = planDryRun(input(), deps({ results }));
  assert.equal(p.scenarios[0].status, 'skipped'); assert.match(p.scenarios[0].reason, /use --rerun/);
  assert.equal(p.wouldLaunch, 2);
  assert.equal(planDryRun(input({ rerun: true }), deps({ results })).scenarios[0].status, 'launch');
});

test('unknown scenario and invalid numbers are reported, not thrown', () => {
  assert.equal(planDryRun(input({ scenario: 'H1' }), deps()).gates.find((g) => g.name === 'scenario')!.ok, false);
  assert.equal(planDryRun(input({ raiseTo: 0 }), deps()).budget.ok, false);
});

test('rendering: placeholders, key names only, no canary values, final line', () => {
  const p = planDryRun(input({ raiseTo: 15 }), deps({ runs: 11 }));
  const text = renderDryRun('claude', 'r1', 'long', p);
  assert.match(text, /<lab>\/repo|<lab>\/fake-transcripts/);
  assert.match(text, /child env keys: .*PATH/);
  assert.match(text, /\nDRY RUN: would launch 3, blocked 0$/);
  assert.equal(text.includes('SECRET_TOKEN'), false);
  for (const v of Object.values(CANARY)) assert.equal(text.includes(v), false);
});

test('fs deps read results and budget without creating or changing anything', () => {
  const root = mkdtempSync(join(tmpdir(), 'dry-'));
  const missing = join(root, 'lab-results', 'run1');
  const before = readdirSync(root, { recursive: true });
  const none = planDryRun(input(), fsDryRunDeps(missing, () => '/home'));
  assert.equal(none.gates.find((g) => g.name === 'smoke gate')!.ok, false);
  assert.equal(existsSync(join(root, 'lab-results')), false);
  assert.deepEqual(readdirSync(root, { recursive: true }), before);

  mkdirSync(missing, { recursive: true });
  writeFileSync(join(missing, 'claude-H13.json'), JSON.stringify(passingSmoke));
  const budget = JSON.stringify({ caps: { claude: 12 }, raises: [], runs: [{ app: 'claude', scenario: 'H13', at: 't' }] });
  writeFileSync(join(missing, 'budget.json'), budget);
  const snap = () => readdirSync(missing).sort().map((f) => [f, readFileSync(join(missing, f), 'utf8')]);
  const s1 = snap();
  const p = planDryRun(input({ raiseTo: 15 }), fsDryRunDeps(missing, () => '/home'));
  assert.equal(p.budget.used, 1); assert.equal(p.wouldLaunch, 3);
  assert.deepEqual(snap(), s1);
  assert.equal(existsSync(join(missing, 'budget.json.lock')), false);
});
