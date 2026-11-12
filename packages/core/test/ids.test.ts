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

test('ulid: strictly increasing within one millisecond and across time', () => {
  const t = 1_700_000_000_000;
  const ids = Array.from({ length: 1000 }, () => ulid(t));
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1], `ids[${i}] increases`);
  assert.ok(ulid(t + 1) > ids[ids.length - 1]);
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
