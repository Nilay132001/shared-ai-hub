import { test } from 'node:test';
import assert from 'node:assert/strict';
import { percentile, stats, summarize, transcriptLatency } from '../lib/analysis.ts';
import { rec } from './helpers.ts';

test('percentile and stats', () => {
  assert.equal(percentile([], 95), 0);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.deepEqual(stats([3, 1, 2]), { n: 3, p50: 2, p95: 3, p99: 3, max: 3 });
});

test('summarize groups by event', () => {
  const s = summarize([rec('PreToolUse', 1, 10, { tool: 'Bash' }), rec('PreToolUse', 2, 30, { tool: 'Edit', blocked: true }), rec('Stop', 3, 5)]);
  assert.equal(s.events.PreToolUse.count, 2);
  assert.deepEqual(s.events.PreToolUse.tools, ['Bash', 'Edit']);
  assert.equal(s.events.PreToolUse.p95, 30);
  assert.equal(s.blocked, 1);
});

test('transcriptLatency matches growth of the same transcript after each PostToolUse', () => {
  const growth = [{ path: '/other', t: 1100, size: 9 }, { path: '/t', t: 1250, size: 2 }];
  assert.deepEqual(transcriptLatency([rec('PostToolUse', 1000, 1)], growth), [250]);
});
