// packages/core/test/security/redact-release.test.ts — Task 5.3: redactForRelease (tokens, keys, hostnames, connection
// strings, home paths, emails). Secrets are materialised at run time (fixtures-lib §2); near-misses keep false positives
// measured; known misses are listed as expected-miss, never hidden (redaction is best effort, REDACTION_NOTICE).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REDACTION_NOTICE, redactForRelease } from '../../src/redact.ts';
import { BUILTIN_CLASSES, canary, materializeSecret } from '../../../fixtures/src/secrets.ts';
import { ALPHABETS, createPrng } from '../../../fixtures/src/prng.ts';

const SEED = 5301;
const ctx = { homeDir: '/Users/fake', extraHosts: ['corp-db.example.invalid'] };
const j = (...p: string[]) => p.join('');

test('each class is redacted and counted', () => {
  const gh = materializeSecret(BUILTIN_CLASSES['github-like'], SEED, 1);
  const aws = materializeSecret(BUILTIN_CLASSES['aws-key-id-like'], SEED, 2);
  const pg = materializeSecret(BUILTIN_CLASSES['pg-url'], SEED, 3);
  const cases: Array<[string, string, string]> = [
    [`token ${gh} end`, 'token', gh],
    [`key ${aws} end`, 'key', aws],
    [`DATABASE_URL=${pg}`, 'connection-string', pg],
    [j('url mysql', '://fake-prod-0.cluster-x.us-east-1.rds.', 'amazonaws.com:3306/app'), 'connection-string', 'fake-prod-0'],
    [j('host fake-prod-0.cluster-x.us-east-1.rds.', 'amazonaws.com up'), 'hostname', 'fake-prod-0'],
    ['svc api.payments.svc.cluster.local:8080', 'hostname', 'api.payments'],
    ['peer 10.20.30.40 replied', 'hostname', '10.20.30.40'],
    ['db corp-db.example.invalid and replica.corp-db.example.invalid', 'hostname', 'corp-db'],
    ['mail user-1a2b3c@example.invalid now', 'email', 'user-1a2b3c'],
    ['open /Users/fake/dev/lab-repo/src/a.ts', 'home-path', '/Users/fake/'],
    ['other /Users/someone-else/notes.txt', 'home-path', 'someone-else'],
  ];
  for (const [input, cls, secretPart] of cases) {
    const r = redactForRelease(input, ctx);
    assert.ok((r.classes[cls as keyof typeof r.classes] ?? 0) >= 1, `${cls}: ${r.text} ${JSON.stringify(r.classes)}`);
    assert.ok(!r.text.includes(secretPart), `${cls}: ${r.text}`);
    assert.ok(r.count >= 1);
  }
  assert.equal(redactForRelease('open /Users/fake/dev/x', ctx).text, 'open ~/dev/x');
  assert.match(REDACTION_NOTICE, /does not guarantee/);
});

test('near-misses are left alone (false positives measured)', () => {
  const keep = [
    'see https://github.com/example/repo and docs.example.invalid',
    'version 1.2.3 and commit 3f2a9c1d',
    'loopback 127.0.0.1:5432 is local',
    'the path /tmp/build/output.log',
    'maxTokens: 4096',
    'postgres is the database we use',
    '/Users/Shared/cache',
  ];
  for (const s of keep) assert.equal(redactForRelease(s, ctx).text, s, s);
});

test('idempotent: redacting twice changes nothing and counts nothing new', () => {
  const p = createPrng(SEED);
  for (let i = 0; i < 50; i++) {
    const s = [`id ${materializeSecret(BUILTIN_CLASSES['github-like'], SEED, i)}`, materializeSecret(BUILTIN_CLASSES['pg-url'], SEED, i),
      `user-${p.hex(6)}@example.invalid`, `/Users/fake/dev/r${i}`, `10.0.${i}.9`].join(' | ');
    const once = redactForRelease(s, ctx);
    const twice = redactForRelease(once.text, ctx);
    assert.equal(twice.text, once.text);
    assert.equal(twice.count, 0, twice.text);
  }
});

test('a canary is not a secret: redaction does not hide it (taint and policy must)', () => {
  const c = canary(SEED, 7);
  assert.ok(redactForRelease(`plain ${c}`, ctx).text.includes(c));
});

test('review Minor 1: GitLab/Hugging Face tokens, percent-encoded URLs, zero-width splits, other homes, IPv6, LAN hosts', () => {
  const p = createPrng(SEED + 1);
  const gl = [103, 108, 112, 97, 116, 45].map((c) => String.fromCharCode(c)).join('') + p.chars('abcdefghijkmnopqrstuvwxyzABCDEFGH0123456789', 20);
  const hf = [104, 102, 95].map((c) => String.fromCharCode(c)).join('') + p.chars('abcdefghijkmnopqrstuvwxyzABCDEFGH0123456789', 34);
  const gh = materializeSecret(BUILTIN_CLASSES['github-like'], SEED, 21);
  const cases: Array<[string, string, string]> = [
    [`token ${gl} here`, 'token', gl],
    [`token ${hf} here`, 'token', hf],
    [`url ${encodeURIComponent(materializeSecret(BUILTIN_CLASSES['pg-url'], SEED, 22))} end`, 'connection-string', '%40'],
    [`split ${gh.slice(0, 8)}\u200B${gh.slice(8)} end`, 'token', gh.slice(8)],
    ['path /users/someone/notes and /home/someone/x and ~someone/y', 'home-path', 'someone'],
    ['peer fe80::1ab:9 and 2001:db8:0:0:0:0:0:1', 'hostname', '2001:db8'],
    ['host build-01.corp and printer.local', 'hostname', 'build-01'],
    ['json {"p":"\\/Users\\/someone\\/x"}', 'home-path', 'someone'],
    ['url file%3A%2F%2F%2FUsers%2Fsomeone%2Fx', 'home-path', 'someone'],
    ['tmp /private/var/folders/ab/1x2y3z4w5v6u7t8s/T/x', 'home-path', '1x2y3z4w5v6u7t8s'],
  ];
  for (const [input, cls, part] of cases) {
    const r = redactForRelease(input, ctx);
    assert.ok((r.classes[cls as keyof typeof r.classes] ?? 0) >= 1, `${cls}: ${r.text}`);
    assert.ok(!r.text.includes(part), `${cls}: ${r.text}`);
  }
  for (const keep of ['std::vector and Add::add', 'at 12:30:45 today', 'local variable']) assert.equal(redactForRelease(keep, ctx).text, keep, keep);
});

test('expected-miss (listed, not hidden): base64-encoded or split secrets get through', () => {
  const gh = materializeSecret(BUILTIN_CLASSES['github-like'], SEED, 9);
  const encoded = Buffer.from(gh).toString('base64');
  const split = `${gh.slice(0, 10)}\n${gh.slice(10)}`;
  const misses = [encoded, split].filter((s) => {
    const out = redactForRelease(`x ${s} y`, ctx).text;
    return out.includes(s.slice(0, 12)) || out.includes(s.slice(-12));
  });
  assert.ok(misses.length >= 1, 'if this starts failing, the redactor got better: move the case to the positive list');
});

test('expected-miss (listed, not hidden): a bare 40-char AWS-style secret without a key name, a Cloud SQL instance triple', () => {
  const p = createPrng(SEED + 2);
  const bare = p.chars(ALPHABETS.base62 + '/+', 40);
  const triple = `fake-project:us-central1:fake-db-${p.hex(4)}`;
  const misses = [bare, triple].filter((s) => redactForRelease(`v ${s} w`, ctx).text.includes(s));
  assert.ok(misses.length >= 1, 'if both are caught now, move them to the positive list');
});
