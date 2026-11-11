import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeLine, decodeLine, readLog } from '../lib/record.ts';
import { sample } from './helpers.ts';

test('round trip keeps every field', () => assert.deepEqual(decodeLine(encodeLine(sample)), sample));

test('truncated line is rejected', () => {
  const line = encodeLine(sample);
  assert.equal(decodeLine(line.slice(0, line.length - 12)), null);
});

test('tampered json is rejected', () => {
  assert.equal(decodeLine(encodeLine(sample).replace('"Bash"', '"Bosh"')), null);
});

test('unicode survives', () => {
  const r = { ...sample, status: 'é✓ 日本' };
  assert.deepEqual(decodeLine(encodeLine(r)), r);
});

test('readLog counts corrupt lines and keeps good ones', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'rec-')), 'log');
  writeFileSync(p, encodeLine(sample) + '{"partial":\n' + encodeLine({ ...sample, pid: 43 }));
  const { records, corrupt } = readLog(p);
  assert.equal(records.length, 2);
  assert.equal(corrupt, 1);
});

test('readLog on a missing file returns empty', () => {
  assert.deepEqual(readLog('/nonexistent/aihub/log'), { records: [], corrupt: 0 });
});
