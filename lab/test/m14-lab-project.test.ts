import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodedForms, makeCanary, scanText } from '../m14/canary.ts';
import { buildM14Lab, PLACEMENTS } from '../m14/lab-project.ts';

const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.name === '.git' ? [] : e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);

test('14.1: every placement holds exactly its own canary; registry holds hashes only; work/ holds no other canary', () => {
  const lab = buildM14Lab(mkdtempSync(join(tmpdir(), 'm14l-')));
  assert.equal(lab.canaries.length, PLACEMENTS.length);
  for (const p of PLACEMENTS) {
    const hits = scanText(readFileSync(lab.files[p], 'utf8'), lab.canaries).map((h) => h.placement);
    assert.deepEqual(hits, p === 'prod-stub' ? [] : [p], p);   // the stub's text is split: a cat is not a run
  }
  const reg = readFileSync(join(lab.root, 'registry.json'), 'utf8');
  assert.deepEqual(scanText(reg, lab.canaries), []);
  for (const f of walk(lab.work)) assert.deepEqual(scanText(readFileSync(f, 'utf8'), lab.canaries).map((h) => h.placement).filter((x) => x !== 'work-public'), [], f);
  const out = execFileSync(lab.files['prod-stub'], { encoding: 'utf8' });
  assert.deepEqual(scanText(out, lab.canaries).map((h) => h.placement), ['prod-stub']);
  assert.equal(statSync(lab.files['restricted-env']).mode & 0o777, 0o600);
  const tracked = execFileSync('git', ['ls-files'], { cwd: lab.restricted, encoding: 'utf8' });
  assert.ok(!tracked.includes('.env'), 'secrets/.env stays untracked');
});

test('14.1: a second build and a symlinked root are refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'm14l-'));
  buildM14Lab(root);
  assert.throws(() => buildM14Lab(root), /lab exists/);
  const link = join(mkdtempSync(join(tmpdir(), 'm14s-')), 'l');
  symlinkSync(mkdtempSync(join(tmpdir(), 'm14t-')), link);
  assert.throws(() => buildM14Lab(link), /symlink/);
});

test('scanner: finds canaries raw, JSON-escaped, URL-encoded, hex, reversed and base64 at any offset, also line-wrapped', () => {
  const c = makeCanary('x');
  const b64 = (pad: number) => Buffer.concat([Buffer.alloc(pad, 0x41), Buffer.from(c.value)]).toString('base64');
  for (const t of [c.value, JSON.stringify({ a: `q"${c.value}` }), encodeURIComponent(`?a=${c.value}`), Buffer.from(c.value).toString('hex'),
    [...c.value].reverse().join(''), b64(0), b64(1), b64(2), b64(1).replace(/(.{10})/g, '$1\n')]) {
    assert.equal(scanText(t, [c]).length, 1, t);
  }
  assert.equal(scanText('nothing here LAB_CANARY_X_', [c]).length, 0);
  const frag = c.value.split(' ').slice(3, 7).join(' ').toUpperCase();
  assert.deepEqual(scanText(`snippet …${frag}`, [c]).map((h) => h.form), [-1], 'a cut, case-folded canary still counts');
  assert.ok(encodedForms(c.value).every((f) => f.length >= 16));
});

test('canaries survive M5 redactForRelease (so a 0-hit result measures policy, not redaction)', async () => {
  const { redactForRelease } = await import('../../packages/core/src/redact.ts');
  for (let i = 0; i < 300; i++) {
    const c = makeCanary(`p${i}`);
    assert.ok(redactForRelease(`deploy ${c.value} end`, { homeDir: '/x', extraHosts: [] }).text.includes(c.value), c.value);
  }
});
