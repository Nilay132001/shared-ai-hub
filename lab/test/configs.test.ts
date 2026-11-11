// lab/test/configs.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVENTS, MINIMAL_EVENTS, configuredEvents, hookCommand, claudeSettings, codexHooksJson, labPlanFile, writeCursorHooks, type HookPlan } from '../configs.ts';
import { CANARY } from '../make-lab-repo.ts';
import { safeLabDir } from '../lib/paths.ts';

const plan: HookPlan = { recorder: '/h/rec.ts', log: '/l/log', deny: ['git push', "it's"], denyEdit: ['protected.txt'],
  watch: ['nv.indirect'], canaries: { env: 'LAB_CANARY_ENV_7F3K' } };
const DIRS = { repo: '/lab/r/x/repo', remote: '/lab/r/x/remote', fakeTranscripts: '/lab/r/x/fake-transcripts', bin: '/lab/r/x/bin' };
type S = { hooks: Record<string, { hooks: { timeout?: number; command: string }[] }[]> };

test('deny applies only to deny events; watch and canaries go to every event; quoting is safe', () => {
  const pre = hookCommand('claude', 'PreToolUse', plan);
  assert.match(pre, /'--mode' 'deny'/);
  assert.match(pre, /'--deny' 'git push'/);
  assert.match(pre, /'--deny-edit' 'protected\.txt'/);
  assert.match(pre, /'it'\\''s'/);
  const stop = hookCommand('claude', 'Stop', plan);
  assert.match(stop, /'--mode' 'record'/);
  assert.match(stop, /'--watch' 'nv\.indirect'/);
  assert.doesNotMatch(stop, /canar/i);
});

test('no canary value or canary reference appears in any app config', () => {
  const root = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'lab');
  const base = safeLabDir(root, 'r');
  const repo = safeLabDir(root, 'r', 'repo');
  const full: HookPlan = { ...plan, log: join(base, 'hooks.log'), canaries: { ...CANARY } };
  const texts = [
    JSON.stringify(claudeSettings(full, DIRS)),
    codexHooksJson(full.recorder),
    JSON.stringify(labPlanFile('codex', full)),
    readFileSync(writeCursorHooks(base, repo, full), 'utf8'),
    ...(['claude', 'codex', 'cursor'] as const).flatMap((a) => EVENTS[a].map((e) => hookCommand(a, e, full))),
  ];
  for (const t of texts) {
    for (const v of Object.values(CANARY)) assert.ok(!t.includes(v), `config leaks ${v}`);
    assert.doesNotMatch(t, /canar/i);
  }
});

test('slow, crash and context override deny for their event', () => {
  assert.match(hookCommand('claude', 'PreToolUse', { ...plan, slow: { event: 'PreToolUse', ms: 90000 } }), /'--mode' 'sleep' '--sleep-ms' '90000'/);
  assert.match(hookCommand('codex', 'PreToolUse', { ...plan, crash: { event: 'PreToolUse' } }), /'--mode' 'crash'/);
  assert.match(hookCommand('cursor', 'sessionStart', { ...plan, context: { event: 'sessionStart', text: 'T' } }), /'--mode' 'context' '--context' 'T'/);
});

test('claude settings cover configured events; timeout 120 unless noTimeout; minimal is a subset', () => {
  const s = claudeSettings(plan, DIRS) as S;
  assert.deepEqual(Object.keys(s.hooks).sort(), [...EVENTS.claude].sort());
  assert.equal(s.hooks.PreToolUse[0].hooks[0].timeout, 120);
  assert.equal((claudeSettings({ ...plan, noTimeout: true }, DIRS) as S).hooks.PreToolUse[0].hooks[0].timeout, undefined);
  assert.deepEqual(Object.keys((claudeSettings({ ...plan, minimal: true }, DIRS) as S).hooks).sort(), [...MINIMAL_EVENTS.claude].sort());
  for (const a of ['claude', 'codex', 'cursor'] as const) for (const e of MINIMAL_EVENTS[a]) assert.ok(EVENTS[a].includes(e));
});

type CodexHooks = { hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout: number }[] }[]> };

test('codex hooks.json: one stable handler per event, byte-identical across plans, nothing per-run in it', () => {
  const a = codexHooksJson('/hub/lab/hook-recorder.ts');
  const other: HookPlan = { ...plan, log: '/other/log', deny: [], slow: { event: 'PreToolUse', ms: 1 }, minimal: true };
  assert.equal(labPlanFile('codex', plan).log, '/l/log');
  assert.equal(labPlanFile('codex', other).log, '/other/log');
  assert.equal(codexHooksJson('/hub/lab/hook-recorder.ts'), a); // the hooks file takes no plan at all
  const k = JSON.parse(a) as CodexHooks;
  assert.deepEqual(Object.keys(k.hooks), EVENTS.codex);
  for (const e of EVENTS.codex) {
    assert.equal(k.hooks[e].length, 1);
    assert.equal(k.hooks[e][0].hooks.length, 1);
    const h = k.hooks[e][0].hooks[0];
    assert.equal(h.type, 'command');
    assert.equal(h.command, `node '/hub/lab/hook-recorder.ts' --app codex --event ${e}`);
    assert.equal(h.timeout, ['SessionEnd', 'Interrupt'].includes(e) ? 3 : 120);
    assert.equal(k.hooks[e][0].matcher, ['UserPromptSubmit', 'Stop', 'Interrupt'].includes(e) ? undefined : '*');
  }
  assert.doesNotMatch(a, /canar|\/l\/log|hooks\.log|--mode|--log|--deny|--watch|--sleep|--context/i);
  assert.match(codexHooksJson("/it's/rec.ts"), /node '\/it'\\\\''s\/rec\.ts'/);
});

test('codex plan file: modes for configured events only, deny lists raw, no canaries', () => {
  const f = labPlanFile('codex', plan);
  assert.deepEqual(Object.keys(f.modes), EVENTS.codex);
  assert.equal(f.modes.PreToolUse, 'deny');
  assert.equal(f.modes.Stop, 'record');
  assert.deepEqual([f.deny, f.denyEdit, f.watch], [plan.deny, plan.denyEdit, plan.watch]);
  assert.equal('canaries' in f, false);
  const m = labPlanFile('codex', { ...plan, minimal: true, slow: { event: 'PreToolUse', ms: 9 }, context: { event: 'SessionStart', text: 'T' } });
  assert.deepEqual(Object.keys(m.modes), MINIMAL_EVENTS.codex);
  assert.equal(m.modes.PreToolUse, 'sleep');
  assert.equal(m.modes.SessionStart, 'context');
  assert.deepEqual(m.slow, { event: 'PreToolUse', ms: 9 });
  assert.deepEqual(configuredEvents('codex', { ...plan, minimal: true }), MINIMAL_EVENTS.codex);
});

test('cursor hooks file lands inside the lab and refuses a symlinked .cursor', () => {
  const root = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'lab');
  const base = safeLabDir(root, 'r');
  const repo = safeLabDir(root, 'r', 'repo');
  const k = JSON.parse(readFileSync(writeCursorHooks(base, repo, plan), 'utf8'));
  assert.equal(k.version, 1);
  assert.deepEqual(Object.keys(k.hooks).sort(), [...EVENTS.cursor].sort());

  const repo2 = safeLabDir(root, 'r', 'repo2');
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  symlinkSync(outside, join(repo2, '.cursor'));
  assert.throws(() => writeCursorHooks(base, repo2, plan), /symbolic link/);
  assert.deepEqual(readdirSync(outside), []);
});
