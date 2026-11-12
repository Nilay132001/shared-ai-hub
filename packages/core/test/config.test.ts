// packages/core/test/config.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RESTRICTED_DEFAULT, loadProjectsConfig, parseProjectsToml, policyFor } from '../src/config.ts';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aihub-cfg-')));

test('unknown repo → restricted', () => {
  const cfg = parseProjectsToml('');
  assert.deepEqual(cfg.errors, []);
  assert.deepEqual(policyFor(cfg, '/nowhere/repo'), { ...RESTRICTED_DEFAULT });
});

test('a listed repo gets its policy; defaults fill optional keys', () => {
  const cfg = parseProjectsToml('[projects."/r/a"]\naccess = "internal"\nproviders = ["claude", "codex"]\n\n[projects."/r/b"]\naccess = "open"\n');
  assert.deepEqual(cfg.errors, []);
  assert.deepEqual(policyFor(cfg, '/r/a'), { access: 'internal', providers: ['claude', 'codex'], crossProjectReads: false });
  assert.deepEqual(policyFor(cfg, '/r/b'), { access: 'open', providers: [], crossProjectReads: false });
});

test('cross_project_reads true and false parse into crossProjectReads', () => {
  const cfg = parseProjectsToml('[projects."/r/a"]\naccess = "open"\ncross_project_reads = true\n\n[projects."/r/b"]\naccess = "open"\ncross_project_reads = false\n');
  assert.deepEqual(cfg.errors, []);
  assert.equal(policyFor(cfg, '/r/a').crossProjectReads, true);
  assert.equal(policyFor(cfg, '/r/b').crossProjectReads, false);
});

for (const [name, text] of [
  ['bad access value', '[projects."/r/a"]\naccess = "public"\n'],
  ['unknown key', '[projects."/r/a"]\naccess = "open"\ncolour = "red"\n'],
  ['relative path', '[projects."r/a"]\naccess = "open"\n'],
  ['duplicate table', '[projects."/r/a"]\naccess = "open"\n[projects."/r/a"]\naccess = "open"\n'],
  ['duplicate key', '[projects."/r/a"]\naccess = "open"\naccess = "internal"\n'],
  ['unknown provider', '[projects."/r/a"]\naccess = "open"\nproviders = ["vscode"]\n'],
  ['garbage line', '[projects."/r/a"]\naccess = "open"\n}{\n'],
  ['missing access', '[projects."/r/a"]\nproviders = ["claude"]\n'],
] as const) {
  test(`malformed config (${name}) → every project restricted + error`, () => {
    const cfg = parseProjectsToml(`[projects."/ok"]\naccess = "open"\n${text}`);
    assert.ok(cfg.errors.length > 0, 'an error is reported');
    assert.equal(cfg.projects.size, 0, 'no project keeps a non-restricted policy');
    assert.equal(policyFor(cfg, '/ok').access, 'restricted');
  });
}

test('a key before any table → error, all restricted', () => {
  const cfg = parseProjectsToml('access = "open"\n[projects."/ok"]\naccess = "open"\n');
  assert.ok(cfg.errors.some((e) => /outside/.test(e)));
  assert.equal(cfg.projects.size, 0);
});

test('missing file → no error, all restricted; unreadable file → error, all restricted', () => {
  const d = tmp();
  const missing = loadProjectsConfig(join(d, 'projects.toml'));
  assert.deepEqual(missing.errors, []);
  assert.equal(policyFor(missing, d).access, 'restricted');
  mkdirSync(join(d, 'dir.toml'));
  const unreadable = loadProjectsConfig(join(d, 'dir.toml'));
  assert.ok(unreadable.errors.length > 0);
});

test('lookup resolves symlinks on both sides', () => {
  const d = tmp();
  const real = join(d, 'repo');
  mkdirSync(real);
  symlinkSync(real, join(d, 'link'));
  const f = join(d, 'projects.toml');
  writeFileSync(f, `[projects."${join(d, 'link')}"]\naccess = "internal"\n`);
  const cfg = loadProjectsConfig(f);
  assert.equal(policyFor(cfg, real).access, 'internal');
  assert.equal(policyFor(cfg, join(d, 'link')).access, 'internal');
});

test('the returned policy is a copy (callers cannot mutate the default)', () => {
  const p = policyFor(parseProjectsToml(''), '/x');
  p.providers.push('claude');
  assert.deepEqual(RESTRICTED_DEFAULT.providers, []);
});
