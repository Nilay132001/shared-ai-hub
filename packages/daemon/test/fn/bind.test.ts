import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { daemonPaths } from '../../src/daemon-paths.ts';
import { liveFnDeps } from '../../src/fn/bind.ts';
import { invoke } from '../../src/fn/invoke.ts';
import { NO_PEER_INFO, sameUserOnly } from '../../src/fn/peer-info.ts';
import { agentPeer, conn, peerCred, twoSegmentProject } from './stub-handlers.ts';

function live() {
  const home = mkdtempSync(join(tmpdir(), 'm10b-'));
  const paths = daemonPaths(home);
  mkdirSync(paths.audit, { recursive: true });
  const db = openDb(paths.dbFile);
  return { paths, deps: liveFnDeps({ db, paths, now: () => 1_700_000_000_000, diskMode: () => 'normal' }) };
}
const msgOf = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as Error).message; } };

test('default PeerInfo reader is NONE (gated helper): every kernel credential resolves to no peer; sameUserOnly drops foreign uids', () => {
  const { deps } = live();
  assert.equal(deps.resolvePeer(peerCred(agentPeer('codex', '/fake/A'))), null);
  assert.equal(NO_PEER_INFO(peerCred(agentPeer('codex', '/fake/A'))), null);
  const r = sameUserOnly(() => agentPeer('codex', '/fake/A'));
  assert.equal(r(peerCred(agentPeer('codex', '/fake/A'), 12345)), null);
  assert.equal(r(peerCred(agentPeer('codex', '/fake/A')))!.pid, 4242);
  assert.equal(deps.identity.userEnabled, false);
});

test('M11 rows stay unbound: worktree_status and request_lease → unavailable: not-implemented for a proven caller', async () => {
  const { deps } = live();
  Object.assign(deps, { projectOf: twoSegmentProject, projectRootOf: twoSegmentProject, sessionOf: () => 's-1' });
  const c = conn(agentPeer('codex', '/fake/A'));
  assert.equal(await msgOf(invoke('worktree_status', { input: {} }, c, deps)), 'unavailable: not-implemented');
  assert.equal(await msgOf(invoke('request_lease', { input: {} }, c, deps)), 'unavailable: not-implemented');
  assert.equal(deps.handlers.takeover_task, undefined);                       // takeover component not started → not bound
});

test('audit sink writes through M5 appendAudit and finds records again; get_session of an unknown session is not-found', async () => {
  const { deps } = live();
  const rec = { v: 1 as const, id: '01JM10AAAAAAAAAAAAAAAAAAAA', at: 1_700_000_000_000, kind: 'denied' as const,
    caller: { surface: 'cli' as const, app: 'unknown-agent' as const, sessionId: null }, operation: 'get_session', items: [], bytes: 0, note: 'identity-unproven' };
  assert.deepEqual(deps.audit.append(rec), { ok: true });
  assert.equal(deps.audit.get(rec.id)!.note, 'identity-unproven');
  assert.equal(await msgOf(invoke('get_session', { input: { app: 'codex', sessionId: 'nope' } }, conn(null), deps)), 'not-found');
});
