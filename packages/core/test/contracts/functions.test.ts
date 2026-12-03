// Contract test for the function table (m10-functions.md draft v6) and the JSON Schema subset.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyDefaults, lintSchema, validate } from '../../src/contracts/json-schema.ts';
import { COMMON_ERRORS, EXIT_CODES, exitCodeFor, FUNCTIONS, FUNCTIONS_CONTRACT, NEVER_EXPOSED, NON_TABLE_RPC, RESERVED_CLI_ROOTS, rpcMethodOf }
  from '../../src/contracts/functions.ts';

const EXPECTED = ['takeover_task', 'verify_context', 'search_history', 'get_session', 'get_plan', 'explain_change', 'timeline',
  'task_status', 'record_decision', 'worktree_status', 'request_lease', 'resolve_item', 'health_check'];

test('the table has exactly the 13 M10 functions, version 1, all surfaces', () => {
  assert.deepEqual(FUNCTIONS.map((r) => r.name), EXPECTED);
  assert.deepEqual(FUNCTIONS_CONTRACT, { name: 'functions', version: 1 });
  for (const r of FUNCTIONS) {
    assert.equal(r.version, 1);
    assert.deepEqual([...r.surfaces], ['mcp', 'cli', 'app'], r.name);
    assert.match(r.name, /^[a-z]+(_[a-z]+)*$/);
  }
});

test('content and writes flags match the contract table', () => {
  const content = FUNCTIONS.filter((r) => r.content).map((r) => r.name);
  assert.deepEqual(content, ['takeover_task', 'verify_context', 'search_history', 'get_session', 'get_plan', 'explain_change', 'timeline', 'task_status']);
  const writes = FUNCTIONS.filter((r) => r.writes).map((r) => r.name);
  assert.deepEqual(writes, ['takeover_task', 'verify_context', 'record_decision', 'request_lease', 'resolve_item']);
  for (const r of FUNCTIONS) {
    if (r.content) assert.ok(r.errors.includes('audit-failed'), `${r.name} must list audit-failed`);
    if (r.writes) assert.ok(r.errors.includes('unavailable'), `${r.name} must list unavailable`);
  }
});

test('schemas use only the subset, inputs are strict objects, defaults validate', () => {
  for (const r of FUNCTIONS) {
    assert.deepEqual(lintSchema(r.input), [], `${r.name} input`);
    assert.deepEqual(lintSchema(r.output), [], `${r.name} output`);
    assert.equal(r.input.type, 'object');
    assert.equal(r.input.additionalProperties, false, `${r.name} input must be strict`);
    for (const [k, s] of Object.entries(r.input.properties ?? {})) {
      if (s.default !== undefined) assert.ok(validate(s, s.default).ok, `${r.name}.${k} default`);
    }
    assert.ok(validate(r.input, { bogus: 1 }).ok === false, `${r.name} rejects unknown keys`);
  }
});

test('CLI paths are unique, never a reserved root, and every flag/positional maps to an input property', () => {
  const paths = FUNCTIONS.map((r) => r.cli.path.join(' '));
  assert.equal(new Set(paths).size, paths.length);
  for (const r of FUNCTIONS) {
    assert.ok(!(RESERVED_CLI_ROOTS as readonly string[]).includes(r.cli.path[0]), r.name);
    const props = Object.keys(r.input.properties ?? {});
    for (const a of [...r.cli.positionals, ...Object.values(r.cli.flags)]) {
      if (a.kind === 'session-key') { assert.ok(props.includes('app') && props.includes('sessionId')); continue; }
      assert.ok(props.includes(a.key), `${r.name}: ${a.key}`);
    }
    for (const req of r.input.required ?? []) {
      const covered = r.cli.positionals.some((p) => p.key === req || (p.kind === 'session-key' && ['app', 'sessionId'].includes(req)))
        || Object.values(r.cli.flags).some((f) => f.key === req);
      assert.ok(covered, `${r.name}: required ${req} reachable from the CLI`);
    }
  }
});

test('never-exposed names are not table rows; error registry and exit codes are complete and distinct', () => {
  for (const n of [...NEVER_EXPOSED, ...NON_TABLE_RPC]) assert.ok(!FUNCTIONS.some((r) => (r.name as string) === n), n);
  const codes = Object.values(EXIT_CODES);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(!codes.includes(0) && !codes.includes(20));
  for (const r of FUNCTIONS) for (const e of [...r.errors, ...COMMON_ERRORS]) assert.ok(Object.hasOwn(EXIT_CODES, e), e);
  assert.equal(exitCodeFor('unknown-method'), 70);
  assert.equal(exitCodeFor('some-future-code'), 1);
});

test('json-schema subset: types, bounds, pattern, enum, required, nested pointers, oneOf, defaults', () => {
  const s = { type: 'object' as const, additionalProperties: false as const, required: ['a'],
    properties: { a: { type: 'integer' as const, minimum: 1, maximum: 3 }, b: { type: 'array' as const, items: { type: 'string' as const, pattern: '^x' } },
      c: { enum: ['p', 'q'] }, d: { type: 'boolean' as const, default: false } } };
  assert.deepEqual(validate(s, { a: 2, b: ['x1'] }), { ok: true });
  assert.deepEqual(validate(s, {}), { ok: false, pointer: '/a' });
  assert.deepEqual(validate(s, { a: 4 }), { ok: false, pointer: '/a' });
  assert.deepEqual(validate(s, { a: 1.5 }), { ok: false, pointer: '/a' });
  assert.deepEqual(validate(s, { a: 1, b: ['y'] }), { ok: false, pointer: '/b/0' });
  assert.deepEqual(validate(s, { a: 1, c: 'z' }), { ok: false, pointer: '/c' });
  assert.deepEqual(validate(s, { a: 1, 'x/y': 1 }), { ok: false, pointer: '/x~1y' });
  assert.deepEqual(validate(s, null), { ok: false, pointer: '/' });
  assert.deepEqual(applyDefaults(s, { a: 1 }), { a: 1, d: false });
  assert.equal(validate({ oneOf: [{ type: 'string' }, { type: 'integer' }] }, 1).ok, true);
  assert.equal(validate({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 1).ok, false);   // both match → not exactly one
  assert.deepEqual(lintSchema({ type: 'object', properties: { x: { format: 'uri' } as never } }), ['/properties/x: unknown keyword format']);
});

test('RelPath pattern rejects absolute, ./ and .. segments', () => {
  const rel = FUNCTIONS.find((r) => r.name === 'explain_change')!.input.properties!.path;
  for (const ok of ['src/a.ts', 'a', 'a/..b/c', 'a..b']) assert.ok(validate(rel, ok).ok, ok);
  for (const bad of ['/etc/x', './a', '../a', 'a/../b', 'a/..', '']) assert.equal(validate(rel, bad).ok, false, bad);
});

test('RPC names follow m3 v4 <component>.<verb>; content rows declare content fields; human-only names complete (M6 v4)', () => {
  for (const r of FUNCTIONS) {
    assert.match(rpcMethodOf(r.name), /^fn\.[a-z][a-zA-Z0-9-]*$/, r.name);
    assert.equal(r.contentFields.length > 0, r.content, `${r.name} contentFields`);
    for (const p of r.contentFields) assert.match(p, /^(\/([A-Za-z]+|\*))+$/);
  }
  assert.equal(rpcMethodOf('takeover_task'), 'fn.takeoverTask');
  for (const n of ['snapshot_pin', 'snapshot_unpin', 'restore_preview', 'restore_apply', 'confirm_item', 'history_enable', 'release_grant'])
    assert.ok((NEVER_EXPOSED as readonly string[]).includes(n), n);
  assert.deepEqual([...RESERVED_CLI_ROOTS].sort(), ['confirm', 'daemon', 'history', 'install', 'policy', 'release', 'restore', 'snapshot', 'worktree']);
  assert.equal(exitCodeFor('bad-reply'), 70);
  assert.equal(exitCodeFor('unauthenticated'), 70);
});
