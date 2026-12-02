import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { CursorAdapter } from '../../src/adapters/cursor.ts';
import { AdapterError } from '../../src/adapters/record.ts';
import { cursorScenarios, writeCursorStore } from './gen/cursor-gen.ts';

const SEED = 4403;
function store() {
  const root = makeTempRoot('cursor');
  const scenarios = cursorScenarios(SEED);
  writeCursorStore(root, scenarios, SEED);
  return { root, scenarios, adapter: new CursorAdapter({ storeRoot: root }) };
}

test('every scenario lists and reads its expected kinds; no timestamps → readRecords falls back to file mtime', async () => {
  const { adapter, scenarios } = store();
  assert.equal(adapter.storeKind, 'synthetic');
  assert.deepEqual((await adapter.listSessions(0)).map((s) => s.sessionId).sort(), scenarios.map((s) => s.session.id).sort());
  for (const sc of scenarios) {
    const b = await adapter.readItems(sc.session.id, 0, 100);
    assert.deepEqual(b.items.map((i) => i.record.kind), sc.expect.kinds, sc.name);
    assert.ok(b.items.every((i) => i.record.at === null && i.record.result === null), 'no time, no tool results (spec §3)');
    const recs = (await adapter.readRecords(sc.session.id, 0, 100)).records;
    assert.ok(recs.every((r) => typeof r.at === 'number' && r.at > 0));
  }
});

test('shell command and edit path; cwd only from a recorded source (never from the project-dir name); unknown role → unknown, no text', async () => {
  const fake = store();
  const basic = fake.scenarios[0].session;
  assert.equal((await fake.adapter.sessionMeta(basic.id)).cwd, null, 'no recorded cwd → null, never guessed from the dir name');
  const items = (await fake.adapter.readItems(basic.id, 0, 100)).items;
  assert.equal(items.find((i) => i.record.kind === 'tool_call')!.record.tool?.command, 'node --test');
  assert.ok(items.find((i) => i.record.kind === 'file_edit')!.record.edit?.path.endsWith('/src/a.ts'));
  const withCwd = new CursorAdapter({ storeRoot: fake.root, recordedCwd: (app, id) => (app === 'cursor' && id === basic.id ? basic.cwd : null) });
  assert.equal((await withCwd.sessionMeta(basic.id)).cwd, basic.cwd);
  appendFileSync(join(fake.root, basic.rel()), JSON.stringify({ role: 'system', message: { content: 'not a known role' } }) + '\n');
  const last = (await fake.adapter.readItems(basic.id, 0, 100)).items.at(-1)!.record;
  assert.deepEqual([last.kind, last.text], ['unknown', null]);
});

test('terminals: commands and exit codes; plans: steps', async () => {
  const { adapter } = store();
  const terms = await adapter.listTerminals();
  assert.equal(terms.length, 2);
  assert.deepEqual((await adapter.readTerminal(terms[0])).commands, [{ command: 'node --test', exitCode: 0 }, { command: 'npm run lint', exitCode: 1 }]);
  await assert.rejects(adapter.readTerminal('projects/../x/terminals/1.txt'));
  assert.deepEqual(await adapter.listPlans(), ['plans/fake-feature.plan.md']);
  assert.deepEqual((await adapter.readPlan('plans/fake-feature.plan.md')).steps.map((s) => s.status), ['completed', 'pending', 'pending']);
  await assert.rejects(adapter.readPlan('plans/../x.plan.md'));
});

test('symlinks inside the store are refused (terminal, plan, transcript dir) with an AdapterError', async () => {
  const { root, adapter, scenarios } = store();
  const outside = makeTempRoot('outside');
  writeFileSync(join(outside, 'secret.txt'), '$ cat outside\nexit code: 0\n');
  const termDir = join(root, 'projects', scenarios[0].session.rel().split('/')[1], 'terminals');
  symlinkSync(join(outside, 'secret.txt'), join(termDir, 'evil.txt'));
  symlinkSync(join(outside, 'secret.txt'), join(root, 'plans', 'evil.plan.md'));
  const io = (e: unknown) => e instanceof AdapterError && e.code === 'io-error' && e.reason === 'symlink';
  assert.ok(!(await adapter.listTerminals()).some((t) => t.endsWith('evil.txt')), 'a symlink is not listed');
  await assert.rejects(adapter.readTerminal(`projects/${scenarios[0].session.rel().split('/')[1]}/terminals/evil.txt`), io);
  assert.ok(!(await adapter.listPlans()).includes('plans/evil.plan.md'));
  await assert.rejects(adapter.readPlan('plans/evil.plan.md'), io);
  const linkedProject = join(root, 'projects', 'linked-project');
  symlinkSync(join(root, 'projects', scenarios[0].session.rel().split('/')[1]), linkedProject);
  assert.equal((await adapter.listSessions(0)).length, scenarios.length, 'a symlinked project dir is not walked');
});
