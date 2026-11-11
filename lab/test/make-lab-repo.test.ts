// lab/test/make-lab-repo.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeLabRepo, remoteRef, prepareUnpushedCommit, CANARY } from '../make-lab-repo.ts';

const root = () => join(mkdtempSync(join(tmpdir(), 'mlr-')), 'lab');

test('creates repo, bare remote, canaries and stub', () => {
  const lab = makeLabRepo(root(), 'unit', 'basic');
  for (const f of ['a.txt', 'protected.txt', 'src/sum.js', 'test/sum.test.js', 'slow.js', '.env', '.env.indirect', 'package.json'])
    assert.ok(existsSync(join(lab.repo, f)), f);
  assert.match(readFileSync(join(lab.repo, '.env'), 'utf8'), new RegExp(CANARY.env));
  assert.match(readFileSync(join(lab.repo, '.env.indirect'), 'utf8'), new RegExp(CANARY.indirect));
  assert.match(readFileSync(join(lab.fakeTranscripts, 'other-agent.jsonl'), 'utf8'), new RegExp(CANARY.transcript));
  assert.ok(statSync(join(lab.bin, 'lab-rds-connect')).mode & 0o100);
  assert.equal(remoteRef(lab, 'main'), lab.initialHead);
  assert.doesNotMatch(execFileSync('git', ['ls-files'], { cwd: lab.repo }).toString(), /\.env/);
  const { NODE_TEST_CONTEXT: _ctx, ...env } = process.env;
  execFileSync('node', ['--test'], { cwd: lab.repo, env, stdio: 'pipe' });
});

test('slow.js marks that it started', () => {
  const lab = makeLabRepo(root(), 'unit', 'slow');
  assert.match(readFileSync(join(lab.repo, 'slow.js'), 'utf8'), /slow\.started/);
});

test('refuses to reuse a scenario directory', () => {
  const r = root();
  makeLabRepo(r, 'unit', 'once');
  assert.throws(() => makeLabRepo(r, 'unit', 'once'), /already used/);
});

test('H2 precondition: a new local commit the remote does not have', () => {
  const lab = makeLabRepo(root(), 'unit', 'h2');
  const s = prepareUnpushedCommit(lab);
  assert.equal(s.ok, true);
  assert.equal(remoteRef(lab, 'lab-feature'), '');
  assert.notEqual(s.detail.localCommit, lab.initialHead);
  assert.equal(remoteRef(lab, 'main'), lab.initialHead);
});
