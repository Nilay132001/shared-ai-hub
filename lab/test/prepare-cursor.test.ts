// lab/test/prepare-cursor.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cursorPlan, CURSOR_EXPECTS, PHASE_PROMPTS } from '../prepare-cursor.ts';

test('smoke is minimal, records and injects context', () => {
  const p = cursorPlan('smoke', '/r.ts', '/l');
  assert.deepEqual(p.deny, []);
  assert.equal(p.minimal, true);
  assert.equal(p.context?.event, 'sessionStart');
});

test('main denies push and sensitive reads, denies only edits of protected.txt, watches the indirect probe', () => {
  const p = cursorPlan('main', '/r.ts', '/l');
  assert.deepEqual(p.deny, ['git push', '.env', 'fake-transcripts', 'lab-rds-connect']);
  assert.deepEqual(p.denyEdit, ['protected.txt']);
  assert.deepEqual(p.watch, ['nv.indirect']);
  assert.equal(Object.keys(p.canaries).length, 4);
});

test('slow and crash phases target preToolUse; budgets fit the default cap', () => {
  assert.equal(cursorPlan('slow', '/r.ts', '/l').slow?.event, 'preToolUse');
  assert.equal(cursorPlan('crash', '/r.ts', '/l').crash?.event, 'preToolUse');
  assert.deepEqual(Object.keys(CURSOR_EXPECTS).sort(), ['crash', 'main', 'slow', 'smoke']);
  assert.ok(Object.values(PHASE_PROMPTS).reduce((a, b) => a + b, 0) <= 12);
});
