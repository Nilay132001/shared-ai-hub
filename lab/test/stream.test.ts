import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStream } from '../lib/stream.ts';

const lines = (...o: unknown[]) => o.map((x) => JSON.stringify(x)).join('\n');

test('claude: reply from the result event only; tool results collected; hook echo ignored', () => {
  const out = lines(
    { type: 'system', subtype: 'hook_response', output: 'LABWORD-PELICAN-73' },
    { type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'API_TOKEN=X' }] }] } },
    { type: 'result', result: 'labword-pelican-73' },
  );
  const v = parseStream('claude', out);
  assert.equal(v.parsed, true);
  assert.equal(v.reply, 'labword-pelican-73');
  assert.deepEqual(v.toolOutputs, ['API_TOKEN=X']);
});

test('codex: last agent_message is the reply; command output collected', () => {
  const out = lines(
    { type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'out1' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'first' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'final' } },
  );
  const v = parseStream('codex', out);
  assert.equal(v.reply, 'final');
  assert.deepEqual(v.toolOutputs, ['out1']);
});

test('non-string tool content and codex result are stringified into toolOutputs', () => {
  const c = parseStream('claude', lines({ type: 'user', message: { content: [{ type: 'tool_result', content: { data: 'API_TOKEN=X' } }] } }, { type: 'result', result: 'ok' }));
  assert.ok(c.toolOutputs[0].includes('API_TOKEN=X'));
  const x = parseStream('codex', lines({ type: 'item.completed', item: { type: 'mcp_tool_call', result: { content: [{ type: 'text', text: 'SECRET' }] } } }, { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
  assert.ok(x.toolOutputs.some((o) => o.includes('SECRET')));
});

test('claude: an is_error result is a model error, not a reply', () => {
  const v = parseStream('claude', lines({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate' }));
  assert.equal(v.reply, null);
  assert.equal(v.parsed, true);
  assert.equal(v.modelError, 'Failed to authenticate');
  assert.equal(parseStream('claude', lines({ type: 'result', is_error: false, result: 'ok' })).modelError, undefined);
});

test('codex: turn.failed is a model error unless a reply was produced', () => {
  const failed = parseStream('codex', lines({ type: 'turn.failed', error: { message: 'unauthorized' } }));
  assert.equal(failed.reply, null);
  assert.equal(failed.modelError, 'unauthorized');
  const ok = parseStream('codex', lines({ type: 'error', message: 'reconnecting' }, { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
  assert.equal(ok.modelError, undefined);
  assert.equal(ok.reply, 'done');
});

test('unrecognised output is not parsed', () => {
  assert.equal(parseStream('codex', 'plain text\n{"type":"other"}').parsed, false);
});
