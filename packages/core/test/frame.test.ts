// packages/core/test/frame.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { decodeFrame, decodeFrames, encodeFrame } from '../src/frame.ts';
import { encodeLine } from '../../../lab/lib/record.ts';
import { sample } from '../../../lab/test/helpers.ts';

test('valid line round-trips', () => {
  const line = encodeFrame({ a: 1, b: 'x' });
  assert.match(line, /^\{"a":1,"b":"x"\}\t[0-9a-f]{8}\n$/);
  assert.deepEqual(decodeFrame(line), { ok: true, value: { a: 1, b: 'x' } });
});

test('unicode, tabs and newlines inside values survive (JSON escapes them)', () => {
  const v = { s: 'héllo 🌍 \t tab \n nl "q"' };
  assert.deepEqual(decodeFrame(encodeFrame(v)), { ok: true, value: v });
});

test('truncated line is rejected', () => {
  const line = encodeFrame({ a: 1 });
  assert.deepEqual(decodeFrame(line.slice(0, 6)), { ok: false, reason: 'truncated' });
  assert.deepEqual(decodeFrame(line.slice(0, line.length - 4)), { ok: false, reason: 'bad-crc' });
});

test('bad CRC is rejected', () => {
  const line = encodeFrame({ a: 1 }).replace('{"a":1}', '{"a":2}');
  assert.deepEqual(decodeFrame(line), { ok: false, reason: 'bad-crc' });
});

test('valid CRC over non-object JSON is rejected', () => {
  const crc = (s: string) => (crc32(s) >>> 0).toString(16).padStart(8, '0');
  assert.deepEqual(decodeFrame(`[1]\t${crc('[1]')}`), { ok: false, reason: 'not-object' });
  assert.deepEqual(decodeFrame(`null\t${crc('null')}`), { ok: false, reason: 'not-object' });
  assert.deepEqual(decodeFrame(`{oops\t${crc('{oops')}`), { ok: false, reason: 'bad-json' });
});

test('empty line', () => {
  assert.deepEqual(decodeFrame(''), { ok: false, reason: 'empty' });
});

test('decodeFrames counts corrupt lines by reason and keeps the good ones', () => {
  const good1 = encodeFrame({ n: 1 });
  const good2 = encodeFrame({ n: 2 });
  const text = good1 + '{"n":3}\tdeadbeef\n' + '\n' + 'garbage\n' + good2;
  const r = decodeFrames<{ n: number }>(text);
  assert.deepEqual(r.values.map((v) => v.n), [1, 2]);
  assert.equal(r.corrupt, 2);
  assert.deepEqual(r.reasons, { 'bad-crc': 1, truncated: 1 });
});

test('encodeFrame matches the M0 lab encoder byte for byte', () => {
  assert.equal(encodeFrame(sample), encodeLine(sample));
});

test('encodeFrame rejects arrays and non-objects', () => {
  assert.throws(() => encodeFrame([1] as unknown as object), /plain object/);
  assert.throws(() => encodeFrame(null as unknown as object), /plain object/);
  assert.throws(() => encodeFrame('s' as unknown as object), /plain object/);
});

test('reads M0 lab hook logs unchanged (same wire format)', () => {
  const r = decodeFrame(encodeLine(sample));
  assert.equal(r.ok, true);
  assert.equal(r.ok && (r.value as typeof sample).event, sample.event);
});
