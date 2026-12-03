// merge.test.ts — 12.2/12.3 golden tests on synthetic, real-shaped configs (comments, odd ordering, compact and
// 4-space JSON, multi-line TOML strings and arrays). Never touches a real home.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { at, canonical, parseJson, type JNode } from '../../src/install/json-span.ts';
import { BLOCK_END, BLOCK_START, codexBlock, removeBlock, scanToml } from '../../src/install/toml-block.ts';
import { HOOK_EVENTS, hookLine, targetPath, type TargetId } from '../../src/install/entries.ts';
import { planInstall, planUninstall, type FilePlan, type InstallInput } from '../../src/install/merge.ts';

const FIX = new URL('./fixtures/', import.meta.url).pathname;
const GOLDEN = new URL('./golden/', import.meta.url).pathname;
const HOME_A = join(FIX, 'home-a');
const HOOK = '/Users/fake/Library/Application Support/AIHub/bin/aihub-hook';
const MCP = '/Users/fake/Library/Application Support/AIHub/bin/aihub-mcp';
const read = (t: TargetId): string => readFileSync(targetPath(HOME_A, t), 'utf8');
const input = (files: InstallInput['files']): InstallInput => ({ hookBinary: HOOK, mcpBinary: MCP, files });
const homeA = (): InstallInput => input({
  'claude-settings': read('claude-settings'), 'codex-hooks': read('codex-hooks'),
  'codex-config': read('codex-config'), 'cursor-mcp': read('cursor-mcp'),
});
function plan(i: InstallInput): FilePlan[] {
  const p = planInstall(i);
  assert.ok(p.ok, JSON.stringify(!p.ok && p.conflicts));
  return p.files;
}
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const byTarget = (files: FilePlan[], t: TargetId): FilePlan => files.find((f) => f.target === t)!;

/** every (pointer → canonical value) of a JSON text, objects only (arrays as whole values) */
function leaves(text: string, n: JNode = parseJson(text), p = ''): Map<string, string> {
  const m = new Map<string, string>();
  if (n.kind === 'object') for (const x of n.members) for (const [k, v] of leaves(text, x.value, `${p}/${x.key}`)) m.set(k, v);
  else m.set(p, canonical(text, n));
  return m;
}

test('hook lines are the M2 Task 2.12 lines byte for byte', () => {
  assert.equal(hookLine(HOOK, 'claude', 'SessionStart'),
    "'/Users/fake/Library/Application Support/AIHub/bin/aihub-hook' --app claude --event SessionStart");
  assert.equal(hookLine("/a b/it's", 'codex', 'Stop'), "'/a b/it'\\''s' --app codex --event Stop");
  assert.equal(hookLine('aihub-hook', 'claude', 'Stop'), null);
  assert.equal(hookLine(HOOK, 'cursor', 'preToolUse'), null, 'Cursor is BLOCKED');
});

test('HOOK_EVENTS and the quoting rule match swift/Sources/AIHubHookCore/HookCommand.swift (drift guard, Delta D6)', () => {
  const swift = readFileSync(new URL('../../../../swift/Sources/AIHubHookCore/HookCommand.swift', import.meta.url), 'utf8');
  for (const app of ['claude', 'codex', 'cursor'] as const) {
    const m = new RegExp(`\\.${app}: \\[([^\\]]*)\\]`).exec(swift);
    assert.ok(m, `events for ${app} in HookCommand.swift`);
    const events = [...m[1].matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1]);
    assert.deepEqual(events, [...HOOK_EVENTS[app]], app);
  }
  assert.ok(swift.includes(`"\\(quote(binary)) --app \\(app.rawValue) --event \\(event)"`), 'line shape');
  assert.ok(swift.includes(`replacingOccurrences(of: "'", with: "'\\\\''")`), 'POSIX quoting');
});

test('strict JSON: comments, trailing commas, duplicate keys and a BOM are refused', () => {
  for (const bad of ['{"a":1,}', '{// c\n"a":1}', '{"a":1,"a":2}', '﻿{}', '{"a":01}', '[1 2]']) {
    assert.throws(() => parseJson(bad), /offset/, bad);
  }
  assert.equal(canonical('{ "a" : 1.0e2 , "b":["\\u00e9"] }', parseJson('{ "a" : 1.0e2 , "b":["\\u00e9"] }')), '{"a":1.0e2,"b":["\\u00e9"]}');
});

test('golden: install output for home-a matches the frozen files', () => {
  const files = plan(homeA());
  for (const f of files) {
    const g = join(GOLDEN, `home-a.${f.target}.after`);
    if (process.env.AIHUB_WRITE_GOLDEN === '1') writeFileSync(g, f.after);
    assert.equal(f.after, readFileSync(g, 'utf8'), f.target);
  }
});

test('install only adds: every original byte kept, every original value unchanged', () => {
  for (const f of plan(homeA())) {
    const before = f.before!;
    let rebuilt = f.after;
    for (const ins of f.insertions) rebuilt = rebuilt.replace(ins.text, '');
    assert.equal(rebuilt, before, `${f.target}: removing the insertions gives the original bytes`);
    if (f.format === 'json') {
      const after = leaves(f.after);
      for (const [p, v] of leaves(before)) {
        assert.ok(after.has(p), `${f.target}: ${p} still present`);
        // a pre-existing hook array may only grow at its end; every other value is unchanged
        if (/^\/hooks\/[A-Za-z]+$/.test(p)) assert.ok(after.get(p)!.startsWith(v.slice(0, -1)), `${f.target} ${p}`);
        else assert.equal(after.get(p), v, `${f.target} ${p}`);
      }
    } else {
      assert.ok(f.after.startsWith(before), 'TOML: original bytes are a prefix');
      assert.equal(f.after.slice(before.length), `\n${codexBlock(MCP)}`);
    }
  }
});

test('the plan is deterministic and carries no per-run value', () => {
  const a = plan(homeA());
  const b = plan(homeA());
  assert.deepEqual(a.map((f) => f.after), b.map((f) => f.after));
  const all = a.map((f) => f.after).join('\n');
  for (const banned of ['LAB_CANARY', 'AIHUB_HOME', '--log', '--deny', '$(', '`']) {
    for (const ins of a.flatMap((f) => f.insertions)) assert.ok(!ins.text.includes(banned), banned);
  }
  assert.equal((all.match(/--app claude --event/g) ?? []).length, 6);
  assert.equal((all.match(/--app codex --event/g) ?? []).length, 8);
});

test('missing files are created from {} / empty, and an existing aihub entry is a conflict (no partial plan)', () => {
  const files = plan(input({}));
  assert.equal(byTarget(files, 'codex-config').after, codexBlock(MCP));
  assert.deepEqual(JSON.parse(byTarget(files, 'cursor-mcp').after), { mcpServers: { aihub: { command: MCP, args: ['--client', 'cursor'] } } });
  const second = planInstall(input({ 'cursor-mcp': byTarget(files, 'cursor-mcp').after, 'codex-config': byTarget(files, 'codex-config').after,
    'claude-settings': byTarget(files, 'claude-settings').after }));
  assert.equal(second.ok, false);
  assert.deepEqual(!second.ok && second.conflicts.map((c) => c.target).sort(), ['claude-settings', 'codex-config', 'cursor-mcp']);
});

test('conflicts refuse the whole install', () => {
  const cases: [TargetId, string, RegExp][] = [
    ['codex-config', 'mcp_servers = { other = { command = "x" } }\n', /mcp-servers-not-a-table/],
    ['codex-config', '[mcp_servers.aihub]\ncommand = "x"\n', /aihub-server-defined/],
    ['codex-config', '[mcp_servers]\naihub.command = "x"\n', /aihub-server-defined/],
    ['codex-config', 'notes = """\nunterminated\n', /unterminated/],
    ['claude-settings', '{"hooks": []}', /not an object/],
    ['claude-settings', '{"hooks": {"Stop": {}}}', /not an array/],
    ['claude-settings', '// jsonc\n{}', /comments/],
    ['claude-settings', '[]', /top level/],
    ['cursor-mcp', '{"mcpServers":{"aihub":{"command":"x"}}}', /already exists/],
  ];
  for (const [t, text, re] of cases) {
    const p = planInstall(input({ [t]: text }));
    assert.equal(p.ok, false, text);
    assert.match(!p.ok ? p.conflicts[0].reason : '', re, text);
  }
});

test('TOML scanner ignores markers and headers inside multi-line strings and arrays', () => {
  const s = scanToml(read('codex-config'));
  assert.deepEqual(s.startMarkers, []);
  assert.deepEqual(s.headers.map((h) => h.path.join('.')), ['profiles.fast', 'mcp_servers.other', 'skills']);
  assert.ok(s.keys.some((k) => k.path.join('|') === 'quoted.key'));
});

test('round trip: install → user edits → uninstall keeps every user edit; TOML byte-identical to original + edits', () => {
  const files = plan(homeA());
  // user edits after install: an unrelated hook, a changed setting, reordered entries, TOML comment + new table
  const claude = byTarget(files, 'claude-settings').after
    .replace('"model": "haiku"', '"model": "sonnet"')
    .replace('"Notification": [', '"SubagentStop": [ { "hooks": [ { "type": "command", "command": "/Users/fake/bin/later" } ] } ],\n        "Notification": [');
  const codexToml = `# a comment the user added on top\n${byTarget(files, 'codex-config').after.replace('model = "gpt-5-mini"', 'model = "gpt-5-nano"')}\n[profiles.later]\nmodel = "x"\n`;
  const cursor = byTarget(files, 'cursor-mcp').after.replace('{"mcpServers":{', '{"later":true,"mcpServers":{');
  // reorder: move the user's PreToolUse group after AI Hub's in codex hooks? codex has no user PreToolUse; reorder Stop instead
  const codexHooksAfter = byTarget(files, 'codex-hooks').after;
  const stop = parseJson(codexHooksAfter);
  const stopArr = at(stop, '/hooks/Stop')!;
  assert.equal(stopArr.kind === 'array' && stopArr.items.length, 2);
  const [u, h] = stopArr.kind === 'array' ? stopArr.items : [];
  const swapped = codexHooksAfter.slice(0, u.start) + codexHooksAfter.slice(h.start, h.end) + codexHooksAfter.slice(u.end, h.start) + codexHooksAfter.slice(u.start, u.end) + codexHooksAfter.slice(h.end);

  const un = (t: TargetId, text: string) => planUninstall(byTarget(files, t).format, text, byTarget(files, t).entries);
  const rc = un('claude-settings', claude);
  assert.ok(rc.outcomes.every((o) => o.status === 'removed'), JSON.stringify(rc.outcomes));
  assert.equal(rc.after, read('claude-settings').replace('"model": "haiku"', '"model": "sonnet"')
    .replace('"Notification": [', '"SubagentStop": [ { "hooks": [ { "type": "command", "command": "/Users/fake/bin/later" } ] } ],\n        "Notification": ['));
  assert.ok(!rc.after.includes('aihub'));

  const rt = un('codex-config', codexToml);
  assert.equal(rt.outcomes[0].status, 'removed');
  assert.equal(rt.after, `# a comment the user added on top\n${read('codex-config').replace('model = "gpt-5-mini"', 'model = "gpt-5-nano"')}\n[profiles.later]\nmodel = "x"\n`);

  const rm = un('cursor-mcp', cursor);
  assert.equal(rm.after, read('cursor-mcp').replace('{"mcpServers":{', '{"later":true,"mcpServers":{'));

  const rh = un('codex-hooks', swapped);
  assert.ok(rh.outcomes.every((o) => o.status === 'removed'));
  assert.ok(!rh.after.includes('aihub'));
  assert.deepEqual(JSON.parse(rh.after), JSON.parse(read('codex-hooks')));
  assert.deepEqual(rh.containersRemoved.length, 7, 'event arrays AI Hub created are gone; Stop (user-owned) stays');
});

test('uninstall from a pristine install restores the original bytes exactly (all four files)', () => {
  for (const f of plan(homeA())) {
    const r = planUninstall(f.format, f.after, f.entries);
    assert.equal(r.after, f.before, f.target);
  }
  for (const f of plan(input({}))) {
    const r = planUninstall(f.format, f.after, f.entries);
    assert.equal(r.after, f.format === 'toml' ? '' : '{}\n', `${f.target}: created file is emptied, never deleted`);
  }
});

test('an AI Hub entry or block edited after install is left in place and reported', () => {
  const files = plan(homeA());
  const c = byTarget(files, 'claude-settings');
  const edited = c.after.replace(/(--event Stop",\s*"timeout": )10/, '$130');
  assert.notEqual(edited, c.after);
  const r = planUninstall('json', edited, c.entries);
  const stop = r.outcomes.find((o) => o.entry.kind === 'hook' && o.entry.event === 'Stop')!;
  assert.equal(stop.status, 'modified');
  assert.ok(r.after.includes('--event Stop'));
  assert.equal(r.outcomes.filter((o) => o.status === 'removed').length, 5);

  const t = byTarget(files, 'codex-config');
  const tEdited = t.after.replace('args = ["--client", "codex"]', 'args = ["--client", "codex", "--verbose"]');
  const rt = planUninstall('toml', tEdited, t.entries);
  assert.equal(rt.outcomes[0].status, 'modified');
  assert.equal(rt.after, tEdited);

  const m = byTarget(files, 'cursor-mcp');
  const rm = planUninstall('json', m.after.replace('"--client",', '"--client", "--x",'), m.entries);
  assert.equal(rm.outcomes[0].status, 'modified');
});

test('TOML removal refuses duplicated markers and keys written after the block', () => {
  const block = codexBlock(MCP);
  const files = plan(homeA());
  const t = byTarget(files, 'codex-config');
  const sha = (t.entries[0] as { blockSha256: string }).blockSha256;
  assert.equal(removeBlock(`${t.after}${BLOCK_START}\n`, sha, '\n').status, 'ambiguous');
  assert.equal(removeBlock(`${t.after}stray = 1\n`, sha, '\n').status, 'keys-after-block');
  assert.equal(removeBlock(`${t.after}\n[later]\nstray = 1\n`, sha, '\n').status, 'removed');
  assert.equal(removeBlock('a = 1\n', sha, '\n').status, 'absent');
  assert.ok(block.endsWith(`${BLOCK_END}\n`));
});

test('a file without a trailing newline gets a recorded two-newline prefix that uninstall removes', () => {
  const original = readFileSync(join(FIX, 'toml', 'no-newline.toml'), 'utf8');
  assert.ok(!original.endsWith('\n'));
  const f = byTarget(plan(input({ 'codex-config': original })), 'codex-config');
  assert.ok(f.after.startsWith(`${original}\n\n${BLOCK_START}`));
  assert.equal(planUninstall('toml', f.after, f.entries).after, original);
});

test('python tomllib (when present) parses every TOML output and sees mcp_servers.aihub plus all original keys', (t) => {
  const py = spawnSync('python3', ['-I', '-c', 'import tomllib'], { encoding: 'utf8' });
  if (py.status !== 0) { t.skip('python3 tomllib not available'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'aihub-toml-'));
  const cases = [read('codex-config'), readFileSync(join(FIX, 'toml', 'no-newline.toml'), 'utf8'), ''];
  for (const [k, original] of cases.entries()) {
    const f = byTarget(plan(input({ 'codex-config': original })), 'codex-config');
    const before = join(dir, `b${k}.toml`); const after = join(dir, `a${k}.toml`);
    writeFileSync(before, original); writeFileSync(after, f.after);
    const code = 'import tomllib,sys,json\nb=tomllib.load(open(sys.argv[1],"rb"));a=tomllib.load(open(sys.argv[2],"rb"))\n' +
      's=a["mcp_servers"].pop("aihub")\nif not a["mcp_servers"]: a.pop("mcp_servers")\nprint(json.dumps([a==b,s],sort_keys=True))';
    const r = spawnSync('python3', ['-I', '-c', code, before, after], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [true, { args: ['--client', 'codex'], command: MCP }]);
  }
});

// ---- fix round 1 -----------------------------------------------------------------------------------------------------

function tomllibOk(text: string): boolean | null {
  const py = spawnSync('python3', ['-I', '-c', 'import tomllib,sys; tomllib.loads(sys.stdin.read())'], { input: text, encoding: 'utf8' });
  if (py.error) return null;
  return py.status === 0;
}

test('M12-I1: no-final-newline original + content appended after the block → uninstall keeps a line terminator (valid TOML)', () => {
  const original = '[features]\nx = true';
  const f = byTarget(plan(input({ 'codex-config': original })), 'codex-config');
  const later = '[profiles.later]\nmodel = "x"\n';
  const r = planUninstall('toml', f.after + later, f.entries);
  assert.equal(r.outcomes[0].status, 'removed');
  assert.equal(r.after, `${original}\n${later}`, 'original + one terminator + the later edit');
  const ok = tomllibOk(r.after);
  if (ok !== null) assert.equal(ok, true);
  // block still at EOF → exact original bytes
  assert.equal(planUninstall('toml', f.after, f.entries).after, original);
});

test('M12-I1: a deleted blank separator never costs the user their own final newline', () => {
  const original = 'a = 1\n';
  const f = byTarget(plan(input({ 'codex-config': original })), 'codex-config');
  assert.equal(f.after, `a = 1\n\n${codexBlock(MCP)}`);
  const noBlank = f.after.replace('a = 1\n\n', 'a = 1\n');
  assert.equal(planUninstall('toml', noBlank, f.entries).after, 'a = 1\n');
  const withLater = `${noBlank}[later]\nk = 1\n`;
  const r = planUninstall('toml', withLater, f.entries).after;
  assert.equal(r, 'a = 1\n[later]\nk = 1\n');
  const ok = tomllibOk(r);
  if (ok !== null) assert.equal(ok, true);
});

test('M12-I4: end marker displaced below a table a TOML writer appended → body + marker removed, the table kept', () => {
  const original = read('codex-config');
  const f = byTarget(plan(input({ 'codex-config': original })), 'codex-config');
  // toml_edit-like layout: the trailing comment (our end marker) moves below a newly appended table
  const table = '\n[projects."/Users/fake/dev/lab-repo"]\ntrust_level = "trusted"\n';
  const displaced = f.after.replace(`${BLOCK_END}\n`, '') + table + `${BLOCK_END}\n`;
  const r = planUninstall('toml', displaced, f.entries);
  assert.equal(r.outcomes[0].status, 'removed-displaced');
  assert.equal(r.after, original + table);
  assert.ok(!r.after.includes('mcp_servers.aihub') && !r.after.includes(BLOCK_END));
  const ok = tomllibOk(r.after);
  if (ok !== null) assert.equal(ok, true);
  // a displaced marker whose body was edited is still `modified`
  const edited = displaced.replace('"--client", "codex"', '"--client", "codex", "-v"');
  assert.equal(planUninstall('toml', edited, f.entries).outcomes[0].status, 'modified');
  // keys written right after our body (they would be inside our table) still refuse
  const keysIn = f.after.replace(`${BLOCK_END}\n`, 'stray = 1\n') + `${BLOCK_END}\n`;
  assert.equal(planUninstall('toml', keysIn, f.entries).outcomes[0].status, 'keys-after-block');
});

test('M12R-I3: two identical AI Hub hook groups in one array → ambiguous, file byte-identical, nothing removed', () => {
  const c = byTarget(plan(homeA()), 'claude-settings');
  const root = parseJson(c.after);
  const hook = c.entries.find((e) => e.kind === 'hook' && e.event === 'Stop')!;
  assert.ok(hook.kind === 'hook');
  const arr = at(root, hook.pointer)!;
  assert.equal(arr.kind, 'array');
  const k = arr.kind === 'array' ? arr.items.findIndex((x) => sha256(canonical(c.after, x)) === hook.entrySha256) : -1;
  const item = arr.kind === 'array' ? arr.items[k] : null;
  const group = c.after.slice(item!.start, item!.end);
  const dup = c.after.slice(0, item!.end) + ', ' + group + c.after.slice(item!.end);   // a user-made duplicate
  assert.doesNotThrow(() => parseJson(dup));
  const r = planUninstall('json', dup, c.entries);
  assert.equal(r.after, dup, 'byte-identical');
  assert.equal(r.outcomes.find((o) => o.entry === hook)!.status, 'ambiguous');
  assert.equal(r.outcomes.filter((o) => o.status === 'removed').length, 0, 'no partial edit of the file');
});
