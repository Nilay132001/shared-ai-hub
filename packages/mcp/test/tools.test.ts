import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FUNCTIONS, NEVER_EXPOSED } from '../../core/src/contracts/functions.ts';
import { callTool, isTool, toolList } from '../src/tools.ts';

const rpcErr = (code: string, message = code) => Object.assign(new Error(message), { code });

test('tools/list = the 13 table rows with their input schemas; never-exposed names are not tools', () => {
  const tools = toolList();
  assert.deepEqual(tools.map((t) => t.name), FUNCTIONS.map((r) => r.name));
  for (const t of tools) {
    const row = FUNCTIONS.find((r) => r.name === t.name)!;
    assert.equal(t.inputSchema, row.input);
    assert.equal(t.annotations.readOnlyHint, !row.writes);
    assert.ok(t.description.length > 10);
  }
  for (const n of [...NEVER_EXPOSED, 'ping', 'status', 'mcp_hello']) assert.equal(isTool(n), false, n);
});

test('callTool: success carries the envelope as structuredContent; errors are isError with {code,message} only', async () => {
  let sent: unknown;
  const ok = await callTool('timeline', { limit: 3 }, 'claude', async (m, p) => { sent = { m, p }; return { v: 1, fn: m, data: { x: 1 } }; }, () => 1, '/w');
  assert.deepEqual(sent, { m: 'fn.timeline', p: { input: { limit: 3 }, caller: { surface: 'mcp', client: 'claude', sessionId: null, cwd: '/w' } } });
  assert.equal(ok.isError, false);
  assert.deepEqual(ok.structuredContent, { v: 1, fn: 'fn.timeline', data: { x: 1 } });   // the stub echoes the RPC method
  assert.deepEqual(JSON.parse(ok.content[0].text), ok.structuredContent);
  const denied = await callTool('get_session', {}, 'claude', async () => { throw rpcErr('policy-denied', 'policy-denied: restricted-project'); }, () => 1, '/w');
  assert.deepEqual([denied.isError, JSON.parse(denied.content[0].text)], [true, { error: { code: 'policy-denied', message: 'policy-denied: restricted-project' } }]);
  const transport = await callTool('get_plan', {}, 'claude', async () => { throw rpcErr('unknown-method', 'unknown method get_plan'); }, () => 1, '/w');
  assert.deepEqual(JSON.parse(transport.content[0].text), { error: { code: 'internal', message: 'internal error' } });
  const badReply = await callTool('get_plan', {}, 'claude', async () => { throw rpcErr('bad-reply'); }, () => 1, '/w');
  assert.deepEqual(JSON.parse(badReply.content[0].text).error.code, 'internal');
  const offline = await callTool('get_plan', {}, 'claude', async () => { throw rpcErr('ENOENT'); }, () => 1, '/w');
  assert.deepEqual(JSON.parse(offline.content[0].text), { error: { code: 'daemon-unavailable', message: 'daemon-unavailable: ENOENT' } });
  const hist = await callTool('history_enable', {}, 'claude', async () => ({}), () => 1, '/w');
  assert.deepEqual(JSON.parse(hist.content[0].text).error.code, 'surface-not-allowed');
});
