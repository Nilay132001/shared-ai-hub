// The testdata lint (fixtures plan §1.8) over every committed file under testdata/ and the fixture generators' sources,
// plus the structural rules: no child_process, no Math.random in fixture code, and production code never imports
// the fixtures package.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lineHash, lintTree, parseAllowlist, parseDenylist } from '../src/lint.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const denylist = parseDenylist(readFileSync(join(REPO, 'testdata/lint/denylist.v1.json'), 'utf8'));
const allowlist = parseAllowlist(readFileSync(join(REPO, 'testdata/lint/allow.v1.json'), 'utf8'));

function files(dir: string, ext = /\.ts$/): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).map((r) => join(dir, r))
    .filter((p) => statSync(p).isFile() && ext.test(p));
}

test('testdata/ has no secret-shaped strings, real home paths, real emails or hosts, denylisted names or canaries', () => {
  assert.deepEqual(lintTree(join(REPO, 'testdata'), { denylist, allowlist }), []);
});

test('every allowlist entry still pins an existing line (an edited line loses its exception)', () => {
  for (const e of allowlist.entries) {
    const file = join(REPO, 'testdata', e.file);
    if (!existsSync(file)) continue;   // the owning milestone's file is not merged yet
    const lines = readFileSync(file, 'utf8').split('\n');
    assert.ok(lines.some((l) => lineHash(l) === e.lineSha256), `stale allowlist entry for ${e.file} (${e.rule})`);
  }
});

test('fixture generator sources are lint-clean (no secret literal can enter a generator)', () => {
  const roots = [join(REPO, 'packages/fixtures/src'), join(REPO, 'packages/daemon/test/adapters/gen')];
  for (const r of roots) if (existsSync(r)) assert.deepEqual(lintTree(r, { denylist }), [], r);
});

test('fixture code imports no child_process and never uses Math.random', () => {
  const EXEMPT = new Set(['git-trees.ts']);   // M6 adds its git tree builder here (contract fixtures-lib §0)
  const sources = [...files(join(REPO, 'packages/fixtures/src')), ...files(join(REPO, 'packages/daemon/test/adapters/gen'))];
  assert.ok(sources.length >= 6);
  for (const f of sources) {
    const text = readFileSync(f, 'utf8');
    if (!EXEMPT.has(f.split('/').pop()!)) assert.ok(!/child_process/.test(text), `${relative(REPO, f)} imports child_process`);
    assert.ok(!/Math\.random/.test(text), `${relative(REPO, f)} uses Math.random`);
  }
});

test('production packages never import the test-only fixtures package', () => {
  for (const pkg of ['core', 'daemon', 'cli', 'mcp']) {
    for (const f of files(join(REPO, 'packages', pkg, 'src'))) {
      assert.ok(!importsFixtures(readFileSync(f, 'utf8')), `${relative(REPO, f)} imports packages/fixtures`);
    }
  }
});

/** Any import/export/require/import() specifier naming the fixtures package (review Minor 4). */
function importsFixtures(text: string): boolean {
  const specs = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
  return specs.some((s) => s === '@aihub/fixtures' || s.startsWith('@aihub/fixtures/') || /(^|\/)packages\/fixtures(\/|$)/.test(s) || /(^|\/)fixtures\//.test(s));
}

test('fixtures import matcher: catches every specifier form, not legit look-alikes', () => {
  for (const bad of [`import { x } from '@aihub/fixtures';`, `import x from "@aihub/fixtures/src/tree.ts";`, `export * from '../../packages/fixtures/src/a.ts';`,
    `const m = await import('../../../fixtures/src/secrets.ts');`, `import '../fixtures/index.ts';`, `require('packages/fixtures')`])
    assert.ok(importsFixtures(bad), bad);
  for (const ok of [`import { a } from "../helpers/fixtures.ts";`, `// see fixtures/ docs`, `const p = 'test/fixtures/x';`])
    assert.ok(!importsFixtures(ok), ok);
});
