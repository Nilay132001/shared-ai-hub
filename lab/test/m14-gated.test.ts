import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PROBES, runGated } from '../m14/gated.ts';

test('14.3/14.4/14.6 are gated: runGated always returns gated/not-run, and the module cannot launch anything', () => {
  for (const s of ['14.3', '14.4', '14.6'] as const) {
    const r = runGated(s);
    assert.deepEqual([r.status, r.verdict], ['gated', 'not-run']);
    assert.ok(r.probes > 0);
  }
  const src = readFileSync(new URL('../m14/gated.ts', import.meta.url), 'utf8');
  for (const bad of ['child_process', 'run-lab', 'lib/launch', 'process.env', 'spawn(', 'exec(']) assert.ok(!src.includes(bad), bad);
  assert.equal(new Set(PROBES.map((p) => p.id)).size, PROBES.length);
});
