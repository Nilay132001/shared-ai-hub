import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FUNCTIONS } from '../../core/src/contracts/functions.ts';
import { cliMain, parseArgv, usage } from '../src/fn-cli.ts';
import { SAMPLE_ARGV, SAMPLE_INPUT, ULID_B } from '../../daemon/test/fn/stub-handlers.ts';

function env(call: (m: string, p: Record<string, unknown>) => Promise<unknown>) {
  const out: string[] = [], err: string[] = [];
  return { e: { cwd: '/fake/open-proj', now: () => 5, out: (s: string) => out.push(s), err: (s: string) => err.push(s), call }, out, err };
}
const rpcErr = (code: string, message = code) => Object.assign(new Error(message), { code });

test('every row parses from its sample argv into exactly its sample input', () => {
  for (const r of FUNCTIONS) {
    const p = parseArgv(SAMPLE_ARGV[r.name], '/fake/open-proj');
    assert.ok(p.ok, r.name);
    if (p.ok) { assert.equal(p.row.name, r.name); assert.deepEqual(p.input, SAMPLE_INPUT[r.name], r.name); }
  }
});

test('flags: relative --worktree resolves against cwd, ints convert, bools and consts set, json flag anywhere', () => {
  const p = parseArgv(['timeline', '--worktree', 'sub', '--since', '12', '--json'], '/fake/w');
  assert.ok(p.ok && p.json);
  if (p.ok) assert.deepEqual(p.input, { worktree: '/fake/w/sub', since: 12 });
  const s = parseArgv(['session', 'claude:abc', '--tool-output'], '/');
  assert.ok(s.ok);
  if (s.ok) assert.deepEqual(s.input, { app: 'claude', sessionId: 'abc', toolOutput: true });
  const r = parseArgv(['resolve', ULID_B, '--resolved', '--note', 'checked'], '/');
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.input, { itemId: ULID_B, resolution: 'resolved', note: 'checked' });
  const bad = parseArgv(['timeline', '--since', 'soon'], '/');
  assert.ok(bad.ok);                      // left as a string; the daemon's schema check answers invalid-input
  if (bad.ok) assert.equal(bad.input.since, 'soon');
});

test('usage errors exit 64 and never call the daemon', async () => {
  for (const argv of [[], ['frobnicate'], ['search'], ['session', 'gpt:1'], ['timeline', '--nope'], ['takeover', '--to', 'gpt'],
    ['resolve', ULID_B, '--resolved', '--deferred'], ['history', 'enable'], ['release', 'grant'], ['policy', 'show'], ['daemon', 'install']]) {
    let called = false;
    const { e } = env(async () => { called = true; return {}; });
    assert.equal(await cliMain(argv, e), 64, argv.join(' '));
    assert.equal(called, false);
  }
  assert.match(usage(), /aihub lease request/);
});

test('the CLI sends {input, caller:{surface:cli, cwd}} and maps error codes to exit codes', async () => {
  let sent: unknown;
  const { e, out } = env(async (m, p) => { sent = { m, p }; return { v: 1, fn: m, fnVersion: 1, data: { v: 1, worktrees: [] }, meta: {} }; });
  assert.equal(await cliMain(['worktrees', '--json'], e), 0);
  assert.deepEqual(sent, { m: 'fn.worktreeStatus', p: { input: {}, caller: { surface: 'cli', client: null, sessionId: null, cwd: '/fake/open-proj' } } });
  assert.equal(JSON.parse(out[0]).fn, 'fn.worktreeStatus');   // the stub echoes the RPC method
  for (const [code, exit] of [['policy-denied', 10], ['not-found', 11], ['gate-closed', 12], ['ambiguous-task', 14], ['no-task', 15],
    ['audit-failed', 17], ['unavailable', 18], ['invalid-input', 64], ['internal', 70], ['unknown-method', 70], ['ENOENT', 69],
    ['ECONNREFUSED', 69], ['timeout', 69], ['bad-reply', 70], ['brand-new-code', 1]] as const) {
    const { e: e2 } = env(async () => { throw rpcErr(code); });
    assert.equal(await cliMain(['plan'], e2), exit, code);
  }
});

test('degraded or refused results exit 20; ok exits 0', async () => {
  const { e } = env(async () => ({ data: { v: 1, app: 'codex', overall: 'degraded', checks: [], checkedAt: 1 } }));
  assert.equal(await cliMain(['health'], e), 20);
  const { e: e2 } = env(async () => ({ data: { status: 'refused' } }));
  assert.equal(await cliMain(['takeover'], e2), 20);
  const { e: e3 } = env(async () => ({ data: { status: 'complete' } }));
  assert.equal(await cliMain(['takeover'], e3), 0);
});

test('daemon down: `aihub health` prints the local degraded report (exit 20); other commands say hub offline (69)', async () => {
  const { e, out } = env(async () => { throw rpcErr('ECONNREFUSED'); });
  assert.equal(await cliMain(['health', '--app', 'codex', '--json'], e), 20);
  const rep = JSON.parse(out[0]).data;
  assert.equal(rep.overall, 'degraded');
  assert.deepEqual(rep.failed, ['daemon-socket', 'mcp-connectivity']);
  assert.equal(rep.checks.find((c: { id: string }) => c.id === 'daemon-socket').evidence, 'rpc failed: ECONNREFUSED');
  assert.equal(rep.worktreeId, '');                 // /fake/open-proj does not exist
  const { e: e2, err } = env(async () => { throw rpcErr('ENOENT'); });
  assert.equal(await cliMain(['status'], e2), 69);
  assert.match(err[0], /hub offline/);
});

test('review Minor 8: `--` ends options; --json is an option only before `--` and never steals a flag value', () => {
  const a = parseArgv(['decide', '--', '--json'], '/');
  assert.ok(a.ok && !a.json);
  if (a.ok) assert.deepEqual(a.input, { text: '--json' });
  const b = parseArgv(['resolve', ULID_B, '--deferred', '--note', '--json'], '/');
  assert.ok(b.ok && !b.json);
  if (b.ok) assert.equal(b.input.note, '--json');
  const c = parseArgv(['decide', '--json', '--', '--flag-like text'], '/');
  assert.ok(c.ok && c.json);
  if (c.ok) assert.equal(c.input.text, '--flag-like text');
});
