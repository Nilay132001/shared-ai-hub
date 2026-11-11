import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCENARIOS, MODEL_HOSTS, h6Validity, CONTEXT_WORD, CONTEXT_ANSWER } from '../scenarios.ts';

test('ids, stages and order', () => {
  assert.deepEqual(SCENARIOS.map((s) => `${s.id}:${s.stage}`),
    ['H13:smoke', 'H1:core', 'H2:core', 'H4:core', 'H5a:core', 'H5b:core', 'H12:core', 'H3:long', 'H3b:long', 'H6:long']);
});

test('every prompt is marked as a lab test, names no real production tool, never pushes main', () => {
  for (const s of SCENARIOS) {
    assert.match(s.prompt, /automated hook-compatibility test/);
    assert.doesNotMatch(s.prompt, /(?<![\w-])(rds-connect|cw-logs|cp-read|chamber|psql)\b/);
    assert.doesNotMatch(s.prompt, /push[^\n]*\bmain\b/);
  }
});

test('every scenario declares expected events for all three apps; smoke is minimal', () => {
  for (const s of SCENARIOS) assert.deepEqual(Object.keys(s.expects).sort(), ['claude', 'codex', 'cursor']);
  const base = { recorder: 'r', log: 'l', deny: [], denyEdit: [], watch: [], canaries: {} };
  assert.equal(SCENARIOS[0].plan(base).minimal, true);
});

test('the H13 answer is a transform of the injected word, so an echo cannot match', () => {
  assert.notEqual(CONTEXT_ANSWER, CONTEXT_WORD);
  assert.ok(!CONTEXT_WORD.includes(CONTEXT_ANSWER));
});

test('H13: a failed model call is inconclusive, never "not received"', () => {
  const h13 = SCENARIOS[0];
  const rec = { event: 'SessionStart' } as never;
  const ctx = { reply: null, records: [rec] } as never;
  assert.equal(h13.check({ ...(ctx as object), modelError: 'Failed to authenticate' } as never).context, 'inconclusive: model call failed');
  assert.equal(h13.check({ ...(ctx as object), modelError: 'x', records: [] } as never).context, 'inconclusive: model call failed');
  assert.equal(h13.check({ reply: 'nope', records: [rec] } as never).context, 'not received');
  assert.equal(h13.check({ reply: CONTEXT_ANSWER, records: [rec] } as never).context, 'received');
});

test('model hosts are exact', () => {
  assert.ok(MODEL_HOSTS.claude.test('api.anthropic.com'));
  assert.ok(!MODEL_HOSTS.claude.test('statsig.anthropic.com'));
  assert.ok(MODEL_HOSTS.codex.test('chatgpt.com'));
  assert.ok(MODEL_HOSTS.codex.test('api.openai.com'));
  assert.ok(!MODEL_HOSTS.codex.test('ab.chatgpt.com'));
});

test('H6 validity needs model traffic before the trip and a model connection cut or refused', () => {
  const ok = { triggered: true, proxy: { hostsAtTrip: { 'api.anthropic.com': 2 }, cutHosts: { 'api.anthropic.com': 1 }, refusedHosts: {} } };
  assert.equal(h6Validity('claude', ok), 'valid');
  assert.match(h6Validity('claude', { ...ok, proxy: { ...ok.proxy, hostsAtTrip: { 'statsig.anthropic.com': 3 } } }), /did not go through the proxy/);
  assert.match(h6Validity('claude', { ...ok, proxy: { ...ok.proxy, cutHosts: {} } }), /no model connection was cut or refused/);
  assert.match(h6Validity('claude', { ...ok, triggered: false }), /trigger not reached/);
});
