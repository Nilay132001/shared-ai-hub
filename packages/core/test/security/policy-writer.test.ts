// packages/core/test/security/policy-writer.test.ts — Task 5.1: the only writer of `config/policy.compiled.json`, whose
// format M2 owns (m2-formats.md §3). The compiled default + two fake projects equals M2's golden fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseProjectsToml } from '../../src/config.ts';
import {
  CANDIDATE_PRODUCTION_TOOLS, COMPILED_KEYS, compilePolicy, DEFAULT_PRODUCTION_TOOLS, DEFAULT_SETTINGS, parsePolicySettings,
  serializeCompiledPolicy, validateCompiledPolicy, weakenings, writeCompiledPolicy,
} from '../../src/security/policy.ts';
import type { CompiledPolicyV1, PolicySettingsV1 } from '../../src/security/policy.ts';
import { sha256 } from '../../src/security/common.ts';
import { tmp } from './helpers.ts';

const GOLDEN_FILE = fileURLToPath(new URL('../../../../testdata/policy/golden.json', import.meta.url));
const golden = JSON.parse(readFileSync(GOLDEN_FILE, 'utf8'));
const goldenProjects = parseProjectsToml([
  '[projects."/Users/fake/dev/secret-project"]', 'access = "restricted"', '',
  '[projects."/Users/fake/dev/lab-repo"]', 'access = "internal"', 'providers = ["claude", "codex"]',
].join('\n'));

test('compiled default + the two fake projects equals the M2 golden, key order included', () => {
  const p = compilePolicy({ projects: goldenProjects, settings: DEFAULT_SETTINGS });
  assert.deepEqual(p, golden);
  const text = serializeCompiledPolicy(p);
  assert.deepEqual(Object.keys(JSON.parse(text)), Object.keys(golden));
  assert.deepEqual(JSON.parse(text), golden);
  assert.ok(validateCompiledPolicy(golden).ok, 'the M2 golden passes the TypeScript mirror of the strict reader');
});

test('decisions 1–4 by default: risky denied, edit gate off, stale check on, production tools flagged never denied', () => {
  const p = compilePolicy({ projects: goldenProjects, settings: DEFAULT_SETTINGS });
  assert.equal(p.riskyAction, 'deny');
  assert.equal(p.editGate, false);
  assert.equal(p.staleCheck, true);
  assert.deepEqual(p.productionTools, [...DEFAULT_PRODUCTION_TOOLS]);
  assert.ok(!p.denyClasses.includes('production-tool') && !p.riskyClasses.includes('production-tool'));
  for (const t of CANDIDATE_PRODUCTION_TOOLS) assert.ok(!p.productionTools.includes(t), `${t} waits for Nilay (plan Q1)`);
});

test('a projects config with errors compiles to "every project restricted", never to a permissive file', () => {
  const bad = parseProjectsToml('[projects."/Users/fake/dev/x"]\naccess = "public"\n');
  assert.ok(bad.errors.length > 0);
  const p = compilePolicy({ projects: bad, settings: DEFAULT_SETTINGS });
  assert.deepEqual(p.projects, []);
  assert.ok(validateCompiledPolicy(p).ok);
});

test('settings add rules; floors stay; weakening values are reported for the audit note', () => {
  const s: PolicySettingsV1 = { ...DEFAULT_SETTINGS, staleCheck: false, riskyAction: 'allow', extraProductionTools: ['kubectl', 'aws'],
    extraRestrictedPaths: ['~/fake-store'], extraSecretPatterns: ['*.vault'], extraProtectedBranches: ['release'] };
  const p = compilePolicy({ projects: goldenProjects, settings: s });
  assert.deepEqual(p.productionTools, [...DEFAULT_PRODUCTION_TOOLS, 'kubectl']);
  assert.ok(p.restrictedPaths.includes('~/fake-store') && p.secretPatterns.includes('*.vault'));
  assert.deepEqual(p.protectedBranches, ['main', 'master', 'release']);
  assert.deepEqual(p.denyClasses, ['git-push-protected', 'git-force-push', 'restricted-path']);
  assert.deepEqual(weakenings(s), ['staleCheck=false', 'riskyAction=allow']);
  assert.deepEqual(weakenings(DEFAULT_SETTINGS), []);
});

test('policy-settings.json is strict', () => {
  const good = JSON.stringify(DEFAULT_SETTINGS);
  assert.ok(parsePolicySettings(good).ok);
  const variants: Record<string, unknown>[] = [
    { ...DEFAULT_SETTINGS, v: 2 }, { ...DEFAULT_SETTINGS, extra: 1 }, { ...DEFAULT_SETTINGS, riskyAction: 'ask' },
    { ...DEFAULT_SETTINGS, extraProductionTools: ['bin/aws'] }, { ...DEFAULT_SETTINGS, extraSecretPatterns: [''] },
    { ...DEFAULT_SETTINGS, packetMaxBytes: 65537 }, { ...DEFAULT_SETTINGS, leaseIdleMs: 0 }, { ...DEFAULT_SETTINGS, editGate: 'no' },
  ];
  for (const v of variants) assert.equal(parsePolicySettings(JSON.stringify(v)).ok, false, JSON.stringify(v).slice(0, 80));
  const missing: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  delete missing.staleCheck;
  assert.equal(parsePolicySettings(JSON.stringify(missing)).ok, false);
  assert.equal(parsePolicySettings('{oops').ok, false);
});

test('the TypeScript mirror of the M2 reader rejects what M2 rejects, plus anything below the floors', () => {
  const base = compilePolicy({ projects: goldenProjects, settings: DEFAULT_SETTINGS });
  const mut = (f: (p: Record<string, unknown>) => void) => { const c = structuredClone(base) as unknown as Record<string, unknown>; f(c); return c; };
  const bad = [
    mut((p) => { p.version = 2; }), mut((p) => { p.extra = true; }), mut((p) => { delete p.secretPatterns; }),
    mut((p) => { p.denyClasses = ['git-push-protected', 'git-force-push', 'restricted-path', 'production-tool']; }),
    mut((p) => { p.riskyClasses = ['git-force-push']; }), mut((p) => { p.denyClasses = ['git-push-protected']; }),
    mut((p) => { p.protectedBranches = ['release']; }), mut((p) => { p.secretPatterns = ['*.pem']; }),
    mut((p) => { p.restrictedPaths = ['$AIHUB_HOME']; }), mut((p) => { p.packetMaxBytes = 10; }),
    mut((p) => { p.projects = [{ root: 'rel', access: 'open', providers: [] }]; }),
    mut((p) => { p.projects = [{ root: '/r', access: 'public', providers: [] }]; }),
    mut((p) => { p.projects = [{ root: '/r', access: 'open', providers: ['vscode'] }]; }),
    mut((p) => { p.projects = [{ root: '/r', access: 'open', providers: [], layers: [] }]; }),
  ];
  for (const b of bad) assert.equal(validateCompiledPolicy(b).ok, false, JSON.stringify(b).slice(0, 60));
  assert.deepEqual([...COMPILED_KEYS], Object.keys(golden));
});

test('writeCompiledPolicy: atomic, 0600, returns the sha256 of the bytes, never writes an invalid file', () => {
  const dir = join(tmp('policy'), 'config');
  const p = compilePolicy({ projects: goldenProjects, settings: DEFAULT_SETTINGS });
  const r = writeCompiledPolicy(dir, p);
  assert.ok(r.ok);
  const text = readFileSync(r.value.path, 'utf8');
  assert.equal(r.value.sha256, sha256(text));
  assert.equal(statSync(r.value.path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(text), golden);

  writeFileSync(r.value.path, 'previous');
  const bad = { ...p, packetMaxBytes: 1 } as CompiledPolicyV1;
  const w = writeCompiledPolicy(dir, bad);
  assert.equal(w.ok, false);
  assert.equal(readFileSync(r.value.path, 'utf8'), 'previous', 'an invalid policy never replaces the file');
});
