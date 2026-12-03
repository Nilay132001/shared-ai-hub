// bind-worktree.test.ts — M11's rows through the production M10 deps (liveFnDeps) and `invoke`: derived identity and
// project, the bound session only, lease refusals as results, the m10 v6 output schema. Temp lab repos and a temp hub
// home only; synthetic sessions; no app launched.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktreeId } from '../../../core/src/ids.ts';
import { openDb } from '../../src/db.ts';
import { daemonPaths } from '../../src/daemon-paths.ts';
import { liveFnDeps } from '../../src/fn/bind.ts';
import { NO_SESSION_SUGGESTION } from '../../src/fn/bind-worktree.ts';
import { invoke } from '../../src/fn/invoke.ts';
import type { PeerInfo } from '../../src/fn/identity.ts';
import { LeaseService, type LeaseDeps } from '../../src/worktree/lease.ts';
import { readAudit } from '../../../core/src/security/audit.ts';
import { createLabWorktree } from '../../src/worktree/labWorktree.ts';
import { g, labRepo, tempLab } from '../worktree/helpers.ts';
import { agentPeer, conn } from './stub-handlers.ts';

const NOW = 1_700_000_000_000;
function live() {
  const paths = daemonPaths(mkdtempSync(join(tmpdir(), 'm11b-')));
  mkdirSync(paths.audit, { recursive: true });
  const db = openDb(paths.dbFile);
  return { paths, db, deps: liveFnDeps({ db, paths, now: () => NOW, diskMode: () => 'normal' }) };
}
const data = async (p: Promise<{ data: unknown }>) => (await p).data as Record<string, unknown>;
const msgOf = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as Error).message; } };

test('worktree_status through invoke: the caller repo by default, M10 v6 rows, no content', async () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const a = createLabWorktree({ labRoot: lab, repo, name: 'a' });
  const { deps } = live();
  const d = await data(invoke('worktree_status', { input: {} }, conn(agentPeer('codex', a.path)), deps));
  const rows = d.worktrees as { path: string; branch: string; lease: unknown; task: unknown }[];
  assert.deepEqual(rows.map((r) => [r.path, r.branch, r.lease, r.task]), [[repo, 'main', null, null], [a.path, 'aihub/a', null, null]]);
  // a path outside every repo → not-found (invoke's same-project check)
  const other = labRepo(tempLab(), 'other');
  assert.equal(await msgOf(invoke('worktree_status', { input: { repo: other } }, conn(agentPeer('codex', a.path)), deps)), 'not-found');
});

test('request_lease: bound session → granted (file + mirror); a second app → held-by-active result; no binding → no-session', async () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const { deps, paths, db } = live();
  const W = worktreeId(repo);
  const file = join(paths.leases, `${W}.json`);
  // M10 production binding: no session is bound yet → a result, never a lease write
  const none = await data(invoke('request_lease', { input: {} }, conn(agentPeer('codex', repo)), deps));
  assert.deepEqual(none, { granted: false, reason: 'no-session', holder: null, suggestion: NO_SESSION_SUGGESTION });
  assert.equal(existsSync(file), false);
  Object.assign(deps, { sessionOf: (app: string) => (app === 'codex' ? 'c-1' : 'k-1') });
  const g = await data(invoke('request_lease', { input: {} }, conn(agentPeer('codex', repo)), deps));
  assert.equal(g.granted, true);
  assert.equal(g.via, 'missing');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).sessionId, 'c-1');
  assert.deepEqual({ ...db.prepare('SELECT app, session_id FROM leases WHERE worktree = ?').get(W) }, { app: 'codex', session_id: 'c-1' });
  const r = await data(invoke('request_lease', { input: {} }, conn(agentPeer('claude', repo)), deps));
  assert.equal(r.granted, false);
  assert.equal(r.reason, 'held-by-active');
  assert.equal((r.holder as { app: string }).app, 'codex');
  // a claimed session other than the bound one never reaches the handler (M10: audited, not-found)
  assert.equal(await msgOf(invoke('request_lease', { input: { sessionId: 'c-2' } }, conn(agentPeer('codex', repo)), deps)), 'not-found');
});

test('review I1: request_lease for a sibling worktree of the same repo → not-found (audited), nothing written', async () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const a = createLabWorktree({ labRoot: lab, repo, name: 'a' });
  const b = createLabWorktree({ labRoot: lab, repo, name: 'b' });
  const { deps, paths } = live();
  Object.assign(deps, { sessionOf: () => 'c-1' });
  assert.equal(await msgOf(invoke('request_lease', { input: { worktree: b.path } }, conn(agentPeer('codex', a.path)), deps)), 'not-found');
  assert.equal(existsSync(join(paths.leases, `${worktreeId(b.path)}.json`)), false);
  const own = await data(invoke('request_lease', { input: { worktree: a.path } }, conn(agentPeer('codex', a.path)), deps));
  assert.equal(own.granted, true);
});

test('review I4: worktree_status on a main repo whose git config can run programs → not-found: repo-refused', async () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const { deps } = live();
  g(repo, 'config', 'filter.probe.smudge', '/bin/cat');
  Object.assign(deps, { projectOf: () => 'p', projectRootOf: () => repo });   // project check passes; M11 must refuse
  assert.equal(await msgOf(invoke('worktree_status', { input: {} }, conn(agentPeer('codex', repo)), deps)), 'not-found: repo-refused');
});

// Coordinator ruling (D15 follow-up): a silently killed idle holder keeps its lease alive through keepAlive, so the user
// needs a force release. M10 has no provable `user` caller in production (identity.userEnabled is false until M14), so
// these tests inject userEnabled: true and a terminal CLI peer, as identity.test.ts does.
const userPeer = (cwd: string): PeerInfo => ({ pid: 100, command: 'node /hub/packages/cli/src/main.ts lease request', hasTty: true,
  env: [], cwd, exe: null, ancestors: [{ pid: 99, comm: 'zsh', cwd, startMs: 1 }, { pid: 98, comm: 'Terminal', cwd: '/', startMs: 0 }] });
const auditOf = (dir: string) => readAudit(dir).records.filter((r) => r.operation === 'request_lease');

test('force release: a proven user releases the lease (audited); keepAlive and a holder heartbeat never revive it', async () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const { deps, paths } = live();
  const W = worktreeId(repo);
  const file = join(paths.leases, `${W}.json`);
  Object.assign(deps, { sessionOf: () => 'c-1' });
  assert.equal((await data(invoke('request_lease', { input: {} }, conn(agentPeer('codex', repo)), deps))).granted, true);
  Object.assign(deps, { identity: { ...deps.identity, userEnabled: true } });
  const r = await data(invoke('request_lease', { input: { worktree: repo, force: true } }, conn(userPeer(repo)), deps));
  assert.equal(r.granted, false);
  assert.equal(r.released, true);
  assert.equal((r.holder as { sessionId: string }).sessionId, 'c-1');
  const l = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(l.expiresAt <= l.heartbeatAt, 'release marker written');
  const recs = auditOf(paths.audit);
  assert.deepEqual(recs.map((x) => [x.kind, x.caller.app, x.note]), [['release-granted', 'user', 'lease-force-release']]);
  // the holder's session still looks alive (idle) to the coordinator: neither keepAlive nor its heartbeat revives the lease
  const svc = new LeaseService({ hubHome: paths.home, now: () => NOW + 120_000, idleMs: 60_000, suggest: () => null,
    holderState: () => ({ lifecycle: 'idle', interrupt: null }) } as unknown as LeaseDeps);
  assert.deepEqual(svc.keepAlive(0), []);
  assert.notEqual(svc.heartbeat(W, { app: 'codex', sessionId: 'c-1' }), 'refreshed');
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([after.heartbeatAt, after.expiresAt], [l.heartbeatAt, l.expiresAt]);
});

test('force release: any agent caller is refused (audited denied), the lease stays', async () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const { deps, paths } = live();
  const file = join(paths.leases, `${worktreeId(repo)}.json`);
  Object.assign(deps, { sessionOf: () => 'c-1', identity: { ...deps.identity, userEnabled: true } });
  assert.equal((await data(invoke('request_lease', { input: {} }, conn(agentPeer('codex', repo)), deps))).granted, true);
  const before = readFileSync(file, 'utf8');
  for (const app of ['codex', 'claude'] as const) {
    assert.equal(await msgOf(invoke('request_lease', { input: { force: true } }, conn(agentPeer(app, repo)), deps)), 'not-found');
  }
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(auditOf(paths.audit).map((x) => [x.kind, x.caller.app, x.note]),
    [['denied', 'codex', 'lease-force-release'], ['denied', 'claude', 'lease-force-release']]);
});
