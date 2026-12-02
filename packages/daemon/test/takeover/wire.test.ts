// packages/daemon/test/takeover/wire.test.ts — Task 9.11: the `takeover` component bound to the real merged M3–M8
// modules. M10 is not merged, so the socket caller is always unknown-agent: every worktree is hidden (`not-found`) and
// only `takeover.healthCheck` is on the socket. Upstream pieces that are missing fail closed. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { daemonPaths } from '../../src/daemon-paths.ts';
import { startDaemon } from '../../src/daemon.ts';
import { hubComponents } from '../../src/services.ts';
import { rpcCall, RpcCallError } from '../../src/client.ts';
import { openDb } from '../../src/db.ts';
import { LedgerStore } from '../../src/ledger/store.ts';
import { createTakeoverUpstream, createWiredTakeoverComponent, ledgerViewOf, REDACTOR_UNAVAILABLE, UPSTREAM_GAPS } from '../../src/takeover/wire.ts';
import type { LedgerItemV1 } from '../../../core/src/contracts/ledger.ts';
import type { TaskId } from '../../../core/src/types.ts';
import { worktreeIdOfCanonical } from '../../../core/src/ids.ts';
import { tempHome, waitForPing } from '../helpers.ts';

const code = (c: string) => (e: unknown) => e instanceof RpcCallError && e.code === c;
const fakeReader = () => ({ uid: process.getuid!(), gid: process.getgid!(), groups: [process.getgid!()], pid: process.pid, pidversion: 1,
  auditToken: [0, process.getuid!(), process.getgid!(), 0, 0, process.pid, 0, 1], identity: `${process.pid}@v1` });
const freeSpace = () => ({ freeBytes: 500 * 2 ** 30, totalBytes: 1000 * 2 ** 30 });
const W = 'a'.repeat(64);

function repo(): string {
  const r = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m9-wire-repo-')));
  mkdirSync(join(r, '.git'));
  return r;
}

test('9.11: aihubd with the takeover component: only takeover.healthCheck on the socket, every worktree hidden without M10', async () => {
  const home = tempHome();
  const d = await startDaemon({ home, peerReader: fakeReader,
    components: hubComponents({ freeSpace, ingestIntervalMs: 60_000, reconcileIntervalMs: 60_000, takeover: { pollMs: 60_000 } }) });
  try {
    const sock = daemonPaths(home).socket;
    await waitForPing(sock);
    const st = d.status() as { components: Record<string, { identity?: string; gaps?: number; redactor?: boolean }> };
    assert.equal(st.components.takeover.redactor, true);
    assert.ok(st.components.takeover, 'takeover component reported');
    assert.match(st.components.takeover.identity ?? '', /unknown-agent/);
    assert.equal(st.components.takeover.gaps, UPSTREAM_GAPS.length);
    await assert.rejects(rpcCall(sock, 'takeover.healthCheck', { worktreePath: repo(), app: 'codex' }), code('not-found'));
    // M10 Task 9: the socket wrapper answers first — unknown-agent has no caller project → not-found (§5a), before M9's
    // own input check could answer bad-request (no input-validity oracle for an unproven caller).
    await assert.rejects(rpcCall(sock, 'takeover.healthCheck', { worktreePath: 'relative/path' }), code('not-found'));
    for (const m of ['takeover.takeoverTask', 'takeover.takeover_task', 'takeover.verifyContext', 'takeover.verify_context', 'takeover.buildPacket']) {
      await assert.rejects(rpcCall(sock, m, {}), code('unknown-method'), m);
    }
  } finally { await d.stop(); }
});

test('9.11: without the opt-in the daemon has no takeover component', async () => {
  const home = tempHome();
  const d = await startDaemon({ home, peerReader: fakeReader, components: hubComponents({ freeSpace, ingestIntervalMs: 60_000, reconcileIntervalMs: 60_000 }) });
  try {
    await waitForPing(daemonPaths(home).socket);
    assert.equal((d.status() as { components: Record<string, unknown> }).components.takeover, undefined);
    await assert.rejects(rpcCall(daemonPaths(home).socket, 'takeover.healthCheck', {}), code('unknown-method'));
  } finally { await d.stop(); }
});

function upstream() {
  const home = tempHome();
  const paths = daemonPaths(home);
  const db = openDb(paths.dbFile);
  const up = createTakeoverUpstream({ db, paths, now: () => 1_700_000_000_000, engine: null });
  return { home, paths, db, up };
}

test('9.11: missing upstream pieces fail closed (policy, access, isolation, snapshots, records, M10 ping)', async () => {
  const { up, db } = upstream();
  const r = repo();
  // No projects.toml → unknown, restricted, no providers; default sizes; edit gate off (M9 never sets it).
  assert.deepEqual(up.policy.project(r), { access: 'restricted', known: false, providers: [], root: null });
  assert.equal(up.policy.packetMaxBytes(), 16_384);
  assert.equal(up.policy.editGate(), false);
  // A real-store session with no never-ingest list and a closed gate: M5 decideAccess gives `none`.
  const d = up.decideAccess({ app: 'codex', surface: 'packet', projectRoot: r }, r, { app: 'claude', sessionId: 's-1', kind: 'prompt', tainted: false });
  assert.equal(d.allow, 'none');
  assert.equal(up.isolation(r), 'hooks-only (not isolated)');
  assert.equal(up.mcpPing, null);
  assert.equal(await up.records.newSince(W, 0), null);
  assert.equal(await up.records.tail('claude', 's-1'), null);
  assert.equal(await up.snapshots.changedSince('S', r), null);
  assert.equal(await up.snapshots.lastHandoff(W), null);
  const cap = await up.snapshots.capturePinned({ worktree: r, worktreeId: W }, { app: 'codex', sessionId: null, surface: 'mcp' }, null, 1_500);
  assert.equal(cap.ok, false);
  assert.deepEqual(await up.tasks.halfDoneResolutions('T'), {});
  assert.deepEqual(await up.attributions.since(W, 0), []);
  assert.equal(up.sessionTainted('claude', 's-none'), false);
  db.close();
});

test('9.11: redaction, audit and git are the real modules', async () => {
  const { up, paths, db } = upstream();
  assert.equal(up.redact('anything'), REDACTOR_UNAVAILABLE, 'withheld until the redactor is loaded');
  assert.equal(await up.ready(), true);
  const secret = ['user', '9x8y', '@example.invalid'].join('');
  assert.ok(!up.redact(`contact ${secret} now`).includes(secret));
  const a = up.audit({ operation: 'build_packet', caller: 'hub', worktreeId: W, items: [{ ref: 'item:x', decision: 'content' }], bytes: 10, note: null });
  assert.equal(a.ok, true);
  assert.ok(existsSync(paths.audit) && readdirSync(paths.audit).some((f) => f.startsWith('audit-')));
  const notGit = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m9-wire-nogit-')));
  assert.equal(await up.git.head(notGit), null);
  assert.equal(await up.git.isAncestor('not-a-sha', notGit), null);
  db.close();
});

test('9.11: M8 tasks — none, resolved and ambiguous by the active tasks of the worktree', async () => {
  const { up, db } = upstream();
  const w = { worktree: '/x', worktreeId: W };
  assert.deepEqual(await up.tasks.resolve(w), { kind: 'none' });
  const store = new LedgerStore(db, { releaseTaskPins: () => {} });
  store.openTask('01J00000000000000000000T01' as TaskId, { repoId: 'r'.repeat(64), worktree: W, branch: 'LAB-7-x' }, { key: 'LAB-7', from: 'branch', source: null }, 1);
  const r = await up.tasks.resolve(w);
  assert.equal(r.kind, 'resolved');
  assert.deepEqual(r.kind === 'resolved' && r.task, { id: '01J00000000000000000000T01', title: 'LAB-7', ticket: 'LAB-7', branch: 'LAB-7-x' });
  const l = await up.tasks.ledger('01J00000000000000000000T01');
  assert.deepEqual([l.request, l.workItems.length, l.openedAt], [null, 0, 1]);
  await assert.rejects(up.tasks.ledger('01J0000000000000000000NONE'));
  db.close();
});

test('9.11: ledgerViewOf maps M8 items; an item with no session source gets an empty session (never content)', () => {
  const src = (app: 'claude' | null, sessionId: string | null) => ({ kind: 'record' as const, app, sessionId, recordId: app ? 'r1' : null,
    spoolEventId: null, commit: null, snapshot: null, attribution: null, at: 1 });
  const base = (id: string, body: LedgerItemV1['body'], sources = [src('claude', 's-1')], tainted = false): LedgerItemV1 => ({ v: 1, id: id as LedgerItemV1['id'],
    task: 'T' as TaskId, kind: body.kind, provenance: 'recorded', sources, createdAt: Number(id.slice(-1)), supersedes: null, verifiedAgainst: null,
    taint: { tainted, fromRecords: [] }, body });
  const ev = { anyRecord: true, toolResult: 'success', filesMatchIntended: 'yes', filesEvidence: 'exact', commandExitCode: 'n/a', testExitCode: null,
    commitContainsChange: false, risky: false, riskyEffectKnown: false } as unknown as Extract<LedgerItemV1['body'], { kind: 'work-item' }>['evidence'];
  const v = ledgerViewOf([
    base('I2', { kind: 'plan-step', text: 'step', planId: 'P' as never, index: 0, status: null }),
    base('I1', { kind: 'user-request', text: 'do it' }, [src('claude', 's-1')], true),
    base('I3', { kind: 'work-item', title: 'edited a.ts', state: 'probably-done', because: [], evidence: ev, resolution: null }),
    base('I4', { kind: 'decision', text: 'use x', by: 'user' }, [src(null, null)]),
    base('I5', { kind: 'test-run', command: null, exitCode: 0, summaryLine: '3 passed' }),
  ], 0, 9, () => false);
  assert.equal(v.request?.text, 'do it');
  assert.equal(v.request?.subject.tainted, true);
  assert.deepEqual(v.plan.map((p) => p.text), ['step']);
  assert.deepEqual(v.workItems.map((w) => [w.title, w.sourceRefs, w.filesDiffer]), [['edited a.ts', ['record:r1'], null]]);
  assert.equal(v.decisions[0].subject.sessionId, '');
  assert.equal(v.lastTest?.text, '3 passed');
  assert.equal(v.updatedAt, 9);
});

test('review M3: a failed redactor load builds no packet (the last good packet is kept)', async () => {
  const home = tempHome();
  const paths = daemonPaths(home);
  const db = openDb(paths.dbFile);
  const r = repo();
  db.prepare(`INSERT INTO sessions (app, session_id, worktree, cwd, state, first_seen_at, last_activity_at, updated_at)
    VALUES ('claude', 's-1', ?, ?, 'active', 1, 1, 1)`).run(worktreeIdOfCanonical(r), r);
  const bad = createWiredTakeoverComponent({ db, paths, now: () => 1, engine: null, pollMs: 60_000,
    loadRedactor: async () => { throw new Error('missing'); } });
  await bad.start();
  try { assert.equal(bad.worktreeOf(worktreeIdOfCanonical(r)), null); } finally { await bad.stop(); }
  const good = createWiredTakeoverComponent({ db, paths, now: () => 1, engine: null, pollMs: 60_000 });
  await good.start();
  try { assert.equal(good.worktreeOf(worktreeIdOfCanonical(r))?.worktree, r); } finally { await good.stop(); }
  db.close();
});

test('review M5: UPSTREAM_GAPS names the edit-gate consequence of the fail-closed freshness gaps', () => {
  assert.ok(UPSTREAM_GAPS.some((g) => /edit gate/i.test(g.failsClosedAs) && /first takeover/i.test(g.failsClosedAs)));
});
