// packages/core/test/ids.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventId, ulid, ulidTime, worktreeId } from '../src/ids.ts';

test('ulid: 26 Crockford chars, encodes its time', () => {
  const id = ulid(1_700_000_000_123);
  assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(ulidTime(id), 1_700_000_000_123);
});

test('ulid: strictly increasing within one millisecond', () => {
  const t = 2_000_000_000_000;
  const ids = Array.from({ length: 1000 }, () => ulid(t));
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1], `ids[${i}] increases`);
});

test('ulid: strictly increasing across time', () => {
  const a = ulid(2_999_999_999_999);
  const b = ulid(3_000_000_000_000);
  assert.ok(b > a);
  assert.equal(ulidTime(b), 3_000_000_000_000);
});

test('ulid: a clock step back still sorts after the previous id', () => {
  const first = ulid(4_000_000_000_000);
  const second = ulid(3_999_999_999_000);
  assert.ok(second > first);
  assert.equal(ulidTime(second), 4_000_000_000_000);
});

test('worktreeId: same input → same id; symlinked path → same id; different dirs differ', () => {
  const d = mkdtempSync(join(tmpdir(), 'aihub-ids-'));
  mkdirSync(join(d, 'wt'));
  mkdirSync(join(d, 'other'));
  symlinkSync(join(d, 'wt'), join(d, 'link'));
  const a = worktreeId(join(d, 'wt'));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(worktreeId(join(d, 'wt')), a);
  assert.equal(worktreeId(join(d, 'link')), a);
  assert.equal(worktreeId(join(d, 'wt', '..', 'wt')), a);
  assert.notEqual(worktreeId(join(d, 'other')), a);
  assert.throws(() => worktreeId(join(d, 'missing')));
});

test('eventId: deterministic per (app, session, source) and distinct otherwise', () => {
  const a = eventId('claude', 's1', { recordId: 'r1' });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(eventId('claude', 's1', { recordId: 'r1' }), a);
  assert.notEqual(eventId('codex', 's1', { recordId: 'r1' }), a);
  assert.notEqual(eventId('claude', 's2', { recordId: 'r1' }), a);
  assert.notEqual(eventId('claude', 's1', { recordId: 'r2' }), a);
  assert.notEqual(eventId('claude', 's1', { hookSeq: 1 }), eventId('claude', 's1', { recordId: '1' }));
  assert.equal(eventId('cursor', 's', { hookSeq: 7 }), eventId('cursor', 's', { hookSeq: 7 }));
});

test('eventId: rejects NUL in ids and invalid hookSeq', () => {
  assert.throws(() => eventId('claude', 's\0x', { recordId: 'r' }));
  assert.throws(() => eventId('claude', 's', { recordId: 'r\0x' }));
  for (const bad of [-1, 1.5, NaN, Infinity, 2 ** 53]) assert.throws(() => eventId('claude', 's', { hookSeq: bad }), `hookSeq ${bad}`);
  assert.doesNotThrow(() => eventId('claude', 's', { hookSeq: 0 }));
});
