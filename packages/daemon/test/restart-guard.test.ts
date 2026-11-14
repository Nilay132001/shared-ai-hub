import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { guardStart, markCleanStop, readRestartState } from '../src/restart-guard.ts';
import { tempHome } from './helpers.ts';

const policy = { limit: 3, windowMs: 1000, longLimit: 1000, longWindowMs: 1000 };
const file = () => join(tempHome(), 'restarts.json');

test('clean stops never count; unclean attempts inside the window trip the guard at the limit', () => {
  const f = file();
  for (let i = 0; i < 10; i++) {
    assert.equal(guardStart(f, 100 + i, 1000 + i, policy).allowed, true);
    markCleanStop(f, 1000 + i);
  }
  assert.deepEqual([1, 2, 3].map((i) => guardStart(f, 200 + i, 2000 + i, policy).allowed), [true, true, true]);   // 3 crashes
  const d = guardStart(f, 300, 3000, policy);
  assert.deepEqual(d, { allowed: false, uncleanInWindow: 3, uncleanInLongWindow: 3, newlyTripped: true });
  assert.equal(readRestartState(f).tripped?.unclean, 3);
});

test('a tripped guard stays tripped (no new trip, no new attempt) until reset, even after the window', () => {
  const f = file();
  for (let i = 0; i < 3; i++) guardStart(f, i, i + 1, policy);
  assert.equal(guardStart(f, 10, 99, policy).allowed, false);
  const later = guardStart(f, 10_000, 100, policy);
  assert.deepEqual(later, { allowed: false, uncleanInWindow: 0, uncleanInLongWindow: 0, newlyTripped: false });
  const before = readFileSync(f, 'utf8');
  guardStart(f, 10_001, 101, policy);
  assert.equal(readFileSync(f, 'utf8'), before, 'refusals while tripped write nothing');
  assert.equal(guardStart(f, 10_002, 102, policy, true).allowed, true, 'reset clears the history');
  assert.equal(readRestartState(f).tripped, null);
});

test('unclean attempts older than the window do not count', () => {
  const f = file();
  guardStart(f, 0, 1, policy);
  guardStart(f, 1, 2, policy);
  guardStart(f, 2, 3, policy);
  assert.equal(guardStart(f, 5000, 4, policy).allowed, true);
});

test('a corrupt state file is treated as empty (it must not block the daemon forever)', () => {
  const f = file();
  writeFileSync(f, '{not json');
  assert.equal(guardStart(f, 1, 1, policy).allowed, true);
  assert.equal(readRestartState(f).attempts.length, 1);
});

test('markCleanStop marks only the latest attempt of that pid and never throws', () => {
  const f = file();
  guardStart(f, 1, 7, policy);
  guardStart(f, 2, 7, policy);
  markCleanStop(f, 7);
  assert.deepEqual(readRestartState(f).attempts.map((a) => a.clean), [false, true]);
  assert.doesNotThrow(() => markCleanStop(join(tempHome(), 'missing-dir', 'x.json'), 1));
});

test('slow crash loops are bounded too: unclean exits spaced beyond the short window trip the long horizon', () => {
  const f = file();
  const slow = { limit: 5, windowMs: 1000, longLimit: 4, longWindowMs: 100_000 };
  const allowed = [0, 1, 2, 3].map((i) => guardStart(f, i * 3000, 10 + i, slow).allowed);   // one crash every 3 s, short window 1 s
  assert.deepEqual(allowed, [true, true, true, true]);
  const d = guardStart(f, 12_000, 99, slow);
  assert.deepEqual(d, { allowed: false, uncleanInWindow: 0, uncleanInLongWindow: 4, newlyTripped: true });
});

test('the attempts list stays bounded (clean restarts cannot grow the file without limit)', () => {
  const f = file();
  for (let i = 0; i < 500; i++) { guardStart(f, i, 10_000 + i); markCleanStop(f, 10_000 + i); }
  assert.ok(readRestartState(f).attempts.length <= 201);
});

test('installCrashHandler: an uncaught exception or rejection writes ONE stderr line (no stack trace) and exits 1', () => {
  const mod = fileURLToPath(new URL('../src/restart-guard.ts', import.meta.url));
  for (const body of ["setTimeout(() => { throw new Error('boom\\nsecond line'); }, 0);", "Promise.reject(new Error('nope'));"]) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { installCrashHandler } from ${JSON.stringify(mod)}; installCrashHandler(); ${body}`], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    const lines = r.stderr.trim().split('\n');
    assert.equal(lines.length, 1, r.stderr);
    assert.match(lines[0], /^aihubd: crashed \((uncaught exception|unhandled rejection)\): (boom|nope)$/);
  }
});
