// packages/core/test/security/release.test.ts — Task 5.4: releases per session with provider routing; grants only from
// the trusted store (installed helper through sudo, faked); revocations take effect from the hub home and are made
// durable by the helper; a forged grant line in the hub home or an untrusted store releases nothing (review I1); a
// missing revocations file while grants exist releases nothing (review R-I2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeFrame } from '../../src/frame.ts';
import { ulid } from '../../src/ids.ts';
import { readAudit } from '../../src/security/audit.ts';
import { decideAccess } from '../../src/security/policy.ts';
import type { AccessRequest } from '../../src/security/policy.ts';
import { parseNeverIngest } from '../../src/security/never-ingest.ts';
import { grantRelease, loadReleases, NO_RELEASES, REVOCATIONS_FILE, revokeRelease } from '../../src/security/release.ts';
import type { ReleaseDeps } from '../../src/security/release.ts';
import { clock, SECRET, testStore, tmp, view } from './helpers.ts';
import { approver, fakeSudo } from './sudo-helpers.ts';

const NEVER_TEXT = JSON.stringify({ v: 1, entries: [{ app: 'codex', sessionId: 'never-me', reason: 'user', neverImport: true, addedAt: 0 }] });
const never = (() => { const r = parseNeverIngest(NEVER_TEXT); assert.ok(r.ok); return r.value; })();
function deps(over: Partial<ReleaseDeps> = {}): ReleaseDeps {
  const home = tmp('release');
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(join(home, 'config', 'never-ingest.json'), NEVER_TEXT);
  const store = testStore();
  return { configDir: join(home, 'config'), auditDir: join(home, 'audit'), store, now: clock(), approve: approver(), never,
    elevate: fakeSudo(store).elevate, ...over };
}
const req = (callerApp: 'claude' | 'codex' | 'cursor'): AccessRequest => ({
  caller: { app: callerApp, proven: true, surface: 'mcp', projectRoot: SECRET, sessionId: null },
  subject: { app: 'codex', sessionId: 's-9', projectRoot: SECRET, kind: 'reply', store: 'synthetic', tainted: true, drift: false, importedFrom: null },
});
const lookup = (d: ReleaseDeps) => { const l = loadReleases(d.store, d.configDir); assert.ok(l.ok); return l.value; };
const allow = (d: ReleaseDeps, app: 'claude' | 'codex' | 'cursor') => decideAccess(req(app), view(), never, { state: 'closed', why: 'no-gate' }, lookup(d)).allow;

test('release → content flows to the released app only; revoke → stops; both audited', () => {
  const d = deps();
  assert.equal(allow(d, 'claude'), 'metadata-only');
  const g = grantRelease(d, { app: 'codex', sessionId: 's-9', toApps: ['claude'], via: 'sudo' });
  assert.ok(g.ok, JSON.stringify(g));
  assert.equal(g.value.grantedBy, 501, 'the helper takes it from SUDO_UID; the CLI never sends it');
  assert.equal(allow(d, 'claude'), 'content');
  assert.equal(allow(d, 'cursor'), 'metadata-only', 'provider routing');
  assert.equal(allow(d, 'codex'), 'metadata-only');
  assert.deepEqual(revokeRelease(d, g.value.id, 'cli'), { ok: true, value: { durable: true } });
  assert.equal(allow(d, 'claude'), 'metadata-only');
  assert.equal(revokeRelease(d, g.value.id, 'cli').ok, false, 'already revoked');
  assert.deepEqual(readAudit(d.auditDir).records.map((r) => [r.kind, r.items[0].releaseId]), [['release-granted', g.value.id], ['release-revoked', g.value.id]]);
});

test('review I1: a grant line forged in the hub home, or in an untrusted store, releases nothing', () => {
  const d = deps();
  const forged = encodeFrame({ v: 1, op: 'grant', release: { v: 1, id: ulid(), session: { app: 'codex', sessionId: 's-9' },
    toApps: ['cursor', 'user'], grantedAt: 1, grantedBy: 501, grantedVia: 'sudo' } });
  mkdirSync(d.configDir, { recursive: true });
  appendFileSync(join(d.configDir, 'releases.ndjson'), forged);
  assert.equal(allow(d, 'cursor'), 'metadata-only', 'hub-home grants are never read');
  writeFileSync(join(d.store.dir, 'releases.ndjson'), forged);
  const untrusted = loadReleases({ dir: d.store.dir, trustedUid: 0 }, d.configDir);
  assert.equal(untrusted.ok, false, 'a store not owned by the trusted uid is invalid → callers use NO_RELEASES');
});

test('grant refusals: agent context, no terminal ancestry, no TTY, wrong phrase, MCP, never-ingest, missing list, sudo declined', () => {
  const q = { app: 'codex' as const, sessionId: 's-9', toApps: ['claude' as const], via: 'sudo' as const };
  const cases: Array<[Partial<ReleaseDeps>, string]> = [
    [{ approve: approver({ env: { CLAUDECODE: '1' } }) }, 'not-approved'],
    [{ approve: approver({ ancestors: ['/bin/zsh', '/opt/x/codex', '/sbin/launchd'] }) }, 'not-approved'],
    [{ approve: approver({ ancestors: ['/usr/bin/expect', '/sbin/launchd'] }) }, 'not-approved'],
    [{ approve: approver({ stdinIsTTY: false }) }, 'not-approved'],
    [{ approve: approver({ prompt: () => 'release WRONG1' }) }, 'not-approved'],
    [{ approve: approver({ surface: 'mcp' }) }, 'not-approved'],
    [{ never: null }, 'never-ingest'],
    [{ elevate: () => 'declined' }, 'not-elevated'],
    [{ elevate: () => 'helper-not-installed' }, 'helper-not-installed'],
  ];
  for (const [over, want] of cases) {
    const d = deps(over);
    const r = grantRelease(d, q);
    assert.equal(r.ok ? 'granted' : r.error, want, JSON.stringify(Object.keys(over)));
    assert.equal(lookup(d).all().length, 0);
  }
  const r = grantRelease(deps(), { ...q, sessionId: 'NEVER-ME' });
  assert.equal(r.ok ? 'granted' : r.error, 'never-ingest');
});

test('a corrupt revocations file releases nothing (fail closed) and blocks new grants until repaired', () => {
  const d = deps();
  const g = grantRelease(d, { app: 'codex', sessionId: 's-9', toApps: ['claude', 'user'], via: 'sudo' });
  assert.ok(g.ok);
  assert.match(readFileSync(join(d.store.dir, 'releases.ndjson'), 'utf8'), /\t[0-9a-f]{8}\n$/);
  mkdirSync(d.configDir, { recursive: true });
  appendFileSync(join(d.configDir, REVOCATIONS_FILE), '{"v":1,"op":"revoke"\n');
  assert.equal(loadReleases(d.store, d.configDir).ok, false);
  const fallback = (() => { const l = loadReleases(d.store, d.configDir); return l.ok ? l.value : NO_RELEASES; })();
  assert.equal(fallback.active('codex', 's-9', 'claude'), null);
  const again = grantRelease(d, { app: 'codex', sessionId: 's-10', toApps: ['claude'], via: 'sudo' });
  assert.equal(again.ok ? 'granted' : again.error, 'io-error');
});

test('review R-I2: deleting (renaming away) the revocations file never brings a revoked release back', () => {
  const d = deps();
  const g = grantRelease(d, { app: 'codex', sessionId: 's-9', toApps: ['claude'], via: 'sudo' });
  assert.ok(g.ok);
  const declined = { ...d, elevate: () => 'declined' as const };
  assert.deepEqual(revokeRelease(declined, g.value.id, 'cli'), { ok: true, value: { durable: false } }, 'revoked at once, not yet durable');
  assert.equal(allow(d, 'claude'), 'metadata-only');
  renameSync(join(d.configDir, REVOCATIONS_FILE), join(d.configDir, 'moved-away'));
  assert.equal(loadReleases(d.store, d.configDir).ok, false, 'grants exist, revocations file missing → invalid');
  const fallback = (() => { const l = loadReleases(d.store, d.configDir); return l.ok ? l.value : NO_RELEASES; })();
  assert.equal(fallback.active('codex', 's-9', 'claude'), null, 'callers fall back to nothing released');
  // made durable through the helper: the retirement lives in the trusted store, so even editing the hub-home file away
  // (an empty revocations file) cannot bring it back
  writeFileSync(join(d.configDir, REVOCATIONS_FILE), '');
  assert.equal(allow(d, 'claude'), 'content', 'documented limit before the durable step: an emptied file undoes a non-durable revoke');
  assert.deepEqual(revokeRelease(d, g.value.id, 'cli'), { ok: true, value: { durable: true } });
  writeFileSync(join(d.configDir, REVOCATIONS_FILE), '');
  assert.equal(allow(d, 'claude'), 'metadata-only', 'durable: retired in the trusted store');
});
