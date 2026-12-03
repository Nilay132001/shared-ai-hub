// install.test.ts — 12.1 inventory and 12.3 apply / verify / uninstall / restore in synthetic temp homes.
// No test uses the real home: every Ctx names a temp home, and the guard is tested with a temp "real home".
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, linkSync, renameSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { targetPath, type TargetId } from '../../src/install/entries.ts';
import { apply, assertHomeAllowed, dryRun, installPaths, InstallRefused, inventory, readManifest, restoreFromBackup, restorePreview, setRealHomeForTests, uninstall, verify, type Ctx } from '../../src/install/install.ts';

const FIX = new URL('./fixtures/', import.meta.url).pathname;
const GOLDEN = new URL('./golden/', import.meta.url).pathname;
const HOOK = '/Users/fake/Library/Application Support/AIHub/bin/aihub-hook';
const MCP = '/Users/fake/Library/Application Support/AIHub/bin/aihub-mcp';
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

function lab(omit: string | null = null): Ctx {
  const root = mkdtempSync(join(tmpdir(), 'aihub-inst-'));
  const home = join(root, 'home');
  cpSync(join(FIX, 'home-a'), home, { recursive: true, filter: (src) => omit === null || !src.includes(`/${omit}`) });
  // an unrelated file standing in for app state the installer must never touch (e.g. wherever Codex keeps hook trust)
  writeFileSync(join(home, '.codex', 'unrelated-state.json'), '{"trusted":["synthetic"]}\n');
  return { home, hubHome: join(root, 'hub') };
}
const text = (c: Ctx, t: TargetId) => readFileSync(targetPath(c.home, t), 'utf8');
function treeHashes(dir: string, skip: Set<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const p = join(e.parentPath, e.name);
    if (!skip.has(p)) out[relative(dir, p)] = sha(readFileSync(p));
  }
  return out;
}
const WRITTEN = (c: Ctx) => new Set((['claude-settings', 'codex-hooks', 'codex-config', 'cursor-mcp'] as TargetId[]).map((t) => targetPath(c.home, t)));

/** Every other spelling of one directory: case variants of each component, the /System/Volumes/Data firmlink, a symlink. */
function spellings(dir: string): string[] {
  const real = realpathSync.native(dir);
  const out = [real.toUpperCase(), real.replace(/\/([^/]+)$/, (_m, b: string) => `/${b.toUpperCase()}`),
    real.split('/').map((x, k) => (k % 2 ? x.toUpperCase() : x)).join('/'), `/System/Volumes/Data${real}`,
    `/system/volumes/data${real.toUpperCase()}`, `${real}/./`, `${real}/../${real.split('/').pop()}`];
  const link = join(mkdtempSync(join(tmpdir(), 'aihub-link-')), 'h');
  symlinkSync(real, link);
  return [...out, link, dir];
}

test('M12-C1 home guard: every spelling of the real home is refused without --real-home (identity, not strings)', (t) => {
  const c = lab();
  t.after(() => setRealHomeForTests(null));
  setRealHomeForTests(c.home);                                   // a temp dir stands in for the passwd home
  for (const h of spellings(c.home)) {
    assert.throws(() => assertHomeAllowed({ ...c, home: h }), /real home without --real-home|cannot resolve/, h);
    if (existsSync(h)) assert.doesNotThrow(() => assertHomeAllowed({ ...c, home: h, allowRealHome: true }), h);
  }
  // the reverse: the stand-in spelled differently, the home given exactly
  setRealHomeForTests(`/System/Volumes/Data${realpathSync.native(c.home).toUpperCase()}`);
  assert.throws(() => assertHomeAllowed(c), /real home without --real-home|cannot resolve/);
  setRealHomeForTests(c.home);
  assert.throws(() => assertHomeAllowed({ ...c, home: join(c.home, 'does-not-exist') }), /cannot resolve home/, 'fail closed');
  assert.throws(() => assertHomeAllowed({ ...c, home: 'rel' }), /absolute/);
  const other = lab();
  assert.throws(() => assertHomeAllowed({ ...other, allowRealHome: true }), /not the real home/);
  assert.doesNotThrow(() => assertHomeAllowed(other));
  setRealHomeForTests(join(c.home, 'gone'));
  assert.throws(() => assertHomeAllowed(other), /cannot resolve the real home/, 'unresolvable real home fails closed');
  setRealHomeForTests(null);
  assert.doesNotThrow(() => assertHomeAllowed(other), 'default = passwd home, never a temp dir');
});

test('M12-C1: the real-home stand-in setter is unavailable outside node --test', () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { setRealHomeForTests } from ${JSON.stringify(new URL('../../src/install/install.ts', import.meta.url).href)}; try { setRealHomeForTests('/'); console.log('ALLOWED'); } catch { console.log('REFUSED'); }`],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: mkdtempSync(join(tmpdir(), 'aihub-h-')) } });
  assert.equal(r.stdout.trim(), 'REFUSED', r.stderr);
});

test('M12-M2: a hub home inside an app config dir is refused; a hub home unlike the hook\'s gives a warning', () => {
  const c = lab();
  assert.throws(() => assertHomeAllowed({ ...c, hubHome: join(c.home, '.codex', 'hub') }), /hub home inside \.codex/);
  assert.throws(() => assertHomeAllowed({ ...c, hubHome: join(c.home.toUpperCase(), '.CLAUDE') }), /hub home inside \.claude|cannot resolve/);
  const d = dryRun(c, HOOK, MCP);
  assert.ok(d.warnings.some((w) => w.includes('differs from the hub home the hook resolves')));
});

test('symlinked config dirs or files are refused (no escape from the temp home)', () => {
  const c = lab('.cursor');
  const elsewhere = mkdtempSync(join(tmpdir(), 'aihub-elsewhere-'));
  symlinkSync(elsewhere, join(c.home, '.cursor'));
  assert.throws(() => inventory(c), /symbolic link refused/);
  const d = dryRun(c, HOOK, MCP);
  assert.equal(d.ok, false);
  assert.match(d.refusals.join(), /symbolic link refused/);
});

test('12.1 inventory: hashes and names only, no values; read-only', () => {
  const c = lab();
  const before = treeHashes(c.home, new Set());
  const inv = inventory(c);
  assert.deepEqual(treeHashes(c.home, new Set()), before, 'inventory wrote nothing');
  const by = Object.fromEntries(inv.map((i) => [i.target, i]));
  assert.deepEqual(by['claude-settings'].hookEvents, { PreToolUse: 1, Notification: 1 });
  assert.deepEqual(by['codex-config'].mcpServers, ['other']);
  assert.deepEqual(by['codex-config'].tables, ['profiles.fast', 'mcp_servers.other', '[[skills]]']);
  assert.deepEqual(by['cursor-mcp'].mcpServers, ['other']);
  assert.deepEqual(by['cursor-hooks'].hookEvents, { stop: 1 });
  assert.equal(by['claude-settings'].sha256, sha(text(c, 'claude-settings')));
  const json = JSON.stringify(inv);
  for (const value of ['user-guard', 'notify-done', 'localhost', 'gpt-5', 'haiku', 'cursor-stop']) assert.ok(!json.includes(value), value);
});

test('apply needs the dry-run token; a wrong token or a file changed since the dry run writes nothing', () => {
  const c = lab();
  const before = treeHashes(c.home, new Set());
  const d = dryRun(c, HOOK, MCP);
  assert.ok(d.ok, d.refusals.join());
  assert.throws(() => apply(c, HOOK, MCP, '0000000000000000'), /token mismatch/);
  writeFileSync(targetPath(c.home, 'claude-settings'), text(c, 'claude-settings').replace('haiku', 'opus'));
  assert.throws(() => apply(c, HOOK, MCP, d.token!), /token mismatch/);
  const after = treeHashes(c.home, new Set());
  delete before['.claude/settings.json']; delete after['.claude/settings.json'];
  assert.deepEqual(after, before);
  assert.equal(readManifest(c.hubHome), null);
});

test('apply writes the golden files, backups, a manifest; keeps modes; touches nothing else', () => {
  const c = lab();
  chmodSync(targetPath(c.home, 'codex-config'), 0o640);
  const others = treeHashes(c.home, WRITTEN(c));
  const originals = Object.fromEntries((['claude-settings', 'codex-hooks', 'codex-config', 'cursor-mcp'] as TargetId[]).map((t) => [t, text(c, t)]));
  const d = dryRun(c, HOOK, MCP);
  const r = apply(c, HOOK, MCP, d.token!);
  assert.deepEqual(r.written, ['claude-settings', 'codex-hooks', 'codex-config', 'cursor-mcp']);
  for (const t of r.written) assert.equal(text(c, t), readFileSync(join(GOLDEN, `home-a.${t}.after`), 'utf8'), t);
  assert.equal(statSync(targetPath(c.home, 'codex-config')).mode & 0o777, 0o640);
  assert.deepEqual(treeHashes(c.home, WRITTEN(c)), others, 'cursor hooks.json and app state untouched');
  const m = readManifest(c.hubHome)!;
  assert.equal(m.state, 'installed');
  assert.equal(m.codexTrust, 'pending-nilay-review');
  for (const f of m.files) assert.equal(readFileSync(f.backup!, 'utf8'), originals[f.target]);
  assert.equal(statSync(installPaths(c.hubHome).manifest).mode & 0o777, 0o600);
  assert.ok(r.nextSteps.some((s) => s.includes('/hooks')));
  assert.ok(r.nextSteps.some((s) => s.startsWith('Claude MCP') && s.includes('claude mcp add --scope user aihub')));
  assert.ok(verify(c).ok);
  assert.equal(dryRun(c, HOOK, MCP).ok, false, 'second install refused while a manifest exists');
});

test('a missing app config directory is refused, never created', () => {
  const c = lab('.cursor');
  const d = dryRun(c, HOOK, MCP);
  assert.equal(d.ok, false);
  assert.match(d.refusals.join(), /cursor-mcp: config directory missing/);
});

test('12.3 cycle: install → unrelated edits → uninstall → edits kept, 0 aihub entries, TOML = original + edits, state untouched', () => {
  const c = lab();
  const originals = Object.fromEntries((['claude-settings', 'codex-hooks', 'codex-config', 'cursor-mcp'] as TargetId[]).map((t) => [t, text(c, t)]));
  const others = treeHashes(c.home, WRITTEN(c));
  apply(c, HOOK, MCP, dryRun(c, HOOK, MCP).token!);
  // the user (or the app) changes things after install
  writeFileSync(targetPath(c.home, 'claude-settings'), text(c, 'claude-settings').replace('"model": "haiku"', '"model": "sonnet"'));
  writeFileSync(targetPath(c.home, 'codex-config'), `${text(c, 'codex-config')}\n[profiles.later]\nmodel = "x"\n`);
  const rep = uninstall(c);
  assert.ok(rep.files.every((f) => f.outcomes.every((o) => o.status === 'removed')), JSON.stringify(rep));
  assert.equal(text(c, 'claude-settings'), originals['claude-settings'].replace('"model": "haiku"', '"model": "sonnet"'));
  assert.equal(text(c, 'codex-config'), `${originals['codex-config']}\n[profiles.later]\nmodel = "x"\n`);
  assert.equal(text(c, 'codex-hooks'), originals['codex-hooks']);
  assert.equal(text(c, 'cursor-mcp'), originals['cursor-mcp']);
  for (const t of ['claude-settings', 'codex-hooks', 'codex-config', 'cursor-mcp'] as TargetId[]) {
    // (the fixture's own multi-line string mentions the marker text, so look for entries, not the word)
    for (const mark of ['aihub-hook', 'aihub-mcp', 'mcp_servers.aihub', '"aihub"']) assert.ok(!text(c, t).includes(mark), `${t} ${mark}`);
  }
  assert.deepEqual(treeHashes(c.home, WRITTEN(c)), others, 'Codex state file (trust stand-in) unchanged by install and uninstall');
  assert.equal(readManifest(c.hubHome), null);
  assert.equal(readdirSync(installPaths(c.hubHome).history).length, 1, 'manifest moved to history, not deleted');
  assert.throws(() => uninstall(c), InstallRefused);
});

test('an AI Hub entry edited after install is left, reported, and the manifest kept', () => {
  const c = lab();
  apply(c, HOOK, MCP, dryRun(c, HOOK, MCP).token!);
  writeFileSync(targetPath(c.home, 'codex-config'), text(c, 'codex-config').replace('args = ["--client", "codex"]', 'args = ["--client", "codex", "-v"]'));
  const rep = uninstall(c);
  const toml = rep.files.find((f) => f.target === 'codex-config')!;
  assert.equal(toml.outcomes[0].status, 'modified');
  assert.ok(text(c, 'codex-config').includes('"-v"'));
  assert.notEqual(readManifest(c.hubHome), null, 'manifest kept while an entry is left');
});

test('restore-from-backup is refused without the explicit flag and a matching preview token', () => {
  const c = lab();
  const original = text(c, 'claude-settings');
  apply(c, HOOK, MCP, dryRun(c, HOOK, MCP).token!);
  const later = text(c, 'claude-settings').replace('"model": "haiku"', '"model": "sonnet"');
  writeFileSync(targetPath(c.home, 'claude-settings'), later);
  assert.throws(() => restoreFromBackup(c, { discardLaterChanges: false, token: 'x' }), /--discard-later-changes/);
  assert.throws(() => restoreFromBackup(c, { discardLaterChanges: true, token: '0000000000000000' }), /token mismatch/);
  assert.equal(text(c, 'claude-settings'), later, 'refusals wrote nothing');
  const pv = restorePreview(c);
  const p = pv.items.find((x) => x.target === 'claude-settings')!;
  assert.ok(p.laterChanges.includes('/model'));
  assert.ok(p.laterChanges.includes('/hooks/SessionStart'));
  restoreFromBackup(c, { discardLaterChanges: true, token: pv.token });
  assert.equal(text(c, 'claude-settings'), original);
  const kept = readdirSync(join(c.hubHome, 'backups', 'restore'), { recursive: true }).map(String);
  assert.ok(kept.some((k) => k.endsWith('claude-settings')), 'pre-restore bytes kept');
});

test('M12-M5: restore reports files the install created as not-restored', () => {
  const c = lab();
  writeFileSync(join(c.home, '.cursor', 'keep.txt'), 'x');
  // cursor mcp.json absent before install → created by install
  const root = mkdtempSync(join(tmpdir(), 'aihub-inst-'));
  const home = join(root, 'home');
  cpSync(join(FIX, 'home-a'), home, { recursive: true, filter: (src) => !src.endsWith('/.cursor/mcp.json') });
  const c2: Ctx = { home, hubHome: join(root, 'hub') };
  apply(c2, HOOK, MCP, dryRun(c2, HOOK, MCP).token!);
  const pv = restorePreview(c2);
  const m = pv.items.find((i) => i.target === 'cursor-mcp')!;
  assert.equal(m.action, 'not-restored');
  restoreFromBackup(c2, { discardLaterChanges: true, token: pv.token });
  assert.ok(text(c2, 'cursor-mcp').includes('aihub'), 'left in place, as reported');
});

test('M12-I2: uninstall / verify / restore refuse a manifest that belongs to another home; restore refuses a tampered backup', () => {
  const a = lab();
  const b = lab();
  apply(a, HOOK, MCP, dryRun(a, HOOK, MCP).token!);
  const bBefore = treeHashes(b.home, new Set());
  const cross: Ctx = { home: b.home, hubHome: a.hubHome };
  assert.throws(() => uninstall(cross), /belongs to another home/);
  assert.throws(() => verify(cross), /belongs to another home/);
  assert.throws(() => restorePreview(cross), /belongs to another home/);
  assert.deepEqual(treeHashes(b.home, new Set()), bBefore, 'home B untouched');
  const m = readManifest(a.hubHome)!;
  const bak = m.files.find((f) => f.target === 'cursor-mcp')!.backup!;
  writeFileSync(bak, '{"tampered":true}\n');
  assert.throws(() => restorePreview(a), /does not match the recorded pre-install hash/);
  assert.ok(text(a, 'cursor-mcp').includes('aihub'), 'nothing restored');
});

test('M12-I3: a non-UTF-8 config is refused (bytes untouched); inventory reports it', () => {
  const c = lab();
  const p = targetPath(c.home, 'cursor-mcp');
  const bytes = Buffer.concat([Buffer.from('{"mcpServers":{},"x":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  writeFileSync(p, bytes);
  const d = dryRun(c, HOOK, MCP);
  assert.equal(d.ok, false);
  assert.match(d.refusals.join(), /not valid UTF-8/);
  assert.ok(readFileSync(p).equals(bytes));
  const inv = inventory(c).find((i) => i.target === 'cursor-mcp')!;
  assert.equal(inv.parse, 'error');
  assert.match(inv.error!, /UTF-8/);
});

test('M12-I3: backups are the exact bytes read (multi-byte UTF-8, CRLF)', () => {
  const c = lab();
  const p = targetPath(c.home, 'claude-settings');
  const bytes = Buffer.from('{\r\n  "name": "Zo\u00eb \u{1F600}"\r\n}\r\n', 'utf8');
  writeFileSync(p, bytes);
  apply(c, HOOK, MCP, dryRun(c, HOOK, MCP).token!);
  const m = readManifest(c.hubHome)!;
  assert.ok(readFileSync(m.files.find((f) => f.target === 'claude-settings')!.backup!).equals(bytes));
  uninstall(c);
  assert.ok(readFileSync(p).equals(bytes), 'install + uninstall is byte-identical');
});

test('M12-M6: inventory counts AI Hub entries found without a manifest (report only)', () => {
  const c = lab();
  apply(c, HOOK, MCP, dryRun(c, HOOK, MCP).token!);
  const by = Object.fromEntries(inventory(c).map((i) => [i.target, i.aihubEntries]));
  assert.deepEqual(by, { 'claude-settings': 6, 'codex-hooks': 8, 'codex-config': 2, 'cursor-hooks': 0, 'cursor-mcp': 1 });
});

test('fix round 1: a corrupted current config does not block the restore preview or restore', () => {
  const c = lab();
  const original = text(c, 'claude-settings');
  apply(c, HOOK, MCP, dryRun(c, HOOK, MCP).token!);
  writeFileSync(targetPath(c.home, 'claude-settings'), '{ "broken": ');
  const pv = restorePreview(c);
  const p = pv.items.find((x) => x.target === 'claude-settings')!;
  assert.equal(p.action, 'restore');
  assert.ok(p.laterChanges.some((l) => l.includes('unparseable')), p.laterChanges.join());
  restoreFromBackup(c, { discardLaterChanges: true, token: pv.token });
  assert.equal(text(c, 'claude-settings'), original);
});

test('M12R-I2: a hard-linked target (nlink > 1) is refused for reads, plan and apply; the other file is never copied', () => {
  const c = lab();
  const outside = join(mkdtempSync(join(tmpdir(), 'aihub-other-')), 'settings.json');   // stands in for another home's file
  writeFileSync(outside, '{"other": true}\n');
  const target = targetPath(c.home, 'claude-settings');
  renameSync(target, `${target}.unused`);             // moved aside, never deleted
  linkSync(outside, target);                          // the fake home's file is now a hard link to the outside file
  assert.equal(statSync(target).nlink, 2);
  const d = dryRun(c, HOOK, MCP);
  assert.equal(d.ok, false);
  assert.ok(d.refusals.some((r) => /hard link/.test(r)), d.refusals.join('; '));
  assert.throws(() => apply(c, HOOK, MCP, 'x'), InstallRefused);
  assert.equal(readFileSync(outside, 'utf8'), '{"other": true}\n');
  assert.ok(!existsSync(installPaths(c.hubHome).manifest));
});
