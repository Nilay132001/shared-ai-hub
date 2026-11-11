// lab/test/prepare-codex-home.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareCodexHome, verifyCodexHome } from '../prepare-codex-home.ts';
import { codexHooksJson } from '../configs.ts';

const fresh = () => join(mkdtempSync(join(tmpdir(), 'pch-')), 'lab');
const REC = '/hub/lab/hook-recorder.ts';

test('creates <root>/codex-home/home and an empty workspace; hooks.json is the stable content with its sha256', () => {
  const root = fresh();
  const r = prepareCodexHome(root, REC);
  assert.ok(r.home.endsWith('/lab/codex-home/home'));
  assert.ok(r.workspace.endsWith('/lab/codex-home/workspace'));
  assert.deepEqual(readdirSync(r.workspace), []);
  assert.deepEqual(readdirSync(r.home), ['hooks.json']);
  const text = readFileSync(r.hooksFile, 'utf8');
  assert.equal(text, codexHooksJson(REC));
  assert.equal(r.sha256, createHash('sha256').update(text).digest('hex'));
  assert.equal(r.status, 'written');
});

test('idempotent: identical hooks.json is left untouched; a different one is refused unless --rewrite', () => {
  const root = fresh();
  const first = prepareCodexHome(root, REC);
  const mtime = statSync(first.hooksFile).mtimeMs;
  const again = prepareCodexHome(root, REC);
  assert.equal(again.status, 'unchanged');
  assert.equal(again.sha256, first.sha256);
  assert.equal(statSync(first.hooksFile).mtimeMs, mtime);
  writeFileSync(first.hooksFile, '{"hooks":{}}\n');
  assert.throws(() => prepareCodexHome(root, REC), /--rewrite.*re-review trust/);
  assert.equal(readFileSync(first.hooksFile, 'utf8'), '{"hooks":{}}\n');
  assert.equal(prepareCodexHome(root, REC, true).status, 'rewritten');
  assert.equal(readFileSync(first.hooksFile, 'utf8'), codexHooksJson(REC));
});

test('refuses a symlinked hooks.json and never writes through it', () => {
  const root = fresh();
  const r = prepareCodexHome(root, REC);
  const outside = join(mkdtempSync(join(tmpdir(), 'outside-')), 'x.json');
  writeFileSync(outside, 'outside\n');
  rmSync(r.hooksFile); // replace hooks.json with a symlink to a file outside the lab
  symlinkSync(outside, r.hooksFile);
  assert.throws(() => prepareCodexHome(root, REC, true), /not a regular file/);
  assert.equal(readFileSync(outside, 'utf8'), 'outside\n');
  assert.throws(() => verifyCodexHome(root, REC), /prepare-codex-home and the \/hooks review first/);
});

test('verifyCodexHome: missing home or changed hooks.json stops the run; never creates anything', () => {
  const root = fresh();
  assert.throws(() => verifyCodexHome(root, REC), /prepare-codex-home and the \/hooks review first/);
  assert.equal(existsSync(root), false);
  const r = prepareCodexHome(root, REC);
  assert.equal(verifyCodexHome(root, REC), r.home);
  assert.throws(() => verifyCodexHome(root, '/other/hook-recorder.ts'), /missing or changed/);
  writeFileSync(r.hooksFile, `${readFileSync(r.hooksFile, 'utf8')} `);
  assert.throws(() => verifyCodexHome(root, REC), /missing or changed/);
});
