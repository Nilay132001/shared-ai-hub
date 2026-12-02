// Task 4.5 — format drift. The generators build records from the same known shapes the adapters check, so drift is
// always tested with MUTATED records: unknown type, unknown field, changed type, removed required field, unparseable
// middle line. Unknown content (a canary in an unknown field) is never returned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canary, findCanaries } from '../../../fixtures/src/secrets.ts';
import { createLogger } from '../../src/log.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import type { App } from '../../../core/src/types.ts';
import { createDriftMonitor } from '../../src/adapters/drift.ts';
import type { DriftKind, DriftSignal } from '../../src/adapters/record.ts';
import { compileShapes, shapeOf, shapesFingerprint } from '../../src/adapters/shape.ts';
import { CLAUDE_SHAPES } from '../../src/adapters/claude-shapes.ts';
import { buildStore } from './stores.ts';

const SEED = 4500;
const MUTATIONS: Record<App, { unknownType: object; unknownField: object; typeChanged: object; missingRequired: object }> = {
  claude: {
    unknownType: { type: 'brand-new-record', uuid: 'x1', timestamp: '2026-11-01T10:00:00Z', message: { role: 'user', content: `{{canary:8}}` } },
    unknownField: { type: 'user', uuid: 'x2', timestamp: '2026-11-01T10:00:01Z', newField: `{{canary:9}}`, message: { role: 'user', content: 'with extra field' } },
    typeChanged: { type: 'user', uuid: 'x3', timestamp: '2026-11-01T10:00:02Z', isSidechain: 'yes', message: { role: 'user', content: 'typed wrong' } },
    missingRequired: { type: 'assistant', uuid: 'x4', timestamp: '2026-11-01T10:00:03Z' },
  },
  codex: {
    unknownType: { timestamp: '2026-11-01T10:00:00Z', type: 'response_item', payload: { type: 'brand_new_item', text: `{{canary:8}}` } },
    unknownField: { timestamp: '2026-11-01T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x' }], newField: `{{canary:9}}` } },
    typeChanged: { timestamp: '2026-11-01T10:00:02Z', type: 'response_item', payload: { type: 'message', role: 7, content: [] } },
    missingRequired: { timestamp: '2026-11-01T10:00:03Z', type: 'response_item', payload: { type: 'function_call', name: 'shell' } },
  },
  cursor: {
    unknownType: { role: 'system', message: { content: `{{canary:8}}` } },
    unknownField: { role: 'user', newField: `{{canary:9}}`, message: { content: [{ type: 'text', text: 'x' }] } },
    typeChanged: { role: 'user', message: { content: 42 } },
    missingRequired: { role: 'assistant' },
  },
};
const EXPECTED: DriftKind[] = ['unknown-record-type', 'unknown-field', 'type-changed', 'missing-required-field', 'unparseable-line'];

for (const app of ['claude', 'codex', 'cursor'] as App[]) {
  test(`${app}: each mutation raises its drift kind once, with session id and action; unknown content never returned`, async () => {
    const st = buildStore(app, SEED);
    const seen: DriftSignal[] = [];
    const a = st.make({ onDrift: (d) => seen.push(d) });
    const s = st.sessions.find((x) => x.rel !== null && x.name !== 'truncated-tail')!;
    const m = MUTATIONS[app];
    const file = join(st.root, s.rel!);
    for (const o of [m.unknownType, m.unknownField, m.typeChanged, m.missingRequired]) appendFileSync(file, JSON.stringify(o).replace('{{canary:9}}', canary(SEED, 9)).replace('{{canary:8}}', canary(SEED, 8)) + '\n');
    appendFileSync(file, '{not json at all\n');
    appendFileSync(file, JSON.stringify(m.unknownField).replace('{{canary:9}}', canary(SEED, 9)) + '\n');   // same drift again: not re-raised
    const batch = await a.readItems(s.id, 0, 10_000);
    const kinds = [...new Set(seen.map((d) => d.kind))];
    for (const k of EXPECTED) assert.ok(kinds.includes(k), `${k} raised (got ${kinds.join(',')})`);
    assert.ok(seen.every((d) => d.sessionId === s.id && d.app === app && d.action === 'session-restricted' && d.v === 1));
    assert.equal(seen.filter((d) => d.kind === 'unknown-field').length, 1, 'deduplicated per session/kind/type/keypath');
    assert.ok(batch.drift.length >= EXPECTED.length);
    assert.deepEqual(findCanaries(JSON.stringify(batch.items), SEED), [], 'content of an unknown record type or field never surfaces');
    assert.deepEqual(findCanaries(JSON.stringify(seen), SEED), [], 'drift signals carry no values');
    assert.ok(batch.items.length >= s.kinds.length, 'known records still read');
  });
}

test('drift monitor: alert log line has ids and kinds only; registry marks the session; durable across a restart; drift.check RPC', async () => {
  const home = makeTempRoot('drift-log');
  const log = createLogger(join(home, 'aihubd.log'));
  const file = join(home, 'drift', 'drift.v1.ndjson');
  const m = createDriftMonitor(log, file);
  m.sink({ v: 1, app: 'claude', sessionId: 's1', kind: 'unknown-field', recordType: 'user', keypath: 'newField', expectedType: null, seenType: 'string',
    source: { file: 'projects/x/s1.jsonl', offset: 10 }, at: 5, action: 'session-restricted' });
  m.sink({ v: 1, app: 'codex', sessionId: null, kind: 'store-layout-changed', recordType: 'threads', keypath: 'cwd', expectedType: null, seenType: null,
    source: null, at: 6, action: 'session-restricted' });
  assert.equal(m.isDriftRestricted('claude', 's1'), true);
  assert.equal(m.isDriftRestricted('claude', 's2'), false);
  assert.equal(m.isDriftRestricted('codex', 'anything'), true, 'store-level drift restricts every session of that app');
  assert.deepEqual(m.component.status(), { signals: 2, loaded: 0, sessions: 1, stores: ['codex'], byKind: { 'unknown-field': 1, 'store-layout-changed': 1 },
    lastAt: 6, badLines: 0, writeErrors: 0, degraded: null });
  const lines = readFileSync(join(home, 'aihubd.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.level, l.msg, l.kind]), [['warn', 'format drift', 'unknown-field'], ['warn', 'format drift', 'store-layout-changed']]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  appendFileSync(file, 'not json\n');
  const again = createDriftMonitor(log, file);   // a restart
  assert.equal(again.isDriftRestricted('claude', 's1'), true, 'drift survives a restart');
  assert.equal(again.isDriftRestricted('codex', 'x'), true);
  assert.deepEqual([again.component.status().loaded, again.component.status().badLines], [2, 1]);
  assert.deepEqual(await again.component.rpc!['drift.check']({ app: 'claude', sessionId: 's1' }, {} as never), { restricted: true });
  assert.deepEqual(await again.component.rpc!['drift.check']({ app: 'cursor', sessionId: 's1' }, {} as never), { restricted: false });
  assert.throws(() => again.component.rpc!['drift.check']({ app: 'nope' }, {} as never), /drift.check needs/);
});

test('drift registry fails closed: unreadable file or failed append → every session restricted (review N1)', async () => {
  const home = makeTempRoot('drift-bad');
  const log = createLogger(join(home, 'aihubd.log'));
  mkdirSync(join(home, 'as-dir.ndjson'));                       // reading a directory fails (EISDIR)
  const unreadable = createDriftMonitor(log, join(home, 'as-dir.ndjson'));
  assert.equal(unreadable.component.status().degraded, 'load-error');
  assert.equal(unreadable.isDriftRestricted('cursor', 'any'), true);
  assert.deepEqual(await unreadable.component.rpc!['drift.check']({ app: 'claude', sessionId: 'x' }, {} as never), { restricted: true });
  writeFileSync(join(home, 'blocker'), 'a file where a dir is needed');
  assert.equal(createDriftMonitor(log, join(home, 'blocker', 'drift.v1.ndjson')).component.status().degraded, 'load-error', 'ENOTDIR is not "missing"');
  writeFileSync(join(home, 'ro.ndjson'), '');
  chmodSync(join(home, 'ro.ndjson'), 0o444);                    // readable, but every append fails
  const unwritable = createDriftMonitor(log, join(home, 'ro.ndjson'));
  assert.equal(unwritable.component.status().degraded, null);
  assert.equal(unwritable.isDriftRestricted('codex', 'y'), false);
  unwritable.sink({ v: 1, app: 'claude', sessionId: 's1', kind: 'unknown-field', recordType: 'user', keypath: 'k', expectedType: null, seenType: null,
    source: null, at: 1, action: 'session-restricted' });
  assert.deepEqual([unwritable.component.status().writeErrors, unwritable.component.status().degraded], [1, 'write-error']);
  assert.equal(unwritable.isDriftRestricted('codex', 'y'), true, 'after a failed append everything is restricted');
});

test('shape checker and fingerprint: a mutated manifest changes the fingerprint; open prefixes are not checked', () => {
  const check = compileShapes(CLAUDE_SHAPES);
  assert.deepEqual(check('assistant', shapeOf({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { anything: { deep: 1 } } }] } })), []);
  assert.deepEqual(check('file-history-snapshot', shapeOf({ type: 'file-history-snapshot', whatever: [1, { a: null }] })), []);
  const mutated = { ...CLAUDE_SHAPES, types: CLAUDE_SHAPES.types.map((t) => (t.type === 'user' ? { ...t, fields: [...t.fields, 'extra:string'] } : t)) };
  assert.notEqual(shapesFingerprint(mutated), shapesFingerprint(CLAUDE_SHAPES));
  for (const ty of CLAUDE_SHAPES.types) {
    const kps = new Set(ty.fields.map((f) => f.slice(0, f.lastIndexOf(':'))));
    for (const k of ty.assumed ?? []) assert.ok(kps.has(k), `${ty.type}: assumed keypath ${k} is an allowed field`);
  }
  assert.deepEqual(shapeOf({ a: [{ b: 1 }, { c: null }], d: {} }), ['a:array', 'a[].b:number', 'a[].c:null', 'a[]:object', 'd:object']);
});

test('review fix: shapeOf caps depth/keys, never throws, and redacts non-identifier keys and open sub-keys', () => {
  let deep: unknown = 1;
  for (let i = 0; i < 3000; i++) deep = { n: deep };
  const s = shapeOf({ a: deep });
  assert.ok(s.some((e) => e.endsWith(':<too-deep>')));
  const wide: Record<string, number> = {};
  for (let i = 0; i < 5000; i++) wide[`k${i}`] = i;
  assert.ok(shapeOf(wide).length <= 1025 && shapeOf(wide).some((e) => e.endsWith(':<too-many-keys>')));
  const pathKey = '/Users/someone/private/notes.txt';
  const shp = shapeOf({ type: 'user', [pathKey]: 'v', ok: { [pathKey]: 1 } });
  assert.ok(!shp.some((e) => e.includes(pathKey)), shp.join(','));
  assert.ok(shp.includes('<key>:string') && shp.includes('ok.<key>:number'));
  const open = shapeOf({ type: 'assistant', message: { usage: { [pathKey]: 1, foo: 2 } } }, '', ['message.usage.']);
  assert.ok(!open.some((e) => e.startsWith('message.usage.')), open.join(','));
});

test('review fix: a path-like key never reaches the drift file', async () => {
  const home = makeTempRoot('drift-keys');
  const file = join(home, 'drift', 'drift.v1.ndjson');
  const m = createDriftMonitor(createLogger(join(home, 'aihubd.log')), file);
  const pathKey = '/Users/someone/private/notes.txt';
  const check = compileShapes(CLAUDE_SHAPES);
  for (const i of check('user', shapeOf({ type: 'user', uuid: 'u', timestamp: 't', message: { role: 'user', content: 'x' }, [pathKey]: 'v' })))
    m.sink({ v: 1, app: 'claude', sessionId: 's1', ...i, source: null, at: 1, action: 'session-restricted' });
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes('<key>'));
  assert.ok(!text.includes(pathKey));
});

test('review fix: existing drift dir/file with wide perms are tightened to 0700/0600 on load', () => {
  const home = makeTempRoot('drift-perms');
  const dir = join(home, 'drift');
  const file = join(dir, 'drift.v1.ndjson');
  mkdirSync(dir, { mode: 0o755 });
  writeFileSync(file, '', { mode: 0o644 });
  chmodSync(dir, 0o755);
  chmodSync(file, 0o644);
  const m = createDriftMonitor(createLogger(join(home, 'aihubd.log')), file);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(m.component.status().degraded, null);
});
