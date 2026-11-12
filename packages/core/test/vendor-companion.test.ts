// packages/core/test/vendor-companion.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../src/vendor-companion/', import.meta.url));
const rows = [...readFileSync(join(root, 'NOTICE.md'), 'utf8').matchAll(/^\| ((?:src|test)\/\S+) \| ([0-9a-f]{64}) \|$/gm)]
  .map((m) => [m[1], m[2]] as const);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [relative(root, p)];
  });
}

test('every vendored file is listed in NOTICE.md with a matching sha256 (no local edits)', () => {
  assert.ok(rows.length > 0, 'NOTICE.md lists files');
  for (const [file, sum] of rows) {
    assert.equal(createHash('sha256').update(readFileSync(join(root, file))).digest('hex'), sum, file);
  }
});

test('no unlisted files in the vendored tree', () => {
  const listed = new Set(rows.map(([f]) => f));
  const actual = [...walk(join(root, 'src')), ...walk(join(root, 'test'))];
  assert.deepEqual(actual.filter((f) => !listed.has(f)), []);
});
