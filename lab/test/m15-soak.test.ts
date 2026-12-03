// M15 soak harness, short run (< 1 minute): replayed synthetic events, file changes and daemon kills; no models.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fullSoakAccepts, killSignal, prng, runSoak, SEVEN_DAYS_MS } from '../m15/soak.ts';

test('soak (short run): events survive 3 daemon kills and a torn line; DB integrity ok; RSS sampled', async () => {
  const v = await runSoak({ durationMs: 12_000, seed: 7, eventsPerSec: 150, killEveryMs: 3_500, changeEveryMs: 100, sampleEveryMs: 500 });
  assert.deepEqual(v.reasons, []);
  assert.equal(v.lostEvents, 0);
  assert.equal(v.unexpectedExits, 0);
  assert.ok(v.rssGrowthPct !== null, 'at least one lifetime long enough to measure RSS growth');
  assert.equal(v.integrityErrors, 0);
  assert.ok(v.kills >= 3 && v.restarts === v.kills, `kills ${v.kills} restarts ${v.restarts}`);
  assert.ok(v.events > 1000, `events ${v.events}`);
  assert.equal(v.tornLines, 1);
  assert.ok(v.quarantined >= 1, 'the torn line was quarantined, not lost');
  assert.ok(v.rssKb.length >= 10 && v.fileChanges > 50);
  assert.equal(fullSoakAccepts(v, 12_000), false, 'a short run never counts as the 7-day acceptance');
});

test('soak helpers: deterministic PRNG; 3 of 4 kills are SIGKILL', () => {
  const a = prng(1), b = prng(1);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  assert.deepEqual([0, 1, 2, 3].map(killSignal), ['SIGKILL', 'SIGKILL', 'SIGKILL', 'SIGTERM']);
  assert.equal(fullSoakAccepts({ pass: true, events: 1, lostEvents: 0, integrityErrors: 0, kills: 0, restarts: 0, tornLines: 0, quarantined: 0, rssKb: [], rssGrowthPct: 5, fileChanges: 0, reasons: [] }, SEVEN_DAYS_MS), true);
});
