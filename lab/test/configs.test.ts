// lab/test/configs.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVENTS, MINIMAL_EVENTS, configuredEvents, hookCommand, claudeSettings, codexHooksToml, writeCursorHooks, writeCanaryFile, type HookPlan } from '../configs.ts';
import { CANARY } from '../make-lab-repo.ts';
import { safeLabDir } from '../lib/paths.ts';

const plan: HookPlan = { recorder: '/h/rec.ts', log: '/l/log', deny: ['git push', "it's"], denyEdit: ['protected.txt'],
  watch: ['nv.indirect'], canaries: { env: 'LAB_CANARY_ENV_7F3K' } };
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
  assert.match(stop, /'--canary-file' '\/l\/canaries\.json'/);
  assert.doesNotMatch(stop, /LAB_CANARY/);
});

test('no canary value appears in any app config; writeCanaryFile stores them in the lab root', () => {
  const root = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'lab');
  const base = safeLabDir(root, 'r');
  const repo = safeLabDir(root, 'r', 'repo');
  const full: HookPlan = { ...plan, log: join(base, 'hooks.log'), canaries: { ...CANARY } };
  const file = writeCanaryFile(base, full);
  assert.equal(file, join(base, 'canaries.json'));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), CANARY);
  const texts = [
    JSON.stringify(claudeSettings(full)),
    codexHooksToml(full),
    readFileSync(writeCursorHooks(base, repo, full), 'utf8'),
    ...(['claude', 'codex', 'cursor'] as const).flatMap((a) => EVENTS[a].map((e) => hookCommand(a, e, full))),
  ];
  for (const t of texts) {
    for (const v of Object.values(CANARY)) assert.ok(!t.includes(v), `config leaks ${v}`);
    assert.ok(t.includes('canaries.json'));
  }
});

test('slow, crash and context override deny for their event', () => {
  assert.match(hookCommand('claude', 'PreToolUse', { ...plan, slow: { event: 'PreToolUse', ms: 90000 } }), /'--mode' 'sleep' '--sleep-ms' '90000'/);
  assert.match(hookCommand('codex', 'PreToolUse', { ...plan, crash: { event: 'PreToolUse' } }), /'--mode' 'crash'/);
  assert.match(hookCommand('cursor', 'sessionStart', { ...plan, context: { event: 'sessionStart', text: 'T' } }), /'--mode' 'context' '--context' 'T'/);
});

test('claude settings cover configured events; timeout 120 unless noTimeout; minimal is a subset', () => {
  const s = claudeSettings(plan) as S;
  assert.deepEqual(Object.keys(s.hooks).sort(), [...EVENTS.claude].sort());
  assert.equal(s.hooks.PreToolUse[0].hooks[0].timeout, 120);
  assert.equal((claudeSettings({ ...plan, noTimeout: true }) as S).hooks.PreToolUse[0].hooks[0].timeout, undefined);
  assert.deepEqual(Object.keys((claudeSettings({ ...plan, minimal: true }) as S).hooks).sort(), [...MINIMAL_EVENTS.claude].sort());
  for (const a of ['claude', 'codex', 'cursor'] as const) for (const e of MINIMAL_EVENTS[a]) assert.ok(EVENTS[a].includes(e));
});

test('codex inline TOML covers configured events with JSON-escaped commands', () => {
  const toml = codexHooksToml(plan);
  assert.ok(toml.startsWith('{') && toml.endsWith('}'));
  for (const e of EVENTS.codex) assert.match(toml, new RegExp(`\\b${e} = \\[\\{matcher = "\\*", hooks = \\[\\{type = "command", command = "`));
  assert.match(toml, /timeout = 120/);
  assert.doesNotMatch(codexHooksToml({ ...plan, noTimeout: true }), /timeout/);
  assert.match(toml, /'it'\\\\''s'/);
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
