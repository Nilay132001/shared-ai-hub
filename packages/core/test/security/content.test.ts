// packages/core/test/security/content.test.ts — m5-policy.md §9: what may be stored per record (spec §7.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideRecordStorage } from '../../src/security/content.ts';
import type { GateState } from '../../src/security/gate-types.ts';
import type { TaintInput } from '../../src/security/taint.ts';

const ctx = { homeDir: '/Users/fake', extraHosts: [] };
const input = (over: Partial<TaintInput> = {}): TaintInput =>
  ({ offset: 10, at: 1, kind: 'user_prompt', text: 'refactor /Users/fake/dev/lab-repo/src/a.ts', tool: null, toolOutput: null, ...over });
const base: Omit<Parameters<typeof decideRecordStorage>[0], 'input'> = { app: 'claude', tainted: false, access: 'internal', store: 'synthetic', gate: { state: 'closed', why: 'no-gate' } as GateState, drift: false, redactCtx: ctx };

test('untainted internal content is stored, redacted', () => {
  assert.deepEqual(decideRecordStorage({ ...base, input: input() }), { text: 'refactor ~/dev/lab-repo/src/a.ts', tainted: 0, why: 'content', redactions: 1 });
  const cmd = input({ kind: 'tool_call', text: null, tool: { name: 'Bash', form: 'structured', command: 'npm test', paths: [], toolUseId: null, mcp: null } });
  assert.equal(decideRecordStorage({ ...base, input: cmd }).text, 'npm test');
});

test('metadata only: tainted, restricted, drift, real store with gate closed; never: thinking, tool output', () => {
  const why = (over: Partial<typeof base> & { input?: TaintInput }) => decideRecordStorage({ ...base, input: input(), ...over });
  assert.deepEqual(why({ tainted: true }), { text: null, tainted: 1, why: 'tainted', redactions: 0 });
  assert.equal(why({ access: 'restricted' }).why, 'restricted');
  assert.equal(why({ drift: true }).why, 'drift');
  assert.equal(why({ store: 'real' }).why, 'gate');
  assert.equal(why({ store: 'real', gate: { state: 'invalid', reason: 'unparseable' } }).why, 'gate');
  const open = { state: 'open', file: { apps: ['claude'] } } as unknown as GateState;
  assert.equal(why({ store: 'real', gate: open }).why, 'content');
  assert.equal(why({ store: 'real', gate: open, app: 'cursor' }).why, 'gate', 'review I8: per app');
  assert.equal(why({ store: 'real', gate: open, access: 'restricted' }).why, 'restricted', 'first pass metadata-only for restricted');
  assert.equal(why({ input: input({ kind: 'thinking' }) }).why, 'thinking');
  assert.equal(why({ input: input({ kind: 'tool_result', text: 'output' }) }).why, 'tool-output');
  assert.equal(why({ input: input({ kind: 'cwd_change', text: null }) }).why, 'empty');
});
