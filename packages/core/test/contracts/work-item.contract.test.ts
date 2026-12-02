// packages/core/test/contracts/work-item.contract.test.ts — M8 Task 8.5: the full evidence matrix (4 608 rows).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyWorkItem } from '../../src/contracts/work-item.ts';
import type { WorkItemEvidence } from '../../src/contracts/work-item.ts';

const base: WorkItemEvidence = { anyRecord: true, toolResult: 'success', filesMatchIntended: 'yes', filesEvidence: 'exact', commandExitCode: 'n/a',
  testExitCode: 0, commitContainsChange: false, risky: false, riskyEffectKnown: false, declaredComplete: false };

test('named rows (spec §6.2)', () => {
  const rows: [string, Partial<WorkItemEvidence>, string][] = [
    ['nothing recorded', { anyRecord: false }, 'remaining'],
    ['tool call without result', { toolResult: 'missing' }, 'uncertain'],
    ['command without exit code', { commandExitCode: null }, 'uncertain'],
    ['file differs from intended', { filesMatchIntended: 'no' }, 'uncertain'],
    ['risky with unknown effect', { risky: true, riskyEffectKnown: false }, 'uncertain'],
    ['risky with known effect, verified', { risky: true, riskyEffectKnown: true }, 'done'],
    ['success + files + test 0', {}, 'done'],
    ['success + files + commit', { testExitCode: null, commitContainsChange: true }, 'done'],
    ['success + files, test failed', { testExitCode: 1 }, 'probably-done'],
    ['success + files, nothing verified', { testExitCode: null }, 'probably-done'],
    ['edit present, no tool result recorded (n/a)', { toolResult: 'n/a', testExitCode: null }, 'probably-done'],
    ['declared complete, files unknown (a claim only)', { toolResult: 'n/a', filesMatchIntended: 'unknown', testExitCode: null, declaredComplete: true }, 'uncertain'],
    ['window evidence never confirms', { filesEvidence: 'window' }, 'probably-done'],
    ['no tie between change and call', { filesEvidence: 'none' }, 'probably-done'],
    ['files unknown, not declared', { filesMatchIntended: 'unknown', testExitCode: null }, 'uncertain'],
    ['tool error', { toolResult: 'error' }, 'uncertain'],
    ['shell exit 2', { commandExitCode: 2 }, 'uncertain'],
    ['declared complete but files differ', { filesMatchIntended: 'no', declaredComplete: true }, 'uncertain'],
  ];
  for (const [name, e, want] of rows) assert.equal(classifyWorkItem({ ...base, ...e }).state, want, name);
  assert.ok(classifyWorkItem({ ...base, testExitCode: 1 }).because.includes('test-failed'));
});

test('matrix: invariants hold for every combination (13 824 rows)', () => {
  let n = 0, done = 0;
  for (const anyRecord of [false, true])
  for (const toolResult of ['success', 'error', 'missing', 'n/a'] as const)
  for (const filesMatchIntended of ['yes', 'no', 'unknown'] as const)
  for (const filesEvidence of ['exact', 'window', 'none'] as const)
  for (const commandExitCode of ['n/a', null, 0, 1] as const)
  for (const testExitCode of [null, 0, 1])
  for (const commitContainsChange of [false, true])
  for (const risky of [false, true])
  for (const riskyEffectKnown of [false, true])
  for (const declaredComplete of [false, true]) {
    const e: WorkItemEvidence = { anyRecord, toolResult, filesMatchIntended, filesEvidence, commandExitCode, testExitCode, commitContainsChange, risky, riskyEffectKnown, declaredComplete };
    const { state, because } = classifyWorkItem(e);
    n++;
    assert.ok(because.length > 0);
    assert.equal(state === 'remaining', !anyRecord);
    if (state === 'done') {
      done++;
      assert.ok(toolResult === 'success' && filesMatchIntended === 'yes' && filesEvidence === 'exact' && (testExitCode === 0 || commitContainsChange));
    }
    const rule2 = toolResult === 'missing' || toolResult === 'error' || commandExitCode === null || commandExitCode === 1
      || filesMatchIntended === 'no' || (risky && !riskyEffectKnown);
    if (anyRecord && rule2) assert.equal(state, 'uncertain');
    if (state === 'probably-done') assert.equal(filesMatchIntended, 'yes');     // a declaration alone never reaches it
  }
  assert.equal(n, 13_824);
  assert.ok(done > 0);
});
