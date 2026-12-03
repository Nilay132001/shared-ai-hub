import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
  return { paths, db, deps: liveFnDeps({ db, paths, now: () => 1_700_000_000_000, diskMode: () => 'normal' }) };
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

test('M11 rows are bound: worktree_status and request_lease on a path in no worktree → not-found for a proven caller', async () => {
  const { deps } = live();
  Object.assign(deps, { projectOf: twoSegmentProject, projectRootOf: twoSegmentProject, sessionOf: () => 's-1' });
  const c = conn(agentPeer('codex', '/fake/A'));
  assert.equal(typeof deps.handlers.worktree_status, 'function');
  assert.equal(typeof deps.handlers.request_lease, 'function');
  assert.equal(await msgOf(invoke('worktree_status', { input: {} }, c, deps)), 'not-found');
  assert.equal(await msgOf(invoke('request_lease', { input: {} }, c, deps)), 'not-found');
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

test('review I1: no interim session binding — two codex agents in one repo never bind each other\'s (or any) session', () => {
  const { db, deps } = live();
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'm10-i1-')));
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x']);
  const project = deps.projectOf(repo);
  assert.notEqual(project, null, 'synthetic repo resolves to a RepoId');
  // agent A started at 1000 and has not emitted a hook yet; agent B started at 2000 and has exactly one session
  db.prepare("INSERT INTO sessions (app, session_id, cwd, first_seen_at, last_activity_at, updated_at) VALUES ('codex', 'b-1', ?, 2001, 2001, 2001)").run(repo);
  assert.equal(deps.sessionOf('codex', { pid: 101, startMs: 1000 }, project), null, 'A must not bind B\'s session');
  assert.equal(deps.sessionOf('codex', { pid: 202, startMs: 2000 }, project), null, 'no binding until M2 records agentPid/agentStartMs');
});
