// packages/core/test/vectors.test.ts — the committed TS/Swift vectors equal freshly generated ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VECTOR_DIR, buildVectors, render } from '../../../scripts/gen-vectors.ts';
import { worktreeId, worktreeIdOfCanonical, worktreeRoot } from '../src/ids.ts';
import { hookShapeOf } from '../src/shape.ts';

test('committed testdata/vectors match a fresh generation byte for byte (run: node scripts/gen-vectors.ts --write)', () => {
  const fresh = buildVectors();
  assert.deepEqual(readdirSync(VECTOR_DIR).filter((f) => f.endsWith('.json')).sort(), Object.keys(fresh).sort());
  for (const [name, v] of Object.entries(fresh)) assert.equal(readFileSync(join(VECTOR_DIR, name), 'utf8'), render(v), name);
});

test('generation is deterministic', () => {
  assert.equal(JSON.stringify(buildVectors()), JSON.stringify(buildVectors()));
});

test('realpath of a temp symlink and of a case variant give the canonical path the vectors hash', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'aihub-vec-'));
  mkdirSync(join(d, 'Repo', '.git'), { recursive: true });
  mkdirSync(join(d, 'Repo', 'src'));
  symlinkSync(join(d, 'Repo'), join(d, 'link'));
  const canonical = worktreeRoot(join(d, 'Repo', 'src'));
  assert.ok(canonical !== null && canonical.startsWith('/private/'), `realpath resolves /var → /private/var: ${canonical}`);
  assert.equal(worktreeRoot(join(d, 'link', 'src')), canonical);
  assert.equal(worktreeId(join(d, 'link')), worktreeIdOfCanonical(canonical));
  if (readdirSync(d).includes('repo') || !existsCaseVariant(d)) { t.diagnostic('case-sensitive filesystem: case variant not checked'); return; }
  assert.equal(worktreeRoot(join(d, 'repo', 'src')), canonical);
});

function existsCaseVariant(d: string): boolean {
  try { readdirSync(join(d, 'REPO')); return true; } catch { return false; }
}

test('spool shape keeps no data-derived key (security review C1): every CANARY key in the payload vectors is hidden', () => {
  const vectors = buildVectors()['shape.json'] as Array<{ payload: unknown; shape: string[] }>;
  assert.ok(vectors.length >= 6);
  for (const v of vectors) {
    assert.ok(!v.shape.join(' ').includes('CANARY'), v.shape.join(' '));
    assert.ok(!v.shape.some((s) => s.startsWith('tool_response.') || s.startsWith('tool_output.') || s.startsWith('toolResponse.')));
  }
  assert.deepEqual(hookShapeOf({ tool_input: { command: 'x', secret_col: 1 }, tool_response: { a: 1 } }),
    ['tool_input.<key>:number', 'tool_input.command:string', 'tool_response:object'], 'hidden keys sort first');
});

test('worktreeRoot: no .git anywhere above → null; missing path → null', () => {
  const d = mkdtempSync(join(tmpdir(), 'aihub-vec-none-'));
  mkdirSync(join(d, 'a'));
  // tmpdir() is under /private/var/folders, which has no .git above it on a normal Mac.
  assert.equal(worktreeRoot(join(d, 'a')), null);
  assert.equal(worktreeRoot(join(d, 'missing')), null);
});
