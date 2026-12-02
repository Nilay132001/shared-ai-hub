// packages/core/test/redact.test.ts — hub-owned replacement for the skipped Companion wiring test ("every jail context's
// redact: is redactToolOutput"). Token-shaped strings are assembled at run time so the repo never contains one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REDACTION_NOTICE, redact, redactText, redactToolOutput } from '../src/redact.ts';

const j = (...p: string[]) => p.join('');
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const random = (n: number, seed: number) => Array.from({ length: n }, (_, i) => ALNUM[(i * 37 + seed) % 62]).join('');

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
const ENTRY = 'core/src/redact.ts';

test('a fake GitHub token is redacted through the hub entry point', () => {
  const token = j('gh', 'p_', random(36, 11));
  assert.equal(redactToolOutput(`x ${token}`), 'x [REDACTED:github-token]');
  assert.equal(redactText(`x ${token}`), 'x [REDACTED:github-token]');
});

test('other secret classes are redacted through the hub entry point', () => {
  const cases: Array<[string, string]> = [
    ['aws-key-id', j('AK', 'IA', 'SYNTHETIC0000000')],
    ['anthropic-key', j('sk', '-ant-', 'api03-', random(30, 3))],
    ['openai-key', j('sk', '-proj-', random(30, 4))],
    ['slack-token', j('xo', 'xb-', '1234567890-', random(12, 5))],
    ['stripe-key', j('sk', '_live_', random(24, 6))],
    ['google-api-key', j('AI', 'za', random(35, 7))],
    ['private-key', j('-----BEGIN ', 'RSA PRIVATE KEY-----\n', 'SYNTHETIC\n', '-----END ', 'RSA PRIVATE KEY-----')],
  ];
  for (const [kind, secret] of cases) {
    const r = redact(`before ${secret} after`);
    assert.ok(r.count >= 1, kind);
    assert.ok(r.text.includes(`[REDACTED:${kind}]`), `${kind}: ${r.text}`);
    assert.ok(!r.text.includes(secret), kind);
  }
  assert.equal(redactToolOutput(j('DB_PASS', 'WORD=', 'hunter2-synthetic')), 'DB_PASSWORD=[REDACTED:value]');
  assert.equal(redactToolOutput(j('postgres://app:', 's3cret-synthetic', '@db.internal:5432/x')),
    'postgres://[REDACTED:credentials]@db.internal:5432/x');
  assert.match(REDACTION_NOTICE, /does not guarantee/);
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === 'vendor-companion' || n === 'node_modules' ? [] : walk(p);
    return n.endsWith('.ts') ? [p] : [];
  });
}

/** Hub source files: every .ts under packages/<pkg>/src, excluding vendor-companion. */
function hubSources(): Array<{ rel: string; src: string }> {
  return readdirSync(PACKAGES).flatMap((pkg) => {
    const dir = join(PACKAGES, pkg, 'src');
    try { statSync(dir); } catch { return []; }
    return walk(dir).map((f) => ({ rel: relative(PACKAGES, f), src: readFileSync(f, 'utf8') }));
  });
}

const VENDORED_REDACTOR = /vendor-companion\/src\/jail\/redact(?:or)?(?:\.ts)?['"]/;
const REDACT_ASSIGN = /\bredact\s*:\s*([^,;}\n]+?)\s*[,;}\n]/g;
const REDACT_SHORTHAND = /[{,]\s*redact\s*[,}]/;
// M10 review M2: method shorthand `redact(t) { … }` and member assignment `x.redact = …` (not `===`). The M5 release
// redactor may be handed over only as `releaseRedact`, and only in the release-redaction ports below.
const REDACT_METHOD = /\bredact\s*\([^)]*\)\s*\{([^}]*)\}/g;
const REDACT_MEMBER_ASSIGN = /\.redact\s*=(?!=)\s*([^;\n]+)/g;
const RELEASE_METHOD_BODY = /^\s*return releaseRedact\(\w+\);\s*$/;
const RELEASE_ARROW = /^\(\w+(?:: string)?\) => releaseRedact\(\w+\)$/;
const RELEASE_REDACT_FILES: ReadonlySet<string> = new Set(['daemon/src/fn/bind.ts', 'daemon/src/takeover/wire.ts']);
// import/export specifier lists (`export { redact, redactText } from …`) are not object literals.
const SPECIFIERS = /\b(?:import|export)\s+(?:type\s+)?\{[^}]*\}\s*from\s*['"][^'"]*['"]/g;

function violations(files: Array<{ rel: string; src: string }>): string[] {
  const out: string[] = [];
  for (const { rel, src } of files) {
    if (rel !== ENTRY && VENDORED_REDACTOR.test(src)) out.push(`${rel}: imports the vendored redactor directly`);
    const code = src.replace(SPECIFIERS, '');
    for (const m of code.matchAll(REDACT_ASSIGN)) if (m[1] !== 'redactToolOutput') out.push(`${rel}: redact: ${m[1]}`);
    if (REDACT_SHORTHAND.test(code)) out.push(`${rel}: shorthand redact property`);
    const release = RELEASE_REDACT_FILES.has(rel);
    for (const m of code.matchAll(REDACT_METHOD)) if (!(release && RELEASE_METHOD_BODY.test(m[1]))) out.push(`${rel}: redact method`);
    for (const m of code.matchAll(REDACT_MEMBER_ASSIGN)) if (!(release && RELEASE_ARROW.test(m[1]))) out.push(`${rel}: .redact = ${m[1]}`);
  }
  return out;
}

test('the scanner catches each violation class (self-test on synthetic sources)', () => {
  const bad = [
    { rel: 'daemon/src/a.ts', src: "import { redactText } from '../../core/src/vendor-companion/src/jail/redactor.ts';" },
    { rel: 'daemon/src/b.ts', src: "const m = await import('../../core/src/vendor-companion/src/jail/redact.ts');" },
    { rel: 'mcp/src/c.ts', src: 'const ctx = { redact: (s: string) => s, x: 1 };' },
    { rel: 'mcp/src/d.ts', src: 'const ctx = { cwd, redact };' },
    { rel: 'cli/src/f.ts', src: "export { redact } from '../../core/src/redact.ts';\nrun({ redact });" },
  ];
  assert.equal(violations(bad).length, 5, violations(bad).join('\n'));
  const good = [
    { rel: ENTRY, src: "export { redactToolOutput, type Redact } from './vendor-companion/src/jail/redact.ts';\nexport {\n  redact, redactText,\n} from './vendor-companion/src/jail/redactor.ts';" },
    { rel: 'mcp/src/e.ts', src: "import { redactToolOutput } from '../../core/src/redact.ts';\nconst ctx = { redact: redactToolOutput, x: 1 };" },
  ];
  assert.deepEqual(violations(good), []);
  // M10 review M2: the method form and `.redact =` assignments are scanned too; the release redactor is allowed only by
  // name (`releaseRedact`) and only in the two release-redaction ports (fn/bind.ts, takeover/wire.ts)
  const bad2 = [
    { rel: 'daemon/src/fn/x.ts', src: 'const d = { redact(t: string) { return t; } };' },
    { rel: 'daemon/src/fn/x.ts', src: 'up.redact = (t: string) => t;' },
    { rel: 'daemon/src/fn/x.ts', src: 'const d = { redact(t: string) { return releaseRedact(t); } };' },
    { rel: 'daemon/src/fn/x.ts', src: 'up.redact = (t: string) => releaseRedact(t);' },
    { rel: 'daemon/src/fn/bind.ts', src: 'const d = { redact(t: string) { return t; } };' },
  ];
  assert.equal(violations(bad2).length, 5, violations(bad2).join('\n'));
  const good2 = [
    { rel: 'daemon/src/fn/bind.ts', src: 'const d = { db, redact(t: string) { return releaseRedact(t); }, subject };' },
    { rel: 'daemon/src/takeover/wire.ts', src: 'up.redact = (t: string) => releaseRedact(t);' },
    { rel: 'daemon/src/fn/y.ts', src: 'interface P { redact(text: string): { text: string } }\nconst r = deps.redact(x);\nif (a.redact === b) {}' },
  ];
  assert.deepEqual(violations(good2), []);
});

test('hub source: only core/src/redact.ts imports the vendored redactor; every redact: is redactToolOutput', () => {
  const files = hubSources();
  assert.ok(files.some((f) => f.rel === ENTRY), 'the entry point is scanned');
  assert.ok(files.length >= 6, `scanned ${files.length} hub source files`);
  assert.deepEqual(violations(files), []);
});
