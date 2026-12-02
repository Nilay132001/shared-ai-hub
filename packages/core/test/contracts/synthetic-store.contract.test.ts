import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSyntheticMarker, parseSyntheticMarker, SYNTHETIC_MARKER_CONTRACT, SYNTHETIC_MARKER_FILE } from '../../src/contracts/synthetic-store.ts';

test('synthetic-store marker contract v1', () => {
  assert.deepEqual(SYNTHETIC_MARKER_CONTRACT, { name: 'synthetic-store-marker', version: 1 });
  assert.equal(SYNTHETIC_MARKER_FILE, 'AIHUB_SYNTHETIC_STORE');
  const text = formatSyntheticMarker({ generator: 'gen', seed: -3 });
  assert.equal(text, '{"v":1,"generator":"gen","seed":-3}\n');
  assert.deepEqual(parseSyntheticMarker(text), { v: 1, generator: 'gen', seed: -3 });
  assert.equal(parseSyntheticMarker('{"seed":1,"v":1,"generator":"g"}')?.generator, 'g', 'key order does not matter');
  assert.equal(parseSyntheticMarker('{"v":"1","generator":"g","seed":1}'), null);
  assert.throws(() => formatSyntheticMarker({ generator: 'x'.repeat(200), seed: 1 }));
});
