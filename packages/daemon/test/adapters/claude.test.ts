import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findCanaries } from '../../../fixtures/src/secrets.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { ClaudeAdapter } from '../../src/adapters/claude.ts';
import type { AdapterItem } from '../../src/adapters/record.ts';
import { claudeScenarios, writeClaudeStore } from './gen/claude-gen.ts';

const SEED = 4201;
function store() {
  const root = makeTempRoot('claude');
  const scenarios = claudeScenarios(SEED);
  writeClaudeStore(root, scenarios, SEED);
  return { root, scenarios, adapter: new ClaudeAdapter({ storeRoot: root }) };
}
async function all(a: ClaudeAdapter, id: string): Promise<AdapterItem[]> {
  return (await a.readItems(id, 0, 10_000)).items;
}

test('synthetic store: synthetic kind, normal mode, every scenario lists and reads its expected record kinds', async () => {
  const { adapter, scenarios } = store();
  assert.equal(adapter.storeKind, 'synthetic');
  assert.equal(adapter.mode, 'normal');
  const listed = (await adapter.listSessions(0)).map((s) => s.sessionId).sort();
  assert.deepEqual(listed, scenarios.map((s) => s.session.sessionId).sort());
  for (const sc of scenarios) {
    const items = await all(adapter, sc.session.sessionId);
    assert.deepEqual(items.map((i) => i.record.kind), sc.expect.kinds, sc.name);
    const meta = await adapter.sessionMeta(sc.session.sessionId);
    assert.deepEqual(meta.access, { allow: true, reason: 'synthetic-store' });
    assert.equal(meta.cwd, sc.session.lines.find((l) => typeof l.cwd === 'string')?.cwd ?? null, sc.name);
  }
});

test('basic: tool call command, exit code, edit path, output pointer; transient output only in memory', async () => {
  const { adapter, scenarios } = store();
  const items = await all(adapter, scenarios.find((s) => s.name === 'basic')!.session.sessionId);
  const call = items.find((i) => i.record.kind === 'tool_call')!.record;
  assert.equal(call.tool?.name, 'Bash');
  assert.equal(call.tool?.command, 'node --test');
  const res = items.find((i) => i.record.kind === 'tool_result')!;
  assert.equal(res.record.result?.exitCode, 0);
  assert.equal(res.record.result?.output?.ref.file, res.record.source.file);
  assert.equal(res.transient.toolOutput, 'tests 3 pass 3');
  assert.equal(items.find((i) => i.record.kind === 'file_edit')!.record.edit?.path.endsWith('/src/greet.ts'), true);
  for (const it of items) {
    assert.ok(it.record.resumeOffset > 0);
    assert.equal(it.record.source.file.startsWith('projects/'), true);
    assert.equal(typeof it.record.at, 'number');
  }
});

test('plans: ExitPlanMode and Write of a plans/*.md file become plan records with steps', async () => {
  const { adapter, scenarios } = store();
  const ex = (await all(adapter, scenarios.find((s) => s.name === 'plan-exitplan')!.session.sessionId)).find((i) => i.record.kind === 'plan')!.record;
  assert.equal(ex.plan?.format, 'claude-exitplan');
  assert.deepEqual(ex.plan?.steps.map((s) => s.status), ['pending', 'pending', 'completed']);
  const wr = (await all(adapter, scenarios.find((s) => s.name === 'plan-write')!.session.sessionId)).find((i) => i.record.kind === 'plan')!.record;
  assert.equal(wr.plan?.format, 'claude-write');
  assert.deepEqual(wr.plan?.steps.map((s) => s.text), ['first', 'second']);
});

test('thinking is dropped and counted; a canary inside thinking never appears in any record field', async () => {
  const { adapter, scenarios } = store();
  const id = scenarios.find((s) => s.name === 'thinking')!.session.sessionId;
  const batch = await adapter.readItems(id, 0, 100);
  assert.equal(batch.thinkingDropped, 1);
  assert.deepEqual(findCanaries(JSON.stringify(batch.items), SEED), []);
  assert.deepEqual(findCanaries(JSON.stringify((await adapter.readRecords(id, 0, 100)).records), SEED), []);
});

test('error exit, interrupted fields, sidechain flag, subagent summary, MCP, cwd change', async () => {
  const { adapter, scenarios } = store();
  const get = async (n: string) => all(adapter, scenarios.find((s) => s.name === n)!.session.sessionId);
  const err = (await get('error-exit')).find((i) => i.record.kind === 'tool_result')!.record.result!;
  assert.deepEqual([err.exitCode, err.isError, err.interrupted], [2, true, false]);
  const side = await get('sidechain');
  assert.deepEqual(side.map((i) => i.record.isSidechain), [false, false, true, true, false]);
  assert.equal(side.at(-1)!.record.text, 'summary of subagent work');
  assert.deepEqual((await get('mcp'))[0].record.tool?.mcp, { server: 'aihub', tool: 'get_task_state' });
  const cc = (await get('cwd-change')).find((i) => i.record.kind === 'cwd_change')!.record;
  assert.ok(cc.cwd?.endsWith('/lab-repo/sub'));
});

test('truncated tail is held back (not drift); unicode and a 1 MiB line read intact', async () => {
  const drift: unknown[] = [];
  const root = makeTempRoot('claude-tail');
  const scenarios = claudeScenarios(SEED);
  writeClaudeStore(root, scenarios, SEED);
  const adapter = new ClaudeAdapter({ storeRoot: root, onDrift: (d) => drift.push(d) });
  const t = await adapter.readItems(scenarios.find((s) => s.name === 'truncated-tail')!.session.sessionId, 0, 100);
  assert.equal(t.items.length, 2);
  assert.equal(t.drift.length, 0);
  const u = await all(adapter, scenarios.find((s) => s.name === 'unicode')!.session.sessionId);
  assert.equal(u[0].record.text, 'café vs café \u{1F600} 你好');
  const l = await all(adapter, scenarios.find((s) => s.name === 'long-line')!.session.sessionId);
  assert.equal(l[0].record.text?.length, 1024 * 1024);
  assert.deepEqual(drift, [], 'the standard scenarios raise no drift');
});

test('review fix: a deeply nested line (built at runtime) is skipped with a drift signal; reading continues past it', async () => {
  const { root, scenarios } = store();
  const signals: import('../../src/adapters/record.ts').DriftSignal[] = [];
  const adapter = new ClaudeAdapter({ storeRoot: root, onDrift: (s) => signals.push(s) });
  const id = scenarios.find((s) => s.name === 'basic')!.session.sessionId;
  const file = (await adapter.sessionMeta(id)).transcriptPath!;
  const before = (await all(adapter, id)).length;
  let deep: unknown = 1;
  for (let i = 0; i < 3000; i++) deep = { n: deep };
  const { appendFileSync } = await import('node:fs');
  appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'deep1', timestamp: '2026-11-01T10:00:00Z', message: { role: 'user', content: 'x' }, extra: deep }) + '\n');
  appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'after1', timestamp: '2026-11-01T10:00:01Z', message: { role: 'user', content: 'after the deep line' } }) + '\n');
  const batch = await adapter.readItems(id, 0, 10_000);
  assert.equal(batch.items.length, before + 1);
  assert.equal(batch.items[batch.items.length - 1].record.text, 'after the deep line');
  assert.ok(batch.drift.some((d) => d.kind === 'shape-too-complex'), JSON.stringify(batch.drift.map((d) => d.kind)));
  assert.ok(signals.some((d) => d.kind === 'shape-too-complex'));
});

test('review fix: a project dir that cannot be listed is skipped, not fatal', async () => {
  const { root, scenarios, adapter } = store();
  const { chmodSync, mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const bad = join(root, 'projects', '-zz-unreadable');
  mkdirSync(bad);
  chmodSync(bad, 0o000);
  try {
    assert.equal((await adapter.listSessions(0)).length, scenarios.length);
  } finally { chmodSync(bad, 0o700); }
});

test('review fix: a store dir named "..notes" is inside the store', async () => {
  const { storeRelative } = await import('../../src/adapters/store-fs.ts');
  assert.deepEqual(storeRelative('/s/root', '/s/root/..notes/a.jsonl'), ['..notes', 'a.jsonl']);
  assert.throws(() => storeRelative('/s/root', '/s/other/a.jsonl'));
  assert.throws(() => storeRelative('/s/root', '/s/root'));
});
