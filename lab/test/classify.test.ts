import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyHooks, diagnoseHooks, type RunEvidence } from '../lib/classify.ts';

const run = (events: Record<string, number>, expects: string[], unsupported: string[] = [], session = true): RunEvidence => ({
  scenario: 'H1', expects, unsupported, ran: true,
  events: Object.fromEntries(Object.entries(events).map(([e, c]) => [e, { count: c, session }])),
});

test('diagnoseHooks names unknown events with word boundaries', () => {
  const lines = ['error: unknown variant `Interrupt`, expected one of …', 'Stop hook ran fine', 'invalid hook event StopFailure'];
  assert.deepEqual(diagnoseHooks(lines, ['Interrupt', 'Stop', 'StopFailure']), ['Interrupt', 'StopFailure']);
});

test('unsupported is reported even when nothing fired; the rest is config-error', () => {
  const c = classifyHooks(['PreToolUse', 'Interrupt'], [run({}, ['PreToolUse'], ['Interrupt'])]);
  assert.equal(c.Interrupt.status, 'unsupported');
  assert.equal(c.PreToolUse.status, 'config-error');
});

test('an event that fired is never unsupported, even if a diagnostic names it', () => {
  const c = classifyHooks(['Stop'], [run({ Stop: 1 }, ['Stop'], ['Stop'])]);
  assert.equal(c.Stop.status, 'confirmed');
  assert.match(c.Stop.reason, /conflict/);
});

test('confirmed, missing fields, untriggered, not exercised', () => {
  const c = classifyHooks(['PreToolUse', 'Stop', 'StopFailure', 'PreCompact'], [
    run({ PreToolUse: 2 }, ['PreToolUse', 'StopFailure']),
    run({ Stop: 1 }, ['Stop'], [], false),
  ]);
  assert.equal(c.PreToolUse.status, 'confirmed');
  assert.equal(c.Stop.status, 'confirmed-missing-fields');
  assert.equal(c.StopFailure.status, 'untriggered');
  assert.equal(c.PreCompact.status, 'not-exercised');
});

test('expected only in a run where nothing fired is not untriggered', () => {
  const c = classifyHooks(['PreToolUse', 'StopFailure'], [run({ PreToolUse: 1 }, ['PreToolUse']), run({}, ['StopFailure'])]);
  assert.equal(c.StopFailure.status, 'not-exercised');
});

test('runs that never launched are ignored', () => {
  const c = classifyHooks(['PreToolUse'], [{ ...run({}, ['PreToolUse']), ran: false }]);
  assert.equal(c.PreToolUse.status, 'not-exercised');
});
