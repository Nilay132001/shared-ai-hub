// packages/core/test/security/structure.test.ts — structural rules for the M5 security modules: production code never
// imports the test-only fixture library; the gate and release functions are never wired to an MCP surface; no module in
// security/ writes the spool; no Math.random; no output string says "protected".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url));
function sources(dir: string): { rel: string; src: string }[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === 'vendor-companion' || n === 'node_modules' ? [] : sources(p);
    return n.endsWith('.ts') ? [{ rel: p.slice(PACKAGES.length), src: readFileSync(p, 'utf8') }] : [];
  });
}
const prod = ['core', 'daemon', 'cli', 'mcp'].flatMap((pkg) => sources(join(PACKAGES, pkg, 'src')));
const security = prod.filter((f) => f.rel.includes('/security/') || f.rel.endsWith('security-cli.ts') || f.rel.endsWith('security-deps.ts'));

test('M5 security modules exist and are scanned', () => {
  assert.ok(security.length >= 12, security.map((f) => f.rel).join(','));
});

test('production code never imports the test-only fixture library', () => {
  assert.deepEqual(prod.filter((f) => /from ['"][^'"]*fixtures\/src\//.test(f.src)).map((f) => f.rel), []);
});

test('history_*, release_*, policy compile and the approvals helper are never MCP tools or socket methods (round-1 Minor 6)', () => {
  const served = prod.filter((f) => f.rel.startsWith('mcp/') || f.rel.startsWith('daemon/'));
  assert.deepEqual(served.filter((f) => /historyEnable|historyDisable|grantRelease|revokeRelease|history_enable|release_grant|aihub-approvals|security-cli|policy_compile/.test(f.src))
    .map((f) => f.rel), []);
});

test('review R-C1: no production TypeScript writes the trusted store or runs checkout code privileged', () => {
  assert.deepEqual(prod.filter((f) => /\b(?:writeTrusted|appendTrusted|retireTrusted|rootHelperMain)\b/.test(f.src)).map((f) => f.rel), [],
    'the only writer is the installed Swift helper');
  assert.deepEqual(prod.filter((f) => /trustedUid\s*:/.test(f.src) && !f.rel.endsWith('security/approvals.ts')).map((f) => f.rel), []);
  const sudoCalls = prod.filter((f) => /\/usr\/bin\/sudo/.test(f.src));
  assert.deepEqual(sudoCalls.map((f) => f.rel), ['cli/src/security-deps.ts']);
  const deps = sudoCalls[0].src;
  assert.match(deps, /'\/usr\/bin\/sudo', \['-k', '--', h\.value/, 'sudo -k runs only the trusted helper path');
  assert.match(deps, /helperTrusted\(APPROVALS_HELPER, 0\)/);
  assert.doesNotMatch(deps, /process\.execPath, [A-Z_]*HELPER|root-helper\.ts/, 'never node, never a checkout file');
});

test('security modules do not write the spool and do not use Math.random', () => {
  for (const f of security) {
    assert.doesNotMatch(f.src, /events\.ndjson|spool\//, f.rel);
    assert.doesNotMatch(f.src, /Math\.random/, f.rel);
  }
});

test('no security output string claims protection', () => {
  for (const f of security) {
    const strings = [...f.src.matchAll(/(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1/g)].map((m) => m[2]);
    assert.deepEqual(strings.filter((s) => /\bprotected\b/i.test(s) && !/git-push-protected|protectedBranches/.test(s)), [], f.rel);
  }
});

test('review R3-I2: approval tokens are minted only from the process context or a verifier-minted attestation', () => {
  const offenders = (re: RegExp, allow: string[]) => prod.filter((f) => re.test(f.src) && !allow.some((a) => f.rel.endsWith(a))).map((f) => f.rel);
  assert.deepEqual(offenders(/requireHumanApprovalForTest/, ['security/approval.ts']), [], 'the injected-context form is test-only');
  assert.deepEqual(offenders(/\bmintAppAttestation\b/, ['security/app-attestation.ts']), [], 'only M10\'s verifier may mint (none in M5)');
  assert.deepEqual(offenders(/\bappAttested\b/, []), [], 'no caller-supplied boolean');
  for (const f of prod.filter((x) => /\bapprove\(/.test(x.src) && x.rel.includes('security'))) {
    const calls = [...f.src.matchAll(/\bapprove\('([^']+)'\)/g)].map((m) => m[1]);
    for (const a of calls) assert.match(f.src, new RegExp(`consumeHumanApproval\\([^,]+, '${a}'\\)`), `${f.rel}: '${a}' is consumed`);
  }
  const cli = prod.find((f) => f.rel.endsWith('cli/src/security-cli.ts'))!;
  assert.match(cli.src, /approve\('weaken policy'\)[\s\S]*consumeHumanApproval\([^,]+, 'weaken policy'\)/, 'round-3 Minor: compile weakening consumes the token');
});
