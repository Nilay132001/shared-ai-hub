// packages/daemon/test/takeover/interruption.test.ts — Task 9.2 against synthetic spool timelines shaped like the M0
// lab results (H6 connection cut, H5a SIGTERM, H5b SIGKILL) for Claude and Codex. No model calls; no real transcripts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifySession, DEFAULT_INTERRUPTION_CONFIG, type SpoolEventView } from '../../src/takeover/interruption.ts';
import type { App } from '../../../core/src/types.ts';

const T0 = 1_700_000_000_000;
let n = 0;
function ev(app: App, event: string, dt: number, extra: Partial<SpoolEventView> = {}): SpoolEventView {
  n++;
  return { id: `e${n}`, at: T0 + dt, app, sessionId: 's-1', event, tool: null, decision: 'allow', shape: [], flags: [], ...extra };
}
const modelErr = (dt: number) => ev('codex', 'PostModelRequest', dt, { shape: ['error:string', 'status:string', 'token_usage:null'] });
const modelOk = (dt: number) => ev('codex', 'PostModelRequest', dt, { shape: ['error:null', 'status:string', 'token_usage.input_tokens:number'] });
const MIN = 60_000;

test('Claude normal session: Stop then SessionEnd → ended', () => {
  const es = [ev('claude', 'SessionStart', 0), ev('claude', 'UserPromptSubmit', 1), ev('claude', 'PreToolUse', 2, { tool: 'Edit' }),
    ev('claude', 'PostToolUse', 3, { tool: 'Edit' }), ev('claude', 'Stop', 4), ev('claude', 'SessionEnd', 5)];
  const v = classifySession('claude', es, null, T0 + 10);
  assert.deepEqual([v.lifecycle, v.interrupt, v.turnOpen], ['ended', null, false]);
});

test('Claude H6 connection cut: SessionEnd without Stop → interrupted (StopFailure is not used)', () => {
  const es = [ev('claude', 'SessionStart', 0), ev('claude', 'UserPromptSubmit', 1), ev('claude', 'SessionEnd', 2_000)];
  const v = classifySession('claude', es, null, T0 + 3_000);
  assert.deepEqual([v.lifecycle, v.interrupt], ['interrupted', 'claude-session-end-without-stop']);
  assert.ok(v.evidence.some((e) => e.startsWith('SessionEnd')));
  const withStopFailure = [...es.slice(0, 2), ev('claude', 'StopFailure', 1_500), es[2]];
  assert.equal(classifySession('claude', withStopFailure, null, T0 + 3_000).interrupt, 'claude-session-end-without-stop');
});

test('Claude H5a SIGTERM mid-command: SessionEnd after PreToolUse with no Stop → interrupted', () => {
  const es = [ev('claude', 'UserPromptSubmit', 0), ev('claude', 'PreToolUse', 10, { tool: 'Bash' }), ev('claude', 'SessionEnd', 20)];
  assert.equal(classifySession('claude', es, null, T0 + 30).interrupt, 'claude-session-end-without-stop');
});

test('Claude H5b SIGKILL: no event at all → interrupted only after the idle timeout', () => {
  const es = [ev('claude', 'UserPromptSubmit', 0), ev('claude', 'PreToolUse', 10, { tool: 'Bash' })];
  assert.equal(classifySession('claude', es, null, T0 + 10 + 29 * MIN).lifecycle, 'idle');
  const v = classifySession('claude', es, null, T0 + 10 + 30 * MIN);
  assert.deepEqual([v.lifecycle, v.interrupt], ['interrupted', 'idle-timeout']);
});

test('Claude session ended normally but the transcript has no final result → claude-no-final-result', () => {
  const es = [ev('claude', 'UserPromptSubmit', 0), ev('claude', 'Stop', 5), ev('claude', 'SessionEnd', 6)];
  const v = classifySession('claude', es, { lastKind: 'tool_call', lastAt: T0 + 4, openToolCalls: 1 }, T0 + 10);
  assert.deepEqual([v.lifecycle, v.interrupt], ['interrupted', 'claude-no-final-result']);
});

test('Claude session with no hook events (hooks missing) and an open transcript tail, quiet 5 min → interrupted', () => {
  const v = classifySession('claude', [], { lastKind: 'user_prompt', lastAt: T0, openToolCalls: 0 }, T0 + 5 * MIN);
  assert.deepEqual([v.lifecycle, v.interrupt], ['interrupted', 'claude-no-final-result']);
  assert.equal(classifySession('claude', [], { lastKind: 'assistant_text', lastAt: T0, openToolCalls: 0 }, T0 + 5 * MIN).lifecycle, 'idle');
});

test('Codex H6 connection cut: repeated PostModelRequest errors, no Stop → interrupted after the grace period', () => {
  const es = [ev('codex', 'SessionStart', 0), ev('codex', 'UserPromptSubmit', 1), ev('codex', 'PreModelRequest', 2),
    modelErr(1_000), ev('codex', 'PreModelRequest', 2_000), modelErr(3_000)];
  assert.equal(classifySession('codex', es, null, T0 + 1_000 + DEFAULT_INTERRUPTION_CONFIG.codexModelErrorGraceMs - 1).lifecycle, 'active');
  const v = classifySession('codex', es, null, T0 + 1_000 + DEFAULT_INTERRUPTION_CONFIG.codexModelErrorGraceMs);
  assert.deepEqual([v.lifecycle, v.interrupt], ['interrupted', 'codex-model-error-no-stop']);
  assert.match(v.evidence[0], /2 failed requests/);
});

test('Codex transient error followed by a successful request or a Stop is not an interruption', () => {
  const recovered = [ev('codex', 'UserPromptSubmit', 0), modelErr(10), modelOk(20)];
  assert.equal(classifySession('codex', recovered, null, T0 + 2 * MIN).interrupt, null);
  const stopped = [ev('codex', 'UserPromptSubmit', 0), modelErr(10), ev('codex', 'Stop', 20)];
  assert.equal(classifySession('codex', stopped, null, T0 + 2 * MIN).interrupt, null);
});

test('Codex H5a SIGTERM and H5b SIGKILL send nothing: interrupted only via the idle timeout', () => {
  const es = [ev('codex', 'UserPromptSubmit', 0), ev('codex', 'PreToolUse', 5, { tool: 'Bash' })];
  assert.equal(classifySession('codex', es, null, T0 + 5 + 10 * MIN).lifecycle, 'idle');
  assert.equal(classifySession('codex', es, null, T0 + 5 + 30 * MIN).interrupt, 'idle-timeout');
});

test('Codex SessionEnd is ended (no Codex rule uses SessionEnd as an interruption)', () => {
  const es = [ev('codex', 'UserPromptSubmit', 0), ev('codex', 'SessionEnd', 5)];
  assert.deepEqual([classifySession('codex', es, null, T0 + 10).lifecycle], ['ended']);
});

test('an idle session whose last turn finished is idle, not interrupted', () => {
  const es = [ev('codex', 'UserPromptSubmit', 0), ev('codex', 'Stop', 10)];
  const v = classifySession('codex', es, null, T0 + 2 * 60 * MIN);
  assert.deepEqual([v.lifecycle, v.interrupt, v.turnOpen], ['idle', null, false]);
});

test('Cursor (BLOCKED): no spool events, so only idle from the adapter tail', () => {
  const v = classifySession('cursor', [], { lastKind: 'tool_call', lastAt: T0, openToolCalls: 1 }, T0 + 31 * MIN);
  assert.deepEqual([v.lifecycle, v.interrupt], ['interrupted', 'idle-timeout']);
  assert.equal(classifySession('cursor', [], { lastKind: 'assistant_text', lastAt: T0, openToolCalls: 0 }, T0 + 1_000).lifecycle, 'active');
});

test('events out of order are sorted by time before classification', () => {
  const es = [ev('claude', 'SessionEnd', 30), ev('claude', 'Stop', 20), ev('claude', 'UserPromptSubmit', 10)];
  assert.equal(classifySession('claude', es, null, T0 + 40).lifecycle, 'ended');
});
