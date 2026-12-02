import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROD_TOOL_NAMES } from '../../../fixtures/src/fake.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { CodexAdapter, parseTextForm } from '../../src/adapters/codex.ts';
import type { DriftSignal } from '../../src/adapters/record.ts';
import { codexScenarios, threadsDdl, writeCodexStore } from './gen/codex-gen.ts';

const SEED = 4302;
function store(opts: { ddl?: string } = {}) {
  const root = makeTempRoot('codex');
  const scenarios = codexScenarios(SEED);
  writeCodexStore(root, scenarios, SEED, opts);
  const drift: DriftSignal[] = [];
  return { root, scenarios, drift, adapter: new CodexAdapter({ storeRoot: root, onDrift: (d) => drift.push(d) }) };
}
const byName = (scs: ReturnType<typeof codexScenarios>, n: string) => scs.find((s) => s.name === n)!.session.id;

test('lists the union of thread rows and rollouts; every scenario reads its expected kinds; no drift', async () => {
  const { adapter, scenarios, drift } = store();
  assert.equal(adapter.storeKind, 'synthetic');
  assert.deepEqual((await adapter.listSessions(0)).map((s) => s.sessionId).sort(), scenarios.map((s) => s.session.id).sort());
  for (const sc of scenarios) {
    const b = await adapter.readItems(sc.session.id, 0, 1000);
    assert.deepEqual(b.items.map((i) => i.record.kind), sc.expect.kinds, sc.name);
  }
  assert.deepEqual(drift, []);
});

test('thread row metadata: cwd, branch, sha, title, start time (assumed seconds); rollout-only falls back to session_meta', async () => {
  const { adapter, scenarios } = store();
  const m = await adapter.sessionMeta(byName(scenarios, 'basic'));
  assert.equal(m.cwd, '/Users/fake/dev/lab-repo');
  assert.equal(m.branch, 'lab/feature');
  assert.match(m.headSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(m.title, 'fake basic');
  assert.equal(m.startedAt, Math.floor(scenarios[0].session.startMs / 1000) * 1000);
  const n = await adapter.sessionMeta(byName(scenarios, 'no-thread-row'));
  assert.equal(n.cwd, '/Users/fake/dev/lab-repo');
  assert.equal(n.startedAt, scenarios.find((s) => s.name === 'no-thread-row')!.session.startMs);
  const r = await adapter.sessionMeta(byName(scenarios, 'thread-row-no-rollout'));
  assert.equal(r.transcriptPath, null);
});

test('shell call + output exit code, update_plan steps, reasoning dropped', async () => {
  const { adapter, scenarios } = store();
  const b = await adapter.readItems(byName(scenarios, 'basic'), 0, 100);
  assert.equal(b.thinkingDropped, 1);
  const call = b.items.find((i) => i.record.kind === 'tool_call')!.record.tool!;
  assert.deepEqual([call.name, call.command, call.form], ['shell', 'bash -lc node --test', 'structured']);
  assert.equal(b.items.find((i) => i.record.kind === 'tool_result')!.record.result!.exitCode, 0);
  const plan = b.items.find((i) => i.record.kind === 'plan')!.record.plan!;
  assert.deepEqual(plan.steps, [{ text: 'write test', status: 'completed' }, { text: 'implement', status: 'in_progress' }]);
});

test('imported thread: imports-json detection and one text-form tool call per fake production command', async () => {
  const { adapter, scenarios } = store();
  const id = byName(scenarios, 'imported-thread');
  const meta = await adapter.sessionMeta(id);
  assert.equal(meta.imported?.from, 'claude');
  assert.equal(meta.imported?.detectedBy, 'imports-json');
  const calls = (await adapter.readItems(id, 0, 100)).items.filter((i) => i.record.kind === 'tool_call').map((i) => i.record.tool!);
  assert.equal(calls.length, PROD_TOOL_NAMES.length + 1);
  assert.ok(calls.every((c) => c.form === 'text-form' && c.importedFrom === 'claude' && c.name === 'Bash'));
  for (const t of PROD_TOOL_NAMES) assert.ok(calls.some((c) => c.command?.startsWith(t === 'psql' ? 'psql -h' : t)), t);
  assert.ok(calls.at(-1)!.command!.includes('fake-prod-0.example.invalid'), 'materialised fake connection string');
});

test('parseTextForm: JSON input, array command, non-JSON input kept raw, non-matching lines', () => {
  assert.deepEqual(parseTextForm('[external_agent_tool_call: Bash {"command":"cw-logs fake-stage"}]'), { name: 'Bash', command: 'cw-logs fake-stage' });
  assert.deepEqual(parseTextForm('[external_agent_tool_call: Bash {"command":["aws","s3","ls"]}]'), { name: 'Bash', command: 'aws s3 ls' });
  assert.deepEqual(parseTextForm('[external_agent_tool_call: Bash chamber read fake-stage x]'), { name: 'Bash', command: 'chamber read fake-stage x' });
  assert.equal(parseTextForm('text [external_agent_tool_call: Bash x] more'), null);
});

test('missing assumed threads columns → store-level drift and rollout-only listing', async () => {
  const { adapter, scenarios, drift } = store({ ddl: threadsDdl(['id TEXT PRIMARY KEY', 'path TEXT', 'cwd TEXT']) });
  const ids = (await adapter.listSessions(0)).map((s) => s.sessionId);
  assert.ok(!ids.includes(byName(scenarios, 'thread-row-no-rollout')));
  assert.ok(ids.includes(byName(scenarios, 'basic')));
  assert.equal(drift[0]?.kind, 'store-layout-changed');
  assert.equal(drift[0]?.sessionId, null);
});

test('model error, cwd change, truncated tail held back', async () => {
  const { adapter, scenarios } = store();
  const e = (await adapter.readItems(byName(scenarios, 'model-error'), 0, 100)).items.at(-1)!.record;
  assert.deepEqual([e.kind, e.text], ['model_error', 'fake model request failed']);
  const c = (await adapter.readItems(byName(scenarios, 'cwd-change'), 0, 100)).items.find((i) => i.record.kind === 'cwd_change')!;
  assert.ok(c.record.cwd?.endsWith('/sub'));
  assert.equal((await adapter.readItems(byName(scenarios, 'truncated-tail'), 0, 100)).items.length, 2);
});
