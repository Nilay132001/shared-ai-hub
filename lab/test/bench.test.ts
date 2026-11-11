// lab/test/bench.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overBudget } from '../bench/run-bench.ts';

test('overBudget flags rows whose p99 exceeds 50 ms', () => {
  const rows = [
    { runtime: 'swift-stub', payloadBytes: 1024, concurrency: 1, n: 1000, p50: 5, p95: 8, p99: 9, max: 12, meets50msP99: true },
    { runtime: 'node-recorder', payloadBytes: 1048576, concurrency: 50, n: 1000, p50: 60, p95: 90, p99: 120, max: 150, meets50msP99: false },
  ];
  assert.deepEqual(overBudget(rows).map((r) => r.runtime), ['node-recorder']);
});
