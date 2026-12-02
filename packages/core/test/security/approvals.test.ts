// packages/core/test/security/approvals.test.ts — the trusted approvals store and the installed-helper check
// (m5-policy.md §7.0; review C1 route B, R-C1, round-1 Minor 3). The real store and helper are root-owned; here the trusted
// uid is the test's own uid, and "forged" means failing a check a same-uid process cannot avoid in production (wrong
// owner, writable mode at any level, symlink, hard link). The golden vectors written by the Swift helper's encoder
// (testdata/approvals/) are parsed here by the real TypeScript readers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirChainTrusted, helperTrusted, readTrusted } from '../../src/security/approvals.ts';
import type { ApprovalsStore } from '../../src/security/approvals.ts';
import { readGate } from '../../src/security/gate.ts';
import { loadReleases } from '../../src/security/release.ts';
import { CHECKLIST_IDS } from '../../src/security/gate-types.ts';
import { testStore, tmp } from './helpers.ts';
import { appendStore, gateDocument, writeStore } from './sudo-helpers.ts';

const VECTORS = fileURLToPath(new URL('../../../../testdata/approvals/', import.meta.url));

test('trusted files read back; a missing store or file is missing', () => {
  const s = testStore();
  assert.equal((readTrusted({ dir: join(s.dir, 'nope'), trustedUid: s.trustedUid }, 'x.json') as { error: string }).error, 'missing');
  assert.equal((readTrusted(s, 'history-gate.json') as { error: string }).error, 'missing');
  writeStore(s, 'history-gate.json', '{"x":1}');
  assert.deepEqual(readTrusted(s, 'history-gate.json'), { ok: true, value: '{"x":1}' });
});

test('a store not owned by the trusted uid is refused (production: anything not root-owned)', () => {
  const s = testStore();
  writeStore(s, 'history-gate.json', '{}');
  const asRoot: ApprovalsStore = { dir: s.dir, trustedUid: 0 };
  assert.equal((readTrusted(asRoot, 'history-gate.json') as { error: string }).error, 'untrusted-dir');
});

test('writable at any level, symlinked, hard-linked or non-canonical → refused (round-1 Minor 3: ancestors too)', () => {
  const s = testStore();
  writeStore(s, 'history-gate.json', '{}');
  chmodSync(join(s.dir, 'history-gate.json'), 0o664);
  assert.equal((readTrusted(s, 'history-gate.json') as { error: string }).error, 'untrusted-file');
  chmodSync(join(s.dir, 'history-gate.json'), 0o644);
  const parent = join(s.dir, '..');
  chmodSync(parent, 0o777);
  assert.equal((readTrusted(s, 'history-gate.json') as { error: string }).error, 'untrusted-dir', 'a writable ancestor');
  chmodSync(parent, 0o700);
  assert.ok(readTrusted(s, 'history-gate.json').ok);

  const elsewhere = join(tmp('forged'), 'x.json');
  writeFileSync(elsewhere, '{}');
  symlinkSync(elsewhere, join(s.dir, 'releases.ndjson'));
  assert.equal((readTrusted(s, 'releases.ndjson') as { error: string }).error, 'untrusted-file');
  const t = testStore();
  const outside = join(tmp('hard'), 'g.json');
  writeFileSync(outside, '{}');
  linkSync(outside, join(t.dir, 'history-gate.json'));
  assert.equal((readTrusted(t, 'history-gate.json') as { error: string }).error, 'untrusted-file', 'hard link');
  const alias = join(tmp('alias'), 'link');
  symlinkSync(t.dir, alias);
  assert.equal((readTrusted({ dir: alias, trustedUid: t.trustedUid }, 'x.json') as { error: string }).error, 'untrusted-dir');
  assert.equal(dirChainTrusted('/tmp', process.getuid!()), false, '/tmp: a symlink, and world-writable');
});

test('review R-C1: only an installed root-owned helper may be elevated — never a checkout file or a user-owned binary', () => {
  assert.equal((helperTrusted(join(tmp('h'), 'aihub-approvals')) as { error: string }).error, 'missing');
  const userOwned = join(tmp('h2'), 'aihub-approvals');
  writeFileSync(userOwned, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal((helperTrusted(userOwned) as { error: string }).error, 'untrusted', 'owned by the agent\'s uid');
  const checkout = fileURLToPath(new URL('../../src/security/approvals.ts', import.meta.url));
  assert.equal(helperTrusted(checkout).ok, false, 'a checkout file is never trusted');
  assert.ok(helperTrusted('/bin/ls', 0).ok, 'a root-owned binary in a root-owned chain passes the check');
  // the file checks on their own, inside a trusted chain (trusted uid = this test's uid)
  const me = process.getuid!();
  const dir = testStore('helper-dir').dir;
  const good = join(dir, 'aihub-approvals');
  writeFileSync(good, '#!/bin/sh\n', { mode: 0o755 });
  assert.ok(helperTrusted(good, me).ok);
  chmodSync(good, 0o775);
  assert.equal((helperTrusted(good, me) as { detail: string }).detail, 'file', 'group-writable helper');
  chmodSync(good, 0o755);
  const link = join(dir, 'helper-link');
  symlinkSync(good, link);
  assert.equal((helperTrusted(link, me) as { detail: string }).detail, 'file', 'a symlink is not the helper');
  const hard = join(dir, 'helper-hard');
  linkSync(good, hard);
  assert.equal((helperTrusted(good, me) as { detail: string }).detail, 'file', 'a hard-linked helper (a second name an agent might own)');
  assert.equal((helperTrusted(good, me + 1) as { error: string }).error, 'untrusted', 'owned by another uid');
  assert.equal(helperTrusted('/tmp', 0).ok, false);
});

test('golden vectors from the Swift encoder: the TypeScript readers accept them, and the test double writes the same bytes', () => {
  const home = tmp('vec-home');
  cpSync(join(VECTORS, 'home'), home, { recursive: true });
  const store = testStore();
  const gateText = readFileSync(join(VECTORS, 'gate.v1.json'), 'utf8');
  writeStore(store, 'history-gate.json', gateText);
  const g = readGate({ configDir: join(home, 'config'), store });
  assert.equal(g.state, 'open', JSON.stringify(g));
  assert.equal(g.state === 'open' && g.file.openedBy, 501);
  const checklist = CHECKLIST_IDS.map((id) => ({ id, ok: true, evidence: 'fake 1 pass / 0 fail' }));
  assert.equal(gateDocument(home, ['claude', 'codex'], checklist, 1_800_000_000_000, 501), gateText, 'test double ≡ Swift helper');
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(join(home, 'config', 'release-revocations.ndjson'), '');
  appendStore(store, 'releases.ndjson', readFileSync(join(VECTORS, 'grant.v1.ndjson'), 'utf8'));
  const l = loadReleases(store, join(home, 'config'));
  assert.ok(l.ok);
  assert.equal(l.value.active('codex', 's-9', 'claude')?.grantedBy, 501);
  assert.ok(l.value.active('codex', 's-9', 'user'));
  assert.equal(l.value.active('codex', 's-9', 'cursor'), null);
});
