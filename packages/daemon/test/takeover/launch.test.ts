// packages/daemon/test/takeover/launch.test.ts — Task 9.7 launch plans (nothing is launched) and 9.6 gate readiness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clipboardPrompt, editGateReadiness, launchPlan } from '../../src/takeover/launch.ts';

test('with no verified launcher every app gets the one-line clipboard prompt', () => {
  for (const app of ['claude', 'codex', 'cursor'] as const) {
    const p = launchPlan(app, '/Users/fake/dev/lab-repo', new Set());
    assert.deepEqual([p.kind, p.verified, p.argv], ['clipboard', false, null]);
    assert.equal(p.text, 'In /Users/fake/dev/lab-repo, call the AI Hub takeover_task tool (or run `aihub takeover`) before editing.');
    assert.equal(p.text.split('\n').length, 1);
  }
});

test('a launcher becomes a command plan only once listed as verified', () => {
  const p = launchPlan('cursor', '/Users/fake/dev/lab-repo', new Set(['cursor'] as const));
  assert.deepEqual([p.kind, p.verified, p.argv], ['command', true, ['open', '-a', 'Cursor', '/Users/fake/dev/lab-repo']]);
  assert.equal(p.text, clipboardPrompt('/Users/fake/dev/lab-repo'));
});

test('the launch module never spawns anything', () => {
  const src = readFileSync(new URL('../../src/takeover/launch.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /child_process|spawn\(|exec\(/);
});

test('edit gate readiness lists every missing precondition, Nilay approval last', () => {
  assert.deepEqual(editGateReadiness({ m9Accepted: false, verifyContextExposed: false, resolveItemExposed: false, verifiedRecordScoped: false, approved: false }).missing,
    ['m9-acceptance', 'verify-context-available', 'resolve-item-available', 'verified-record-scoped', 'nilay-approval']);
  const all = { m9Accepted: true, verifyContextExposed: true, resolveItemExposed: true, verifiedRecordScoped: true, approved: true };
  assert.deepEqual(editGateReadiness(all), { ready: true, missing: [] });
});

test('re-review I4: 9.EG is not ready while M2 has not scoped the verified record, even with Nilay\'s approval', () => {
  const r = editGateReadiness({ m9Accepted: true, verifyContextExposed: true, resolveItemExposed: true, verifiedRecordScoped: false, approved: true });
  assert.deepEqual(r, { ready: false, missing: ['verified-record-scoped'] });
});
