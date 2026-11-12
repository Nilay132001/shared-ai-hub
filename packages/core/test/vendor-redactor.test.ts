import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Runs Companion's redactor tests (renamed so check.sh does not auto-discover them), leaving out only the one test that
// asserts wiring in jail/main.ts, which is not vendored here.
const file = fileURLToPath(new URL('../src/vendor-companion/test/jail/redactor.companion-test.ts', import.meta.url));
const skipTitle = "the jail's injection point is the redactor, and every jail context uses it";
const pattern = '^' + skipTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';

function run(extra: string[]) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // a nested `node --test` otherwise skips
  const r = spawnSync(process.execPath, ['--test', ...extra, '--test-reporter=tap', file], { env, encoding: 'utf8' });
  const n = (k: string) => Number(new RegExp(`^# ${k} (\\d+)$`, 'm').exec(r.stdout)?.[1] ?? NaN);
  const failed = [...r.stdout.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  return { r, out: `${r.stdout}\n${r.stderr}`, tests: n('tests'), pass: n('pass'), fail: n('fail'), failed };
}

test('vendored redactor tests all pass with the jail/main.ts wiring test skipped', () => {
  const s = run([`--test-skip-pattern=${pattern}`]);
  assert.equal(s.r.status, 0, s.out);
  assert.equal(s.fail, 0, s.out);
  assert.ok(s.tests > 1, s.out);
  assert.equal(s.pass, s.tests, s.out);
});

test('exactly one test is skipped, and it is the jail/main.ts wiring test (the only failure unskipped)', () => {
  const s = run([`--test-skip-pattern=${pattern}`]);
  const all = run([]);
  assert.equal(all.tests, s.tests + 1, 'the skip pattern removes exactly one test');
  assert.deepEqual(all.failed, [skipTitle], all.out);
  assert.equal(all.pass, s.pass, 'every other test passes either way');
});
