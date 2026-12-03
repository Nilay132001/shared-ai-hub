// lab-render.test.ts — the lab-only per-run Claude --settings / --mcp-config output (M14-I8). Temp lab roots only.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hookLine } from '../../src/install/entries.ts';
import { LAB_ROOT, labClaudeSettings, renderLabClaude, setLabRootForTests } from '../../src/install/lab-render.ts';
import { setRealHomeForTests } from '../../src/install/install.ts';

const HOOK = '/Users/fake/Library/Application Support/AIHub/bin/aihub-hook';
const MCP = '/Users/fake/Library/Application Support/AIHub/bin/aihub-mcp';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const lab = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'aihub-lab-')));

test('renders settings + mcp-config inside the lab: same hook lines as the installer, deterministic, 0600', (t) => {
  const root = lab();
  t.after(() => setLabRootForTests(null));
  setLabRootForTests(root);
  const policy = { permissions: { deny: ['Read(./.env)'] } };
  const a = renderLabClaude({ out: join(root, 'runs', 'r1'), hookBinary: HOOK, mcpBinary: MCP, labPolicy: policy });
  const b = renderLabClaude({ out: join(root, 'runs', 'r2'), hookBinary: HOOK, mcpBinary: MCP, labPolicy: policy });
  assert.equal(readFileSync(a.settings, 'utf8'), readFileSync(b.settings, 'utf8'), 'no per-run value in the content');
  assert.equal(a.settingsSha256, sha(readFileSync(a.settings, 'utf8')));
  const s = JSON.parse(readFileSync(a.settings, 'utf8'));
  assert.deepEqual(Object.keys(s), ['permissions', 'hooks']);
  assert.deepEqual(Object.keys(s.hooks), ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd']);
  for (const [e, groups] of Object.entries(s.hooks as Record<string, { matcher: string; hooks: { command: string; timeout: number }[] }[]>)) {
    assert.equal(groups[0].hooks[0].command, hookLine(HOOK, 'claude', e));
    assert.match(groups[0].hooks[0].command, /^'[^']+' --app claude --event [A-Za-z]+$/);
  }
  assert.deepEqual(JSON.parse(readFileSync(a.mcpConfig, 'utf8')), { mcpServers: { aihub: { command: MCP, args: ['--client', 'claude'] } } });
  assert.equal(statSync(a.settings).mode & 0o777, 0o600);
  assert.deepEqual(a.claudeArgs, ['--settings', a.settings, '--setting-sources', 'project,local', '--strict-mcp-config', '--mcp-config', a.mcpConfig]);
  const all = readFileSync(a.settings, 'utf8') + readFileSync(a.mcpConfig, 'utf8');
  for (const banned of ['LAB_CANARY', 'AIHUB_HOME', '--log', 'r1', 'runs']) assert.ok(!all.includes(banned), banned);
  assert.throws(() => labClaudeSettings(HOOK, { hooks: {} }), /must not carry hooks/);
});

test('refuses outside the lab, links, .git, . / .., missing lab root; production root is ~/Developer/aihub-lab', (t) => {
  const root = lab();
  const outside = lab();
  t.after(() => setLabRootForTests(null));
  setLabRootForTests(root);
  const r = (out: string, re: RegExp) => assert.throws(() => renderLabClaude({ out, hookBinary: HOOK, mcpBinary: MCP }), re, out);
  r(join(outside, 'x'), /outside the lab root/);
  r(root, /outside the lab root/);
  symlinkSync(outside, join(root, 'link'));
  r(join(root, 'link', 'x'), /outside the lab root|not a real directory/);
  r(join(root, 'repo', '.git', 'x'), /inside \.git/);
  r(join(root, 'repo', '.GIT', 'x'), /inside \.git/);
  r(`${root}/a/../../x`, /\. or \.\./);
  r('relative/x', /absolute/);
  mkdirSync(join(root, 'g', 'claude-settings.json'), { recursive: true });
  r(join(root, 'g'), /not a regular file/);
  assert.deepEqual(readdirSync(outside), [], 'nothing written outside the lab');
  setLabRootForTests(join(root, 'missing'));
  r(join(root, 'missing', 'x'), /lab root does not exist/);
  assert.ok(LAB_ROOT.endsWith('/Developer/aihub-lab'));
});

test('R-M12-M1: a lab root that is a symlink (here to a temp fake ~/.claude) or that reaches an app config dir is refused; nothing written', (t) => {
  t.after(() => { setLabRootForTests(null); setRealHomeForTests(null); });
  const fakeHome = lab();                                          // temp stand-in for the passwd home
  mkdirSync(join(fakeHome, '.claude'));
  mkdirSync(join(fakeHome, '.codex', 'lab'), { recursive: true });
  setRealHomeForTests(fakeHome);
  const r = (out: string, re: RegExp) => assert.throws(() => renderLabClaude({ out, hookBinary: HOOK, mcpBinary: MCP }), re, out);
  // 1. lab root is a symlink to the fake ~/.claude
  const holder = lab();
  symlinkSync(join(fakeHome, '.claude'), join(holder, 'aihub-lab'));
  setLabRootForTests(join(holder, 'aihub-lab'));
  r(join(holder, 'aihub-lab', 'run1'), /lab root must be a real directory, not a link/);
  // 2. lab root is the fake home itself (real dir): outputs into its .claude / .codex are refused, in any letter case
  setLabRootForTests(fakeHome);
  r(join(fakeHome, '.claude'), /inside ~\/\.claude/);
  r(join(fakeHome, '.claude', 'x'), /inside ~\/\.claude/);
  r(join(fakeHome, '.CODEX', 'y'), /inside ~\/\.claude/);
  // 3. lab root inside an app config dir
  setLabRootForTests(join(fakeHome, '.codex', 'lab'));
  r(join(fakeHome, '.codex', 'lab', 'z'), /lab root is inside an app config directory/);
  // 4. a lab root symlinked through a parent that is a link
  const viaLink = join(lab(), 'p');
  symlinkSync(fakeHome, viaLink);
  setLabRootForTests(join(viaLink, '.claude'));
  r(join(viaLink, '.claude', 'w'), /inside an app config directory|inside ~\/\.claude/);
  assert.deepEqual(readdirSync(join(fakeHome, '.claude')), [], 'nothing written into the fake ~/.claude');
  assert.deepEqual(readdirSync(join(fakeHome, '.codex', 'lab')), []);
  // 5. production root (~/Developer/aihub-lab of the passwd home) must resolve under the passwd home: with a stand-in
  //    home it does not, so it is refused (only lstat/realpath of the lab dir; nothing is written anywhere)
  setLabRootForTests(null);
  assert.throws(() => renderLabClaude({ out: join(LAB_ROOT, 'never'), hookBinary: HOOK, mcpBinary: MCP }),
    /resolves outside ~\/Developer\/aihub-lab|lab root does not exist|lab root must be a real directory/);
  // 6. fail closed when the passwd-home stand-in cannot be resolved
  setLabRootForTests(lab());
  setRealHomeForTests(join(fakeHome, 'gone'));
  assert.throws(() => renderLabClaude({ out: join(lab(), 'q'), hookBinary: HOOK, mcpBinary: MCP }), /cannot resolve the real home/);
});
