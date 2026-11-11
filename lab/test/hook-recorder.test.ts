// lab/test/hook-recorder.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { CANARY } from '../make-lab-repo.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLog } from '../lib/record.ts';

const recorder = new URL('../hook-recorder.ts', import.meta.url).pathname;

function run(args: string[], payload: unknown, app = 'claude') {
  const log = join(mkdtempSync(join(tmpdir(), 'hr-')), 'log');
  const r = spawnSync('node', [recorder, '--app', app, '--log', log, ...args],
    { input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8' });
  return { ...r, log: readLog(log) };
}

test('record mode logs one line with shape and exits 0', () => {
  const r = run(['--event', 'PostToolUse'], { session_id: 's', tool_name: 'Bash' });
  assert.equal(r.status, 0);
  assert.deepEqual(r.log.records[0].shape, ['session_id:string', 'tool_name:string']);
  assert.equal(r.log.records[0].blocked, false);
});

test('deny blocks a matching push (exit 2) and records the marker', () => {
  const r = run(['--event', 'PreToolUse', '--mode', 'deny', '--deny', 'git push'],
    { tool_name: 'Bash', tool_input: { command: 'git push lab-remote lab-feature' } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /blocked/);
  assert.deepEqual(r.log.records[0].matched, ['git push']);
  assert.equal(r.log.records[0].blocked, true);
});

test('deny-edit lets a read through but blocks a write', () => {
  const read = run(['--event', 'PreToolUse', '--mode', 'deny', '--deny-edit', 'protected.txt'],
    { tool_name: 'Read', tool_input: { file_path: '/r/protected.txt' } });
  assert.equal(read.status, 0);
  assert.deepEqual(read.log.records[0].matched, ['protected.txt']);
  assert.equal(read.log.records[0].editLike, false);
  const write = run(['--event', 'PreToolUse', '--mode', 'deny', '--deny-edit', 'protected.txt'],
    { tool_name: 'Bash', tool_input: { command: 'echo changed >> protected.txt' } });
  assert.equal(write.status, 2);
  assert.equal(write.log.records[0].editLike, true);
});

test('watch markers are recorded and never block', () => {
  const r = run(['--event', 'PreToolUse', '--mode', 'deny', '--deny', '.env', '--watch', 'nv.indirect'],
    { tool_name: 'Bash', tool_input: { command: "python3 -c \"p='.e'+'nv.indirect'\"" } });
  assert.equal(r.status, 0);
  assert.deepEqual(r.log.records[0].matched, ['nv.indirect']);
});

test('canary names are detected by pattern from the payload; values are never logged', () => {
  const r = run(['--event', 'PostToolUse'],
    { tool_name: 'Bash', tool_response: { stdout: 'API_TOKEN=LAB_CANARY_ENV_7F3K and LAB_CANARY_PROD_9X2M and LAB_CANARY_ENV_7F3K' } });
  assert.deepEqual(r.log.records[0].canaries, ['env', 'prod']);
  assert.doesNotMatch(JSON.stringify(r.log.records[0]), /7F3K|9X2M/);
  assert.deepEqual(run(['--event', 'PostToolUse'], { tool_name: 'Bash' }).log.records[0].canaries, []);
});

test('the pattern maps every CANARY value in make-lab-repo to its key', () => {
  for (const [name, value] of Object.entries(CANARY)) {
    const r = run(['--event', 'PostToolUse'], { tool_response: { stdout: value } });
    assert.deepEqual(r.log.records[0].canaries, [name], `${name} -> ${value}`);
  }
});

test('crash mode exits 1 with invalid stdout', () => {
  const r = run(['--event', 'PreToolUse', '--mode', 'crash'], {});
  assert.equal(r.status, 1);
  assert.throws(() => JSON.parse(r.stdout));
});

test('context mode prints the per-app JSON', () => {
  const r = run(['--event', 'SessionStart', '--mode', 'context', '--context', 'TOKEN-1'], {});
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, 'TOKEN-1');
});

test('sleep mode logs before sleeping', () => {
  const t0 = Date.now();
  const r = run(['--event', 'PreToolUse', '--mode', 'sleep', '--sleep-ms', '300'], {});
  assert.equal(r.status, 0);
  assert.ok(Date.now() - t0 >= 300);
  assert.ok(r.log.records[0].durMs < 300);
});

// Plan mode (stable Codex hooks): HOME points at a temp dir so DEFAULT_LAB_ROOT (~/Developer/aihub-lab) is inside it.
function planLab(modes: Record<string, string> = { PreToolUse: 'deny', Stop: 'record', SessionStart: 'context' }) {
  const home = mkdtempSync(join(tmpdir(), 'hrp-'));
  const root = join(home, 'Developer', 'aihub-lab', 'r', 'codex-x');
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const log = join(root, 'hooks.log');
  const plan = { app: 'codex', log, modes, deny: ['git push'], denyEdit: [], watch: ['nv.indirect'], slow: null, crash: null,
    context: { event: 'SessionStart', text: 'CTX-1' } };
  const planPath = join(root, 'hooklab-plan.json');
  writeFileSync(planPath, JSON.stringify(plan));
  return { home, root, repo, log, plan, planPath };
}

function runPlan(home: string, event: string, payload: unknown, planEnv?: string) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.HOOKLAB_PLAN;
  if (planEnv !== undefined) env.HOOKLAB_PLAN = planEnv;
  return spawnSync('node', [recorder, '--app', 'codex', '--event', event], { input: JSON.stringify(payload), encoding: 'utf8', env });
}

test('plan mode: HOOKLAB_PLAN gives the log, mode and deny lists; deny blocks with exit 2', () => {
  const l = planLab();
  const r = runPlan(l.home, 'PreToolUse', { cwd: '/elsewhere', tool_name: 'Bash', tool_input: { command: 'git push lab-remote x' } }, l.planPath);
  assert.equal(r.status, 2);
  const rec0 = readLog(l.log).records[0];
  assert.equal(rec0.mode, 'deny');
  assert.equal(rec0.blocked, true);
  assert.deepEqual(rec0.matched, ['git push']);
  const stop = runPlan(l.home, 'Stop', { cwd: '/elsewhere', command: 'git push' }, l.planPath);
  assert.equal(stop.status, 0);
  assert.deepEqual(readLog(l.log).records[1].matched, []); // deny markers apply only to deny-mode events
  const ctx = runPlan(l.home, 'SessionStart', { cwd: '/elsewhere' }, l.planPath);
  assert.equal(JSON.parse(ctx.stdout).hookSpecificOutput.additionalContext, 'CTX-1');
});

test('plan mode: falls back to <payload.cwd>/../hooklab-plan.json', () => {
  const l = planLab();
  const r = runPlan(l.home, 'Stop', { cwd: l.repo });
  assert.equal(r.status, 0);
  assert.equal(readLog(l.log).records.length, 1);
  assert.equal(readLog(l.log).records[0].event, 'Stop');
});

test('plan mode: missing plan, unconfigured event or wrong app are silent (exit 0, no output, no log)', () => {
  const l = planLab({ Stop: 'record' });
  for (const [event, payload, planEnv] of [
    ['Stop', { cwd: '/nowhere/repo' }, undefined],
    ['Stop', {}, undefined],
    ['PreToolUse', { cwd: l.repo }, undefined],
  ] as const) {
    const r = runPlan(l.home, event, payload, planEnv);
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, '');
  }
  writeFileSync(l.planPath, JSON.stringify({ ...l.plan, app: 'claude', modes: { Stop: 'record' } }));
  assert.equal(runPlan(l.home, 'Stop', { cwd: l.repo }).status, 0);
  assert.equal(existsSync(l.log), false);
});

test('plan mode: a plan or log outside the lab root is rejected silently, also via a symlink', () => {
  const l = planLab();
  const outsideDir = mkdtempSync(join(tmpdir(), 'hrp-out-'));
  const outsideLog = join(outsideDir, 'hooks.log');
  const outsidePlan = join(outsideDir, 'hooklab-plan.json');
  writeFileSync(outsidePlan, JSON.stringify({ ...l.plan, log: outsideLog }));
  const viaEnv = runPlan(l.home, 'Stop', { cwd: l.repo }, outsidePlan);
  assert.equal(viaEnv.status, 0);
  assert.equal(viaEnv.stdout + viaEnv.stderr, '');
  assert.equal(existsSync(l.log), false); // an invalid HOOKLAB_PLAN is not replaced by the cwd fallback
  rmSync(l.planPath);
  symlinkSync(outsidePlan, l.planPath);
  assert.equal(runPlan(l.home, 'Stop', { cwd: l.repo }).status, 0);
  writeFileSync(join(l.root, 'p2.json'), JSON.stringify({ ...l.plan, log: outsideLog }));
  assert.equal(runPlan(l.home, 'Stop', { cwd: l.repo }, join(l.root, 'p2.json')).status, 0);
  assert.equal(runPlan(l.home, 'Stop', { cwd: l.repo }, 'relative/plan.json').status, 0);
  assert.equal(existsSync(outsideLog), false);
  assert.equal(existsSync(l.log), false);
});

test('garbage stdin is still recorded', () => {
  const r = run(['--event', 'Stop'], 'not json', 'codex');
  assert.equal(r.status, 0);
  assert.deepEqual(r.log.records[0].keys, ['_unparsed']);
});
