import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reserveRun } from '../lib/budget.ts';

const budgetFile = () => join(mkdtempSync(join(tmpdir(), 'b-')), 'budget.json');

test('cap is fixed at the first reservation, per app, and persisted', () => {
  const f = budgetFile();
  assert.equal(reserveRun(f, 'claude', 'H13', { maxRuns: 2 }), 1);
  assert.equal(reserveRun(f, 'claude', 'H1', { maxRuns: 2 }), 2);
  assert.throws(() => reserveRun(f, 'claude', 'H2', { maxRuns: 2 }), /budget reached/);
  assert.throws(() => reserveRun(f, 'claude', 'H2', { maxRuns: 5 }), /raise-budget/);
  assert.equal(reserveRun(f, 'codex', 'H13', { maxRuns: 2 }), 1);
  assert.equal(existsSync(f + '.lock'), false);
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).runs.length, 3);
});

test('an explicit raise is recorded', () => {
  const f = budgetFile();
  reserveRun(f, 'claude', 'H13', { maxRuns: 1 });
  assert.equal(reserveRun(f, 'claude', 'H1', { maxRuns: 1, raiseTo: 2 }), 2);
  const b = JSON.parse(readFileSync(f, 'utf8'));
  assert.equal(b.caps.claude, 2);
  assert.equal(b.raises.length, 1);
  assert.equal(b.raises[0].app, 'claude');
});

test('caps are per app: a raise for one app does not raise another', () => {
  const f = budgetFile();
  reserveRun(f, 'claude', 'H13', { maxRuns: 1 });
  reserveRun(f, 'codex', 'H13', { maxRuns: 1 });
  reserveRun(f, 'claude', 'H1', { maxRuns: 1, raiseTo: 2 });
  assert.throws(() => reserveRun(f, 'codex', 'H1', { maxRuns: 1 }), /budget reached for codex/);
  const b = JSON.parse(readFileSync(f, 'utf8'));
  assert.deepEqual(b.caps, { claude: 2, codex: 1 });
});

test('a malformed budget file fails closed and is left untouched', () => {
  for (const bad of ['{not json', '{}', '{"caps":{"claude":0},"raises":[],"runs":[]}', '{"caps":{"claude":2},"raises":[],"runs":"x"}']) {
    const f = budgetFile();
    writeFileSync(f, bad);
    assert.throws(() => reserveRun(f, 'claude', 'H1', { maxRuns: 2 }), /malformed|not valid JSON/);
    assert.equal(readFileSync(f, 'utf8'), bad);
    assert.equal(existsSync(f + '.lock'), false);
  }
});

test('a held lock is reported, not broken', () => {
  const f = budgetFile();
  writeFileSync(f + '.lock', 'held');
  assert.throws(() => reserveRun(f, 'claude', 'H1', { maxRuns: 2 }), /locked/);
  assert.equal(existsSync(f + '.lock'), true);
});
