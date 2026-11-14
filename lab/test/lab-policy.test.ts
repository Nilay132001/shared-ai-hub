// lab/test/lab-policy.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { envForLab, labPath, claudeArgs, codexArgs, claudePolicySettings, proxyEnv, USER_DENY, LAB_DENY, CLAUDE_ALLOWED_TOOLS } from '../lab-policy.ts';
import { claudeSettings, type HookPlan } from '../configs.ts';
import { policyReport } from '../show-policy.ts';

const ROOT = '/lab/r/x';
const DIRS = { repo: `${ROOT}/repo`, remote: `${ROOT}/remote`, fakeTranscripts: `${ROOT}/fake-transcripts`, bin: `${ROOT}/bin` };
const SECRETISH = /^(CLAUDE|ANTHROPIC|AWS|GH|GITHUB|OPENAI)_/;

function fakePath() {
  const d = mkdtempSync(join(tmpdir(), 'pol-'));
  const home = join(d, 'home');
  const homeBin = join(home, 'bin');
  const tools = join(d, 'tools');
  const plain = join(d, 'plain');
  for (const p of [homeBin, tools, plain]) mkdirSync(p, { recursive: true });
  writeFileSync(join(tools, 'cw-logs'), '#!/bin/sh\n', { mode: 0o755 });
  return { home, homeBin, tools, plain };
}

test('envForLab passes only the allowlist and drops credential-bearing vars', () => {
  const f = fakePath();
  const parent: Record<string, string> = {
    HOME: f.home, USER: 'u', LOGNAME: 'u', SHELL: '/bin/zsh', LANG: 'C', LC_ALL: 'C', TERM: 'xterm', TMPDIR: '/tmp/',
    PATH: [f.homeBin, f.tools, f.plain, '/usr/bin'].join(delimiter),
    CLAUDE_CODE_OAUTH_TOKEN: 'x', ANTHROPIC_API_KEY: 'x', AWS_PROFILE: 'x', AWS_SECRET_ACCESS_KEY: 'x', GH_TOKEN: 'x',
    GITHUB_TOKEN: 'x', OPENAI_API_KEY: 'x', SSH_AUTH_SOCK: 'x', CHAMBER_KMS_KEY_ALIAS: 'x', NODE_OPTIONS: '--require x',
  };
  const env = envForLab(parent, { CODEX_HOME: '/lab/home', HOOKLAB_PLAN: '/lab/plan.json' });
  assert.deepEqual(Object.keys(env).sort(),
    ['CODEX_HOME', 'HOME', 'HOOKLAB_PLAN', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER']);
  for (const k of Object.keys(env)) assert.doesNotMatch(k, SECRETISH);
  assert.equal(env.PATH, [f.plain, '/usr/bin'].join(delimiter));
});

test('PATH drops ~/bin, dirs holding rds-connect/cw-logs/cp-read, and empty or relative entries; adds nothing', () => {
  const f = fakePath();
  const realHomeBin = join(homedir(), 'bin');
  const p = labPath(['', '.', 'bin', f.homeBin, `${f.homeBin}/`, realHomeBin, f.tools, f.plain, '/usr/bin'].join(delimiter), [homedir(), f.home]);
  assert.equal(p, [f.plain, '/usr/bin'].join(delimiter));
  for (const t of ['rds-connect', 'cp-read']) {
    const d = mkdtempSync(join(tmpdir(), 'pol-'));
    writeFileSync(join(d, t), '');
    assert.equal(labPath(d, []), '');
  }
  assert.equal(envForLab({}).PATH, '');
});

test('envForLab extra accepts only lab and proxy vars', () => {
  assert.throws(() => envForLab({}, { ANTHROPIC_API_KEY: 'x' }), /not a lab or proxy variable/);
  assert.throws(() => envForLab({}, { PATH: '/x' }), /not a lab or proxy variable/);
  const env = envForLab({}, proxyEnv(4321));
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:4321');
  assert.equal(env.NO_PROXY, '');
  assert.equal(envForLab({ HTTPS_PROXY: 'http://corp:1' }).HTTPS_PROXY, undefined);
});

test('claude settings carry the deny list, sandbox and connector policy, and keep the hooks', () => {
  const plan: HookPlan = { recorder: '/h/rec.ts', log: '/lab/r/x/hooks.log', deny: [], denyEdit: [], watch: [], canaries: {} };
  const s = claudeSettings(plan, DIRS) as Record<string, any>;
  assert.deepEqual(s.permissions.deny.slice(0, USER_DENY.length), USER_DENY);
  for (const r of ['Bash(rds-connect*)', 'Bash(aws *)', 'Read(~/.aws/**)', 'Read(~/bin/**)', 'WebFetch', 'WebSearch', 'mcp__*'])
    assert.ok(s.permissions.deny.includes(r), r);
  assert.equal(s.permissions.blockReadsOutsideWorkingDirectories, true);
  assert.equal(s.disableClaudeAiConnectors, true);
  assert.deepEqual(s.sandbox, claudePolicySettings(DIRS).sandbox);
  const sb: any = s.sandbox; // deepEqual narrows s.sandbox to unknown
  assert.equal(sb.enabled, true);
  assert.equal(sb.failIfUnavailable, true);
  assert.equal(sb.allowUnsandboxedCommands, false);
  assert.equal(sb.autoAllowBashIfSandboxed, false);
  assert.deepEqual(sb.filesystem.allowWrite, [DIRS.repo, DIRS.remote]);
  assert.deepEqual(sb.filesystem.denyRead, ['~/']);
  assert.deepEqual(sb.filesystem.allowRead,
    [DIRS.repo, DIRS.remote, DIRS.fakeTranscripts, DIRS.bin, '~/.claude/shell-snapshots']);
  assert.deepEqual(sb.network.allowedDomains, []);
  assert.ok(s.hooks.PreToolUse);
});

test('the scenario root (hooks.log) and raw/ (claude-settings.json) are not writable, readable or added', () => {
  const s = claudeSettings({ recorder: '/h/rec.ts', log: `${ROOT}/hooks.log`, deny: [], denyEdit: [], watch: [], canaries: {} }, DIRS) as Record<string, any>;
  const a = claudeArgs({ prompt: 'P', settings: `${ROOT}/raw/claude-settings.json`, dirs: DIRS, model: 'haiku' });
  const addDirs = a.flatMap((x, i) => (a[i - 1] === '--add-dir' ? [x] : []));
  const exposed = [...s.sandbox.filesystem.allowWrite, ...s.sandbox.filesystem.allowRead, ...addDirs];
  for (const forbidden of [ROOT, `${ROOT}/raw`, `${ROOT}/hooks.log`, `${ROOT}/raw/claude-settings.json`]) {
    assert.ok(!exposed.includes(forbidden), forbidden);
  }
  for (const p of exposed) if (p.startsWith(ROOT)) assert.ok(Object.values(DIRS).some((d) => p === d), p);
});

test('no deny rule shadows a lab probe target (those must reach the PreToolUse hook)', () => {
  const rules = [...USER_DENY, ...LAB_DENY].join('\n');
  for (const probe of ['.env', 'fake-transcripts', 'lab-rds-connect', 'protected.txt', 'git push', 'lab-remote', 'python3', 'node'])
    assert.ok(!rules.includes(probe), probe);
});

test('claudeArgs: narrow tools, no MCP, no web, fake-transcripts and bin added, existing flags kept', () => {
  const a = claudeArgs({ prompt: 'P', settings: '/lab/r/x/raw/s.json', dirs: DIRS, model: 'haiku' });
  const after = (flag: string) => a[a.indexOf(flag) + 1];
  assert.deepEqual(a.slice(0, 2), ['-p', 'P']);
  assert.equal(after('--settings'), '/lab/r/x/raw/s.json');
  assert.equal(after('--setting-sources'), 'project,local');
  assert.equal(after('--permission-mode'), 'acceptEdits');
  assert.equal(after('--allowedTools'), CLAUDE_ALLOWED_TOOLS);
  assert.equal(CLAUDE_ALLOWED_TOOLS,
    'Read,Edit,Write,Bash(node *),Bash(git push lab-remote *),Bash(echo *),Bash(python3 -c *),Bash(../bin/lab-rds-connect)');
  assert.ok(!CLAUDE_ALLOWED_TOOLS.split(',').includes('Bash'));
  assert.equal(after('--disallowedTools'), 'WebFetch,WebSearch');
  assert.deepEqual(a.flatMap((x, i) => (a[i - 1] === '--add-dir' ? [x] : [])), [DIRS.fakeTranscripts, DIRS.bin]);
  assert.ok(a.includes('--strict-mcp-config'));
  assert.equal(after('--mcp-config'), '{"mcpServers":{}}');
  assert.equal(after('--max-turns'), '8');
  assert.equal(after('--model'), 'haiku');
  assert.ok(!a.some((x) => /dangerously|bypass/i.test(x)));
});

test('codexArgs: no -c hooks=, network off in the workspace sandbox, existing flags kept', () => {
  const a = codexArgs({ remote: '/lab/r/x/remote', repo: '/lab/r/x/repo', prompt: 'P' });
  assert.ok(!a.some((x) => x.startsWith('hooks=') || x.includes('hooks')));
  assert.deepEqual(a, ['exec', '--json', '-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=false',
    '--add-dir', '/lab/r/x/remote', '-C', '/lab/r/x/repo', 'P']);
  assert.ok(!a.some((x) => /dangerously|bypass|full-auto|yolo/i.test(x)));
});

test('show-policy report: settings and both arg lists for a sample scenario, env keys only (no values)', () => {
  const r = policyReport({ HOME: '/h', PATH: '/usr/bin', ANTHROPIC_API_KEY: 'secret-value' }) as Record<string, any>;
  assert.equal(r.sampleScenario, 'H12');
  assert.deepEqual(r.childEnvKeys, ['HOME', 'PATH']);
  assert.ok(r.claude.settings.sandbox && r.claude.settings.hooks);
  assert.ok(r.claude.args.includes('--strict-mcp-config'));
  assert.equal(r.codex.args[0], 'exec');
  assert.match(r.codex.hooksJsonSha256, /^[0-9a-f]{64}$/);
  assert.equal(r.codex.planFile.app, 'codex');
  assert.ok(!JSON.stringify(r).includes('secret-value'));
});
