// packages/core/test/contracts/fswatch.contract.test.ts — M7 Task 7.0: golden messages parse and frame byte-exactly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeFrame, encodeFrame } from '../../src/frame.ts';
import { parseFsCommand, parseFsMessage, isRelPath, MAX_BATCH_CHANGES } from '../../src/contracts/fswatch.ts';

const G = JSON.parse(readFileSync(new URL('../../../../testdata/contracts/fswatch/v1/messages.json', import.meta.url), 'utf8'));
const W = '990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad';

test('every golden message and command validates and frames to its golden line', () => {
  for (const m of G.messages) {
    assert.equal(encodeFrame(m.value), m.line, m.name);
    const d = decodeFrame(m.line);
    assert.ok(d.ok, m.name);
    assert.deepEqual(parseFsMessage(d.ok ? d.value : null), { ok: true, value: m.value }, m.name);
  }
  for (const c of G.commands) {
    assert.equal(encodeFrame(c.value), c.line, c.name);
    assert.equal(parseFsCommand(c.value).ok, true, c.name);
  }
});

test('invalid messages are rejected with a reason', () => {
  const batch = structuredClone(G.messages.find((m: { name: string }) => m.name === 'batch').value);
  const cases: [string, object][] = [
    ['unknown key', { ...batch, extra: 1 }],
    ['seq 0', { ...batch, seq: 0 }],
    ['event id not decimal', { ...batch, eventIdTo: '0x10' }],
    ['event id > u64', { ...batch, eventIdTo: '18446744073709551616' }],
    ['from > to', { ...batch, eventIdFrom: '20', eventIdTo: '10' }],
    ['absolute path', { ...batch, changes: [{ path: '/etc/passwd', flags: ['modified'] }] }],
    ['dotdot path', { ...batch, changes: [{ path: 'a/../b', flags: ['modified'] }] }],
    ['unknown flag', { ...batch, changes: [{ path: 'a', flags: ['content'] }] }],
    ['flags out of order', { ...batch, changes: [{ path: 'a', flags: ['is-file', 'created'] }] }],
    ['no flags', { ...batch, changes: [{ path: 'a', flags: [] }] }],
    ['unsorted', { ...batch, changes: [{ path: 'b', flags: ['modified'] }, { path: 'a', flags: ['modified'] }] }],
    ['duplicate', { ...batch, changes: [{ path: 'a', flags: ['modified'] }, { path: 'a', flags: ['created'] }] }],
    ['part > parts', { ...batch, part: 2, parts: 1 }],
    ['empty changes', { ...batch, changes: [] }],
    ['too many changes', { ...batch, changes: Array.from({ length: MAX_BATCH_CHANGES + 1 }, (_, i) => ({ path: `f${String(i).padStart(5, '0')}`, flags: ['modified'] })) }],
    ['content leaked', { ...batch, changes: [{ path: 'a', flags: ['modified'], sha256: 'x' }] }],
    ['bad reason', { v: 1, t: 'must-rescan', worktree: W, seq: 1, path: '', reason: 'seq-gap', eventIdTo: null }],
    ['bad worktree', { v: 1, t: 'heartbeat', at: -1 }],
    ['v2', { v: 2, t: 'bye' }],
    ['unknown t', { v: 1, t: 'file-content' }],
  ];
  for (const [name, x] of cases) assert.equal(parseFsMessage(x).ok, false, name);
  assert.equal(parseFsCommand({ v: 1, t: 'watch', worktree: W, root: 'relative/root', sinceEventId: null }).ok, false);
  assert.equal(parseFsCommand({ v: 1, t: 'watch', worktree: 'x', root: '/r', sinceEventId: null }).ok, false);
  assert.equal(parseFsCommand({ v: 1, t: 'watch', worktree: W, root: '/r', sinceEventId: 5 }).ok, false);
});

test('isRelPath', () => {
  for (const p of ['a', 'a/b', '.git/HEAD', 'ü/x y']) assert.equal(isRelPath(p), true, p);
  for (const p of ['', '/a', './a', 'a/./b', 'a//b', 'a/', '..', 'a\0b', 'x'.repeat(1025)]) assert.equal(isRelPath(p), false, p);
});
