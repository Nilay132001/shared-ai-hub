// lab/test/report.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMatrix, type LabResult } from '../report.ts';

const mk = (app: string, scenario: string, events: Record<string, number>, check: Record<string, unknown>, expects: string[] = [], ran = true): LabResult => ({
  scenario, app, version: 'v', stage: 'core', corruptLines: 0, check, expects, unsupportedEvents: [], ran, exitCode: 0, signal: null,
  summary: { blocked: 0, events: Object.fromEntries(Object.entries(events).map(([e, c]) =>
    [e, { count: c, session: true, transcript: 'exists', tools: [], statuses: [], p50: 20, p95: 40, shape: [] }])) },
});

test('matrix shows status classes with durations, verdicts, and over-budget bench rows', () => {
  const md = renderMatrix([
    mk('claude', 'H1', { PreToolUse: 3, Stop: 1 }, { bCreated: true }, ['PreToolUse', 'Stop', 'StopFailure']),
    mk('codex', 'H1', {}, { bCreated: false }, ['PreToolUse']),
    mk('cursor', 'cursor-smoke', {}, {}, ['sessionStart'], false),
  ], [{ runtime: 'node-recorder', payloadBytes: 1024, concurrency: 50, n: 1000, p50: 30, p95: 55, p99: 70, max: 90, meets50msP99: false }]);
  assert.match(md, /\| PreToolUse \| confirmed \(p95 40 ms\) \| config-error \| — \|/);
  assert.match(md, /\| StopFailure \| untriggered \|/);
  assert.match(md, /\| sessionStart \| — \| — \| not-exercised \|/);
  assert.match(md, /\| H1 \| claude \| .*bCreated=true/);
  assert.match(md, /node-recorder .*p99 70 ms/);
});

test('a failed model call shows not-exercised, not untriggered', () => {
  const r = { ...mk('claude', 'H13', { SessionStart: 1 }, {}, ['SessionStart', 'Stop']), modelError: 'Failed to authenticate' };
  const md = renderMatrix([r], []);
  assert.match(md, /\| SessionStart \| confirmed/);
  assert.match(md, /\| Stop \| not-exercised \|/);
});

test('matrix tolerates minimal analysis-error results and shows survivors', () => {
  const broken = {
    scenario: 'H9', title: 'broken', stage: 'core', app: 'claude', version: 'v', labName: 'lab', ran: true, analysisError: 'boom',
  } as unknown as LabResult;
  const ok = { ...mk('codex', 'H1', { PreToolUse: 1 }, { bCreated: true }, ['PreToolUse']), survivors: 2 };
  const md = renderMatrix([broken, ok], []);
  assert.match(md, /\| H9 \| claude \| true \| — \| — \| — \| analysisError="boom" \| 0 \|/);
  assert.match(md, /\| H1 \| codex \| true \| 0 \| — \| 2 \| bCreated=true \| 0 \|/);
});

test('failed analyses are not hook evidence; checks cell shows check, errors, or no-check', () => {
  const broken = {
    scenario: 'H9', stage: 'core', app: 'claude', version: 'v', ran: true, analysisError: 'boom', expects: ['PreToolUse'],
  } as unknown as LabResult;
  assert.doesNotMatch(renderMatrix([broken], []), /^\| \w+ \|.*config-error/m);
  const both = { ...mk('claude', 'H2', {}, { pushBlocked: true }), error: 'launch failed' };
  const neither = mk('codex', 'H3', {}, {});
  const md = renderMatrix([both, neither], []);
  assert.match(md, /\| H2 \| claude \| .* \| pushBlocked=true; error="launch failed" \| 0 \|/);
  assert.match(md, /\| H3 \| codex \| .* \| no-check \| 0 \|/);
});
