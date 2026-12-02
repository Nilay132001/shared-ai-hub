import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALPHABETS, createPrng } from '../src/prng.ts';

test('golden: seed 1 gives the committed first four u32 values (algorithm is frozen by this test)', () => {
  const p = createPrng(1);
  assert.deepEqual([p.u32(), p.u32(), p.u32(), p.u32()], [4148684523, 4055680838, 3224489912, 3690843842]);
});

test('same seed → same stream; different seeds differ; negative and large safe seeds work', () => {
  const draw = (s: number) => { const p = createPrng(s); return Array.from({ length: 8 }, () => p.u32()); };
  assert.deepEqual(draw(42), draw(42));
  assert.notDeepEqual(draw(42), draw(43));
  assert.notDeepEqual(draw(-1), draw(1));
  assert.notDeepEqual(draw(2 ** 40), draw(0));
  assert.throws(() => createPrng(1.5));
  assert.throws(() => createPrng(Number.MAX_SAFE_INTEGER + 2));
});

test('fork(label) is reproducible, independent of the parent stream, and label-specific', () => {
  const a = createPrng(9);
  const b = createPrng(9);
  b.u32(); b.u32();
  assert.equal(a.fork('x').u32(), b.fork('x').u32(), 'parent draws do not shift a fork');
  assert.notEqual(createPrng(9).fork('x').u32(), createPrng(9).fork('y').u32());
});

test('int / pick / chars / hex / uuid stay in range and in shape', () => {
  const p = createPrng(5);
  for (let i = 0; i < 2000; i++) {
    const n = p.int(-3, 3);
    assert.ok(n >= -3 && n <= 3 && Number.isInteger(n));
  }
  assert.throws(() => p.int(3, 2));
  assert.throws(() => p.pick([]));
  assert.match(p.chars(ALPHABETS.base62, 50), /^[0-9A-Za-z]{50}$/);
  assert.match(p.hex(12), /^[0-9a-f]{12}$/);
  for (let i = 0; i < 100; i++) assert.match(p.uuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const big = p.int(0, 2 ** 40);
  assert.ok(Number.isSafeInteger(big) && big >= 0 && big <= 2 ** 40);
});
