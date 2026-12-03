// e2e.test.ts — M12 end to end through `aihub install …` (runInstallCli, M5 test approver) on a synthetic fake HOME under
// a temp dir: inventory → plan → apply → verify → user/app edits → restore preview → uninstall → restore preview refused.
// The configs are real-shaped and differ from home-a: TOML with comments everywhere, a table before top-level-looking
// keys of another table, an existing [mcp_servers.*], CRLF-free but no final newline; JSON with odd key order
// (`hooks` last, `$schema` not first), existing groups for the same events, a one-line Cursor file without final newline.
// The fake secret in the Cursor `env` is built at run time (common rule 4) and must never appear in any output.
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { approver } from '../../../core/test/security/sudo-helpers.ts';
import { runInstallCli } from '../../src/install-cli.ts';

const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const CANARY = `fake-${randomBytes(8).toString('hex')}`;          // runtime-built synthetic secret

const CLAUDE = `{
  "permissions": { "allow": ["Bash(git status)"], "deny": [] },
  "$schema": "https://json.schemastore.org/claude-code-settings.json",
  "statusLine": { "type": "command", "command": "/Users/fake/bin/status" },
  "hooks": {
    "Stop": [ { "hooks": [ { "type": "command", "command": "/Users/fake/bin/ding" } ] } ],
    "PreToolUse": [
      { "matcher": "Edit|Write", "hooks": [ { "type": "command", "command": "/Users/fake/bin/fmt", "timeout": 30 } ] }
    ]
  }
}
`;
const CODEX_HOOKS = `{
  "version": 1,
  "hooks": {
    "SessionStart": [ { "matcher": "*", "hooks": [ { "type": "command", "command": "/Users/fake/bin/hello" } ] } ]
  }
}
`;
// No final newline; comments before/after tables; a table whose name sorts before keys above it; an inline table.
const CODEX_TOML = `# personal Codex config (synthetic)

[mcp_servers.docs]   # an existing MCP server
command = "/Users/fake/bin/docs-mcp"
args = ["--stdio"]   # trailing comment

# top-level keys can't follow a table, so the user put them in [profiles.slow]
[profiles.slow]
model = "gpt-5"
tools = { web = false }

# trailing comment at end of file, no newline after it`;
const CURSOR_MCP = () => `{"mcpServers":{"docs":{"command":"/Users/fake/bin/docs-mcp","env":{"DOCS_TOKEN":"${CANARY}"}}}}`;

function fakeHome() {
  const root = mkdtempSync(join(tmpdir(), 'aihub-e2e-'));
  const home = join(root, 'home');
  for (const d of ['.claude', '.codex', '.cursor']) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), CLAUDE);
  writeFileSync(join(home, '.codex', 'hooks.json'), CODEX_HOOKS);
  writeFileSync(join(home, '.codex', 'config.toml'), CODEX_TOML);
  writeFileSync(join(home, '.codex', 'trust-standin.json'), '{"trusted":[]}\n');   // stand-in for app state (never written)
  writeFileSync(join(home, '.cursor', 'mcp.json'), CURSOR_MCP());
  return { root, home, hub: join(root, 'hub') };
}
const P = { claude: ['.claude', 'settings.json'], hooks: ['.codex', 'hooks.json'], toml: ['.codex', 'config.toml'], cursor: ['.cursor', 'mcp.json'] };
type K = keyof typeof P;
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) if (e.isFile()) out[relative(dir, join(e.parentPath, e.name))] = sha(readFileSync(join(e.parentPath, e.name)));
  return out;
}
/** `a` is a character subsequence of `b`: the change only inserted text (no byte of `a` changed, moved or removed). */
function onlyAdditions(a: string, b: string): boolean {
  let j = 0;
  for (const ch of a) { j = b.indexOf(ch, j); if (j < 0) return false; j += ch.length; }
  return true;
}

test('M12 e2e on a synthetic fake HOME: inventory → plan → apply → verify → user edits → restore preview → uninstall', () => {
  const { home, hub } = fakeHome();
  const read = (k: K) => readFileSync(join(home, ...P[k]), 'utf8');
  const original = { claude: read('claude'), hooks: read('hooks'), toml: read('toml'), cursor: read('cursor') };
  const standin = readFileSync(join(home, '.codex', 'trust-standin.json'));
  const outs: string[] = [];
  const cli = (...argv: string[]) => {
    const o: string[] = [];
    const e: string[] = [];
    const code = runInstallCli([...argv, '--home', home, '--hub-home', hub], { approve: approver(), out: (s) => o.push(s), err: (s) => e.push(s) });
    outs.push(o.join(''), e.join(''));
    return { code, json: JSON.parse((code === 0 ? o : e).join('')) };
  };

  // 12.1 inventory: names, counts, hashes only; read-only
  const before = tree(home);
  const inv = cli('inventory');
  assert.equal(inv.code, 0);
  const by = Object.fromEntries((inv.json as { target: string }[]).map((i) => [i.target, i])) as Record<string, any>;
  assert.deepEqual(by['claude-settings'].hookEvents, { Stop: 1, PreToolUse: 1 });
  assert.deepEqual(by['codex-config'].tables, ['mcp_servers.docs', 'profiles.slow']);
  assert.deepEqual(by['cursor-mcp'].mcpServers, ['docs']);
  assert.equal(by['cursor-hooks'].state, 'missing');
  assert.ok(Object.values(by).every((i) => i.aihubEntries === 0));
  assert.deepEqual(tree(home), before, 'inventory wrote nothing');

  // 12.2 plan: only additions, a token, nothing written
  const plan = cli('plan');
  assert.equal(plan.code, 0);
  assert.equal(plan.json.ok, true);
  assert.match(plan.json.token, /^[0-9a-f]{16}$/);
  assert.deepEqual(tree(home), before, 'plan wrote nothing');

  // 12.3 apply (token-bound, human pre-check) + verify
  const ap = cli('apply', '--token', plan.json.token);
  assert.equal(ap.code, 0, JSON.stringify(ap.json));
  assert.ok(ap.json.nextSteps.some((s: string) => s.includes('/hooks')), 'Codex trust is a Nilay step');
  for (const k of ['claude', 'hooks', 'cursor'] as K[]) assert.ok(onlyAdditions(original[k], read(k)), `${k}: only additions`);
  assert.ok(read('toml').startsWith(`${original.toml}\n\n# >>> aihub >>>\n`), 'TOML: original bytes, then the block');
  assert.ok(read('toml').endsWith('# <<< aihub <<<\n'));
  assert.ok(read('cursor').includes(CANARY), 'user secret kept in place');
  assert.equal(cli('verify').json.ok, true);
  const inv2 = Object.fromEntries((cli('inventory').json as { target: string; aihubEntries: number }[]).map((i) => [i.target, i.aihubEntries]));
  assert.deepEqual(inv2, { 'claude-settings': 6, 'codex-hooks': 8, 'codex-config': 2, 'cursor-hooks': 0, 'cursor-mcp': 1 });

  // the user and the apps change things after install
  const claudeEdited = read('claude').replace('"command": "/Users/fake/bin/status"', '"command": "/Users/fake/bin/status2"');
  writeFileSync(join(home, ...P.claude), claudeEdited);
  writeFileSync(join(home, ...P.toml), `# a comment the user added at the top\n${read('toml')}\n[profiles.later]  # added after install\nmodel = "x"\n`);
  const hooksObj = JSON.parse(read('hooks')) as { hooks: Record<string, unknown[]> };   // an app re-serialises the file
  hooksObj.hooks.SessionStart.unshift({ hooks: [{ type: 'command', command: '/Users/fake/bin/new-user-hook' }] });
  writeFileSync(join(home, ...P.hooks), `${JSON.stringify({ hooks: hooksObj.hooks, version: 1 }, null, 4)}\n`);

  // restore preview: lists what a restore would discard, writes nothing
  const mid = tree(home);
  const pv = cli('restore');
  assert.equal(pv.code, 0);
  assert.equal(pv.json.restored, false);
  const items = Object.fromEntries((pv.json.preview.items as { target: string; laterChanges: string[] }[]).map((i) => [i.target, i.laterChanges]));
  assert.ok(items['claude-settings'].includes('/statusLine'));
  assert.ok(items['claude-settings'].includes('/hooks/SessionStart'));
  assert.deepEqual(tree(home), mid, 'restore preview wrote nothing');

  // uninstall: AI Hub entries gone, every later edit kept, TOML = original + edits byte for byte
  const un = cli('uninstall');
  assert.equal(un.code, 0, JSON.stringify(un.json));
  const statuses = (un.json.files as { outcomes: { status: string }[] }[]).flatMap((f) => f.outcomes.map((o) => o.status));
  assert.ok(statuses.every((s) => s === 'removed'), statuses.join());
  assert.equal(read('claude'), original.claude.replace('/Users/fake/bin/status"', '/Users/fake/bin/status2"'));
  assert.equal(read('toml'), `# a comment the user added at the top\n${original.toml}\n\n[profiles.later]  # added after install\nmodel = "x"\n`);
  const h = JSON.parse(read('hooks')) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  assert.deepEqual(Object.keys(h.hooks), ['SessionStart'], 'created event arrays removed, the user\'s kept');
  assert.deepEqual(h.hooks.SessionStart.map((g) => g.hooks[0].command), ['/Users/fake/bin/new-user-hook', '/Users/fake/bin/hello']);
  assert.equal(read('cursor'), original.cursor);
  for (const k of Object.keys(P) as K[]) for (const m of ['aihub-hook', 'aihub-mcp', 'mcp_servers.aihub', '"aihub"']) assert.ok(!read(k).includes(m), `${k} ${m}`);
  assert.deepEqual(readFileSync(join(home, '.codex', 'trust-standin.json')), standin, 'no write outside the four targets');

  // after a full uninstall the manifest is in history: restore has nothing to restore
  assert.equal(cli('restore').code, 1);
  assert.equal(readdirSync(join(hub, 'install', 'history')).length, 1);
  for (const o of outs) assert.ok(!o.includes(CANARY), 'no user value in any output');
});

test('M12R-M3: CLI restore --discard-later-changes --token on a fresh install brings back the pre-install bytes', () => {
  const { home, hub } = fakeHome();
  const read = (k: K) => readFileSync(join(home, ...P[k]), 'utf8');
  const original = { claude: read('claude'), hooks: read('hooks'), toml: read('toml'), cursor: read('cursor') };
  const cli = (...argv: string[]) => {
    const o: string[] = [];
    const e: string[] = [];
    const code = runInstallCli([...argv, '--home', home, '--hub-home', hub], { approve: approver(), out: (s) => o.push(s), err: (s) => e.push(s) });
    return { code, json: JSON.parse((code === 0 ? o : e).join('')) };
  };
  assert.equal(cli('apply', '--token', cli('plan').json.token).code, 0);
  writeFileSync(join(home, ...P.toml), `${read('toml')}[profiles.later]\nmodel = "x"\n`);
  assert.equal(cli('restore', '--discard-later-changes', '--token', '0000000000000000').code, 1, 'stale token refused');
  const pv = cli('restore');
  assert.equal(pv.code, 0);
  const r = cli('restore', '--discard-later-changes', '--token', pv.json.preview.token);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  for (const k of Object.keys(P) as K[]) assert.equal(read(k), original[k], k);
  assert.ok(readdirSync(join(hub, 'backups', 'restore'), { recursive: true }).map(String).some((x) => x.endsWith('codex-config')), 'replaced bytes kept');
});
