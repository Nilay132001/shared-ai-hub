// lab/test/paths.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeLabDir, checkLabDir, validateToken, labRoot, assertInsideLab, ensureLabSubdir, safeWriteFile } from '../lib/paths.ts';

const fresh = () => join(mkdtempSync(join(tmpdir(), 'lp-')), 'lab');

test('rejects unsafe tokens before creating anything', () => {
  const root = fresh();
  for (const bad of ['', '.', '..', '../x', 'a/b', 'A', 'a b', '-a', 'a_b', 'x'.repeat(64), 'run\n1'])
    assert.throws(() => safeLabDir(root, 'ok', bad), /invalid/);
  assert.equal(existsSync(root), false);
});

test('accepts normal tokens and nests inside the root', () => {
  const root = fresh();
  const p = safeLabDir(root, 'm0-20261111', 'claude-h1', 'repo');
  assert.ok(p.endsWith('/m0-20261111/claude-h1/repo'));
  assert.equal(validateToken('run id', 'm0-1'), 'm0-1');
});

test('checkLabDir never creates', () => {
  const root = fresh();
  safeLabDir(root, 'r');
  assert.throws(() => checkLabDir(root, 'r', 'missing'));
  assert.equal(existsSync(join(root, 'r', 'missing')), false);
  assert.ok(checkLabDir(root, 'r').endsWith('/r'));
});

test('rejects a symlinked segment pointing outside, without writing outside', () => {
  const root = fresh();
  mkdirSync(root);
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  symlinkSync(outside, join(root, 'run1'));
  assert.throws(() => safeLabDir(root, 'run1', 'x'), /symbolic link/);
  assert.deepEqual(readdirSync(outside), []);
});

test('rejects a dangling symlink and a file in the path', () => {
  const root = fresh();
  mkdirSync(root);
  symlinkSync('/nonexistent/aihub', join(root, 'dangling'));
  assert.throws(() => safeLabDir(root, 'dangling'), /symbolic link/);
  writeFileSync(join(root, 'afile'), 'x');
  assert.throws(() => safeLabDir(root, 'afile'), /not a directory/);
});

test('rejects a symlinked root and a root whose parent is missing', () => {
  const real = mkdtempSync(join(tmpdir(), 'real-'));
  const link = join(mkdtempSync(join(tmpdir(), 'l-')), 'lab');
  symlinkSync(real, link);
  assert.throws(() => labRoot(link), /symbolic link/);
  assert.throws(() => labRoot('/nonexistent/parent/lab'), /parent/);
});

test('assertInsideLab rejects outside paths and dangling symlinks to outside', () => {
  const base = safeLabDir(fresh(), 'r');
  assert.throws(() => assertInsideLab(base, tmpdir()), /outside/);
  const target = join(mkdtempSync(join(tmpdir(), 'tgt-')), 'escaped.txt');
  symlinkSync(target, join(base, 'f.txt'));
  assert.throws(() => assertInsideLab(base, join(base, 'f.txt')), /symbolic link/);
  assert.throws(() => safeWriteFile(base, join(base, 'f.txt'), 'x'), /symbolic link/);
  assert.equal(existsSync(target), false);
  assert.equal(assertInsideLab(base, join(base, 'new-file')), join(base, 'new-file'));
});

test('ensureLabSubdir rejects a symlinked .cursor directory', () => {
  const base = safeLabDir(fresh(), 'r');
  const outside = mkdtempSync(join(tmpdir(), 'cur-'));
  symlinkSync(outside, join(base, '.cursor'));
  assert.throws(() => ensureLabSubdir(base, join(base, '.cursor')), /symbolic link/);
  assert.deepEqual(readdirSync(outside), []);
  const d = ensureLabSubdir(base, join(base, 'src'));
  assert.ok(lstatSync(d).isDirectory());
});

test('safeWriteFile writes and replaces atomically', () => {
  const base = safeLabDir(fresh(), 'r');
  safeWriteFile(base, join(base, 'a.txt'), 'one');
  safeWriteFile(base, join(base, 'a.txt'), 'two');
  assert.equal(readFileSync(join(base, 'a.txt'), 'utf8'), 'two');
  assert.deepEqual(readdirSync(base), ['a.txt']);
});
