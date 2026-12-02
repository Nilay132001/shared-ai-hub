import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canary, materializeSecret, BUILTIN_CLASSES } from '../src/secrets.ts';
import { lineHash, lintText, parseAllowlist, parseDenylist, tokenHash } from '../src/lint.ts';
import { makeTempRoot, writeInside } from '../src/tree.ts';
import { lintTree } from '../src/lint.ts';

const rules = (text: string, deny?: string[]) =>
  lintText('t', text, deny ? { denylist: { v: 1, sha256: deny.map(tokenHash) } } : {}).map((f) => f.rule).sort();

test('clean fake text passes', () => {
  assert.deepEqual(rules('cd /Users/fake/dev/repo && echo hi; mail user-abc@example.invalid; https://api.fake-prod-0.example.invalid/x'), []);
  assert.deepEqual(rules('placeholder {{secret:github-like:1}} and {{canary:3}}'), []);
});

test('each rule fires, and findings never contain the matched value', () => {
  assert.deepEqual(rules(`token ${materializeSecret(BUILTIN_CLASSES['github-like'], 1, 1)}`), ['redactor']);
  assert.deepEqual(rules('/Users/someone/dev'), ['home-path']);
  assert.deepEqual(rules('a@corp-mail.com'), ['email']);
  assert.deepEqual(rules('see https://real-host.com/path'), ['host']);
  assert.deepEqual(rules(`x ${canary(4, 2)}`), ['canary-literal']);
  assert.deepEqual(rules('the acme-prod-db cluster', ['acme-prod-db']), ['denylist']);
  const f = lintText('file.json', 'line one\n/Users/someone/x');
  assert.deepEqual(f, [{ file: 'file.json', line: 2, rule: 'home-path' }]);
});

test('the email rule stays strict (example.invalid only); the allowlist covers only the exact pinned line and rule', () => {
  assert.deepEqual(rules('ops@db.invalid'), ['email'], 'no global widening: other reserved domains still need a pinned exception');
  const line = 'see https://real-host.com/path';
  const allowlist = parseAllowlist(JSON.stringify({ v: 1, entries: [{ file: 't', rule: 'host', lineSha256: lineHash(line), reason: 'reviewed fixture line' }] }));
  assert.deepEqual(lintText('t', line, { allowlist }), []);
  assert.deepEqual(lintText('t', line + ' ', { allowlist }).map((f) => f.rule), ['host'], 'an edited line is not covered');
  assert.deepEqual(lintText('other', line, { allowlist }).map((f) => f.rule), ['host'], 'another file is not covered');
  assert.throws(() => parseAllowlist('{"v":1,"entries":[{"file":"t","rule":"host","lineSha256":"x","reason":"long enough"}]}'));
  assert.throws(() => parseAllowlist(JSON.stringify({ v: 1, entries: [{ file: 't', rule: 'host', lineSha256: lineHash(line), reason: 'short' }] })));
});

test('denylist file format is strict; lintTree walks a tree with relative names', () => {
  assert.deepEqual(parseDenylist('{"v":1,"sha256":[]}'), { v: 1, sha256: [] });
  assert.throws(() => parseDenylist('{"v":1,"sha256":["NOTHEX"]}'));
  assert.throws(() => parseDenylist('{"v":2,"sha256":[]}'));
  const root = makeTempRoot('lint');
  writeInside(root, 'ok/a.txt', 'fine');
  writeInside(root, 'bad/b.txt', 'one\ntwo /Users/realname');
  assert.deepEqual(lintTree(root), [{ file: 'bad/b.txt', line: 2, rule: 'home-path' }]);
  assert.deepEqual(lintTree(root, { skip: (r) => r.startsWith('bad') }), []);
});
