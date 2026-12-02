// packages/daemon/test/snapshots/service.test.ts — the `snapshots` component on the M3 schema: follows `events` by seq
// (offset in ingest_offsets), maps spool events to captures, serves the M6 RPC methods through M3's handleLine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { worktreeId } from '../../../core/src/ids.ts';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { handleLine } from '../../src/rpc.ts';
import { EVENTS_OFFSET_SOURCE, SNAPSHOT_SOCKET_METHODS, createSnapshotService } from '../../src/snapshots/service.ts';
import type { SnapshotCaller } from '../../src/snapshots/service.ts';
import { repoInfo } from '../../src/snapshots/store.ts';
import { makeEngine } from './helpers.ts';

function insertEvent(db: import('node:sqlite').DatabaseSync, n: number, o: Record<string, unknown>) {
  const payload = { v: 1, id: String(n).padStart(64, '0'), at: 1_700_000_000_000 + n, app: 'claude',
    session: { app: 'claude', sessionId: 's-1', transcriptPath: null }, event: 'PostToolUse', worktree: null, cwd: '/', tool: 'Edit',
    shape: [], decision: 'allow', reason: null, paths: [], clone: null, flags: [], hook: { pid: 1, durMs: 1 }, ...o };
  db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(payload.id, payload.at, 'claude', 's-1', payload.event as string, payload.worktree as string | null,
    payload.tool as string | null, JSON.stringify(payload), 'spool:events.ndjson', n * 100, payload.at);
}
const settle = async (svc: ReturnType<typeof createSnapshotService>) => {
  for (let i = 0; i < 200 && svc.scheduler.stats().captures < svc.scheduler.stats().submitted - svc.scheduler.stats().coalesced; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
};

test('service: spool events → captures; offset advances; skipped events counted; nothing re-read', async () => {
  const { engine } = makeEngine();
  const db = engine.catalog.db;
  const root = realpathSync.native(initRepo('svc'));
  writeFileSync(join(root, 'a.ts'), 'x\n');
  const wt = worktreeId(root);
  insertEvent(db, 1, { event: 'SessionStart', tool: null, worktree: wt, cwd: root });
  insertEvent(db, 2, { event: 'PreToolUse', tool: 'Edit', worktree: wt, cwd: root, paths: [join(root, 'a.ts')], clone: 'clones/k/u' });
  insertEvent(db, 3, { event: 'PostToolUse', tool: 'Edit', worktree: wt, cwd: root });
  insertEvent(db, 4, { event: 'PostToolUse', tool: 'Edit', worktree: 'b'.repeat(64), cwd: root });     // id mismatch → skipped
  insertEvent(db, 5, { event: 'PreToolUse', tool: 'Read', worktree: wt, cwd: root });
  const svc = createSnapshotService({ engine, db });
  assert.deepEqual(svc.pollOnce(), { events: 5, triggers: 3, skipped: 1 });
  await settle(svc);
  const row = db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(EVENTS_OFFSET_SOURCE) as { offset: number };
  assert.equal(row.offset, 5);
  assert.deepEqual(svc.pollOnce(), { events: 0, triggers: 0, skipped: 0 });
  const kinds = engine.list({ worktree: wt }).map((r) => r.trigger);
  assert.ok(kinds.includes('session-start'));
  assert.equal(engine.list({ worktree: wt }).length, 1, 'post-edit capture of an unchanged tree adds no row');
});

// m10-functions v5 §5a: M10's wrapComponentMethod calls every method as (params, ctx, caller). These tests play the
// wrapper: `ctx` is the m3 v6 context, `caller` the identity/project M10 derives from it.
const CTX = Object.freeze({ peer: null, connectionId: 1 });
const agent = (project: string | null, sessionId: string | null = 's-bound'): SnapshotCaller =>
  ({ identity: { app: 'codex', proven: true, sessionId }, callerProject: project });
const unproven = (project: string | null): SnapshotCaller => ({ identity: { app: 'unknown-agent', proven: false, sessionId: null }, callerProject: project });
async function codeOf(p: unknown | Promise<unknown>): Promise<string | null> {
  try { await p; return null; } catch (e) { return (e as { code?: string }).code ?? 'thrown'; }
}

test('socket surface = m10-functions v5 §5a: list, report, capture, sync are always registered; nothing else', () => {
  const { engine } = makeEngine();
  const svc = createSnapshotService({ engine, db: engine.catalog.db });
  assert.deepEqual(Object.keys(svc.rpc).sort(), [...SNAPSHOT_SOCKET_METHODS].sort());
  for (const name of Object.keys(svc.rpc)) assert.match(name, /^snapshots\.[a-z][a-zA-Z0-9-]*$/, name);
});

async function twoProjects() {
  const { engine } = makeEngine();
  const db = engine.catalog.db;
  const svc = createSnapshotService({ engine, db });
  const mine = realpathSync.native(initRepo('svc-mine'));
  const other = realpathSync.native(initRepo('svc-other'));
  for (const [n, r] of [[1, mine], [2, other]] as const) {
    writeFileSync(join(r, 'a.txt'), `${r}\n`);
    insertEvent(db, n, { event: 'SessionStart', tool: null, worktree: worktreeId(r), cwd: r });
  }
  const pm = repoInfo(mine).repoId; const po = repoInfo(other).repoId;
  const own = await svc.rpc['snapshots.capture']({ worktreePath: mine }, CTX, agent(pm)) as { snapshot: string };
  const foreign = await svc.rpc['snapshots.capture']({ worktreePath: other }, CTX, agent(po)) as { snapshot: string };
  return { engine, svc, mine, other, pm, po, own: own.snapshot, foreign: foreign.snapshot };
}

test('snapshots.list (agent-read): only the caller project\'s rows; another project\'s repoId → not-found; no caller → not-found', async () => {
  const { svc, mine, pm, po, own } = await twoProjects();
  const rows = await svc.rpc['snapshots.list']({}, CTX, agent(pm)) as { id: string; repoId: string; worktreePath: string }[];
  assert.deepEqual(rows.map((r) => r.id), [own]);
  assert.ok(rows.every((r) => r.repoId === pm && r.worktreePath === mine), 'no foreign repo or path in the result');
  assert.ok(!JSON.stringify(rows).includes('svc-other'), 'no foreign path anywhere in the result');
  assert.equal(await codeOf(svc.rpc['snapshots.list']({ repoId: po }, CTX, agent(pm))), 'not-found');
  assert.equal(await codeOf(svc.rpc['snapshots.list']({}, CTX, agent(null))), 'not-found', 'no caller project');
  assert.equal(await codeOf(svc.rpc['snapshots.list']({}, CTX)), 'not-found', 'unwrapped call fails closed');
  assert.equal(JSON.parse(await handleLine(JSON.stringify({ v: 1, id: 1, method: 'snapshots.list', params: {} }), svc.rpc as never)).error.code,
    'not-found', 'through M3 handleLine without the wrapper');
});

test('snapshots.report (agent-read): own snapshot → report; another project\'s id → not-found (no existence oracle)', async () => {
  const { svc, pm, own, foreign } = await twoProjects();
  const rep = await svc.rpc['snapshots.report']({ id: own }, CTX, agent(pm)) as { v: number; snapshot: string };
  assert.equal(rep.snapshot, own);
  assert.equal(await codeOf(svc.rpc['snapshots.report']({ id: foreign }, CTX, agent(pm))), 'not-found');
  assert.equal(await codeOf(svc.rpc['snapshots.report']({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }, CTX, agent(pm))), 'not-found');
});

test('snapshots.capture (agent-write): proven caller only; own project and seen worktrees only; attributed to the derived identity, never the claim; never pins', async () => {
  const { engine, svc, mine, other, pm, po } = await twoProjects();
  const stranger = realpathSync.native(initRepo('svc-stranger'));     // a repo no agent session has used
  writeFileSync(join(mine, 'b.txt'), 'b\n');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: mine }, CTX, unproven(pm))), 'policy-denied');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: mine }, CTX)), 'policy-denied', 'unwrapped call fails closed');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: other }, CTX, agent(pm))), 'not-found', 'another project');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: stranger }, CTX, agent(repoInfo(stranger).repoId))), 'not-found', 'never seen');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: mine, worktreeId: 'b'.repeat(64) }, CTX, agent(pm))), 'not-found');
  const r = await svc.rpc['snapshots.capture']({ worktreePath: mine, session: { app: 'claude', sessionId: 'claimed' },
    pin: { reason: 'user', task: null } }, CTX, agent(pm, 's-bound')) as { snapshot: string; unchanged: boolean };
  assert.deepEqual(Object.keys(r).sort(), ['snapshot', 'unchanged']);
  const row = engine.catalog.get(r.snapshot)!;
  assert.deepEqual(row.session, { app: 'codex', sessionId: 's-bound' }, 'derived caller, not the claimed session');
  assert.equal(row.detail, 'by:codex');
  assert.deepEqual(row.pins, [], 'pin parameter ignored');
  assert.equal(engine.list({ repoId: po }).length, 1, 'other project untouched');
});

test('snapshots.sync (hub-internal): registered, refused policy-denied: not-enabled for every caller until the switch', async () => {
  const { engine, mine, pm } = await twoProjects();
  const off = createSnapshotService({ engine, db: engine.catalog.db });
  const params = { worktreePath: mine, worktreeId: worktreeId(mine), class: 'git-reset-hard' };
  for (const c of [agent(pm), unproven(pm), undefined]) {
    try { await off.rpc['snapshots.sync'](params, CTX, c); assert.fail('must refuse'); }
    catch (e) { assert.deepEqual([(e as { code: string }).code, (e as Error).message], ['policy-denied', 'not-enabled']); }
  }
  const res = JSON.parse(await handleLine(JSON.stringify({ v: 1, id: 1, method: 'snapshots.sync', params }), off.rpc as never));
  assert.equal(res.error.code, 'policy-denied', 'through M3 handleLine too');
  assert.equal(engine.list().filter((r) => r.trigger === 'risky-sync').length, 0);
});

test('snapshots.sync after the switch (riskySync): proven caller in its project; bound session; class recorded; quota and daily cap', async () => {
  let bytes = 0;
  const { engine } = makeEngine({ quotaRepoBytes: 1_000_000, quotaTotalBytes: 4_000_000, bytesOf: () => bytes });
  const db = engine.catalog.db;
  const svc = createSnapshotService({ engine, db, riskySync: true, syncPinsPerDay: 2 });
  const root = realpathSync.native(initRepo('svc-sync'));
  insertEvent(db, 1, { event: 'SessionStart', tool: null, worktree: worktreeId(root), cwd: root });
  const pm = repoInfo(root).repoId;
  const params = (n: number) => { writeFileSync(join(root, 'a.txt'), `v${n}\n`); return { worktreePath: root, worktreeId: worktreeId(root),
    session: { app: 'claude', sessionId: 'claimed' }, class: 'git-reset-hard' }; };
  assert.equal(await codeOf(svc.rpc['snapshots.sync'](params(0), CTX, unproven(pm))), 'policy-denied');
  const r1 = await svc.rpc['snapshots.sync'](params(1), CTX, agent(pm, 's-9')) as { snapshot: string };
  const row = engine.catalog.get(r1.snapshot)!;
  assert.deepEqual(row.session, { app: 'codex', sessionId: 's-9' });
  assert.equal(row.detail, 'risky:git-reset-hard');
  assert.deepEqual(row.pins.map((p) => p.reason), ['pre-risky-command']);
  assert.equal(await codeOf(svc.rpc['snapshots.sync']({ ...params(2), class: 'Bad Class' }, CTX, agent(pm))), 'bad-request');
  await svc.rpc['snapshots.sync'](params(3), CTX, agent(pm));
  assert.equal(await codeOf(svc.rpc['snapshots.sync'](params(4), CTX, agent(pm))), 'quota', 'daily cap of 2');
  const svc2 = createSnapshotService({ engine, db, riskySync: true, syncPinsPerDay: 100 });
  bytes = 1_000_000; engine.refreshUsage();
  assert.equal(await codeOf(svc2.rpc['snapshots.sync'](params(5), CTX, agent(pm))), 'quota', 'at 100 % quota');
});
