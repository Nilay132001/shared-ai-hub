// M8/M7 rows over the merged stores (synthetic ledger + attributions in a temp DB; M5 port stubbed to content).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AttributionStore } from '../../src/attribution/store.ts';
import { invoke } from '../../src/fn/invoke.ts';
import { explainChange, getPlan, recordDecisionFn, resolveItemFn, taskStatus, timeline } from '../../src/fn/views.ts';
import type { ViewDeps } from '../../src/fn/views.ts';
import type { TaskId } from '../../../core/src/types.ts';
import { clock, db as ledgerDb, R } from '../ledger/fixtures.ts';
import { agentPeer, conn, testDeps } from './stub-handlers.ts';

const T = '01JCTASK000000000000000001' as TaskId;
const W = 'a'.repeat(64);   // M7 parseAttribution needs a 64-hex worktree id (fixtures' W is not hex)
const msgOf = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as Error).message; } };

function setup(o: { tasks?: number; session?: string | null } = {}) {
  const t = ledgerDb();
  if ((o.tasks ?? 1) > 0) t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
  if ((o.tasks ?? 1) > 1) {
    // the store's unique index allows one active task per worktree; ambiguous-task is defence in depth, so fake a second
    const one = t.store.tasksOf(W)[0];
    const real = t.store.tasksOf.bind(t.store);
    t.store.tasksOf = (wt: string) => (wt === W ? [one, { ...one, id: '01JCTASK000000000000000002' as TaskId }] : real(wt));
  }
  const attributions = new AttributionStore(t.d);
  const vd: ViewDeps = { ledger: t.store, attributions, clock: clock(), storage: (text) => ({ text, tainted: false }),
    decide: () => ({ allow: 'content', releaseId: null, reason: 'open-project' }),
    redact: (s) => ({ text: s, count: 0 }),
    subject: () => ({ projectRoot: '/fake/A', store: 'synthetic', drift: false, isolation: 'not-restricted', worktree: null, branch: null }),
    worktreeIdOf: (p) => (p.startsWith('/fake/A') ? W : null) };
  const d = testDeps({ projectOf: (p) => (p.startsWith('/fake/A') ? R : p.startsWith('/fake/B') ? 'b'.repeat(64) : null),
    sessionOf: () => (o.session === undefined ? 'c-1' : o.session) });
  Object.assign(d.handlers, { get_plan: getPlan(vd), task_status: taskStatus(vd), record_decision: recordDecisionFn(vd),
    resolve_item: resolveItemFn(vd), explain_change: explainChange(vd), timeline: timeline(vd) });
  return { t, d, attributions };
}
const CODEX = conn(agentPeer('codex', '/fake/A/w'));
const call = (d: ReturnType<typeof testDeps>, fn: string, input: unknown) => invoke(fn, { input }, CODEX, d);

test('record_decision writes a declared item for the bound session; get_plan and task_status read the active task', async () => {
  const s = setup();
  const env = await call(s.d, 'record_decision', { text: 'use sqlite' });
  const data = env.data as { itemId: string; task: string; provenance: string };
  assert.deepEqual([data.task, data.provenance], [T, 'declared']);
  const it = s.t.store.getItem(data.itemId)!;
  assert.deepEqual([it.kind, (it.body as { text: string }).text, (it.body as { by: { app: string; sessionId: string } }).by.sessionId], ['decision', 'use sqlite', 'c-1']);
  const plan = (await call(s.d, 'get_plan', {})).data as { task: { id: string }; plan: unknown };
  assert.deepEqual([plan.task.id, plan.plan], [T, null]);
  const st = (await call(s.d, 'task_status', {})).data as { counts: Record<string, number>; items: unknown[] };
  assert.deepEqual([st.items, st.counts], [[], { done: 0, probablyDone: 0, uncertain: 0, remaining: 0 }]);
  s.t.done();
});

test('task resolution: none → no-task, two active → ambiguous-task, unknown taskId → not-found: task, other worktree → not-found', async () => {
  const none = setup({ tasks: 0 });
  assert.equal(await msgOf(call(none.d, 'get_plan', {})), 'no-task');
  const two = setup({ tasks: 2 });
  assert.equal(await msgOf(call(two.d, 'task_status', {})), 'ambiguous-task');
  const one = setup();
  assert.equal(await msgOf(call(one.d, 'get_plan', { taskId: '01JCTASK000000000000000009' })), 'not-found: task');
  assert.equal(await msgOf(call(one.d, 'get_plan', { worktree: '/fake/B/w' })), 'not-found');
  for (const x of [none, two, one]) x.t.done();
});

test('resolve_item: no bound session, a non-work-item and an item of another repo are all not-found', async () => {
  const s = setup();
  const dec = (await call(s.d, 'record_decision', { text: 'x' })).data as { itemId: string };
  assert.equal(await msgOf(call(s.d, 'resolve_item', { itemId: dec.itemId, resolution: 'deferred' })), 'not-found');   // not-a-work-item
  assert.equal(await msgOf(call(s.d, 'resolve_item', { itemId: '01JCZZZZZZZZZZZZZZZZZZZZZZ', resolution: 'deferred' })), 'not-found');
  const unbound = setup({ session: null });
  assert.equal(await msgOf(call(unbound.d, 'record_decision', { text: 'x' })), 'not-found');                     // policy-denied, hidden
  assert.equal(unbound.d.audit.records.at(-1)!.kind, 'denied');
  s.t.done(); unbound.t.done();
});

test('explain_change and timeline: metadata only, newest first, cursor paging, nullable app/session', async () => {
  const s = setup();
  const att = (id: string, at: number, path: string) => s.attributions.insert({ v: 1, id, worktree: W, path, at, change: 'modified',
    contentSha256: null, blob: null, source: { kind: 'unknown' }, confidence: 'none', candidates: [], evidence: [], revertOf: null, conflict: null } as never);
  att('01JCATT0000000000000000001', 10, 'src/a.ts');
  att('01JCATT0000000000000000002', 20, 'src/a.ts');
  att('01JCATT0000000000000000003', 30, 'src/b.ts');
  const ex = (await call(s.d, 'explain_change', { path: 'src/a.ts', limit: 1 })).data as { truncated: boolean; changes: { at: number; diff: null; decision: string }[] };
  assert.deepEqual([ex.truncated, ex.changes.map((c) => [c.at, c.diff, c.decision])], [true, [[20, null, 'metadata-only']]]);
  const p1 = (await call(s.d, 'timeline', { limit: 2 })).data as { nextCursor: string | null; entries: { at: number; app: null; summary: null }[] };
  assert.deepEqual([p1.entries.map((e) => e.at), p1.nextCursor, p1.entries[0].app, p1.entries[0].summary], [[10, 20], '20', null, null]);
  const p2 = (await call(s.d, 'timeline', { limit: 2, cursor: p1.nextCursor })).data as { nextCursor: string | null; entries: { at: number }[] };
  assert.deepEqual([p2.entries.map((e) => e.at), p2.nextCursor], [[30], null]);
  s.t.done();
});
