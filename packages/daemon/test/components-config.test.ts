// config/daemon.json `components`: the opt-in switch for the M9 takeover and M11 worktree components.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveComponents, resolveThresholds } from '../src/disk.ts';

const file = (body: unknown): string => {
  const f = join(mkdtempSync(join(tmpdir(), 'aihub-comp-')), 'daemon.json');
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
  return f;
};

test('components: missing file or key → none; valid lists pass through', () => {
  assert.deepEqual(resolveComponents(join(tmpdir(), 'nope-aihub', 'daemon.json')), []);
  assert.deepEqual(resolveComponents(file({ v: 1 })), []);
  assert.deepEqual(resolveComponents(file({ v: 1, components: ['takeover'] })), ['takeover']);
  assert.deepEqual(resolveComponents(file({ v: 1, components: ['takeover', 'worktree'] })), ['takeover', 'worktree']);
});

test('components: unknown names, duplicates, non-lists and worktree without takeover are refused', () => {
  for (const c of [['fswatch'], ['takeover', 'takeover'], 'takeover', ['worktree']]) {
    assert.throws(() => resolveComponents(file({ v: 1, components: c })));
  }
  assert.throws(() => resolveComponents(file('{not json')));
});

test('components key does not break the disk thresholds reader', () => {
  assert.equal(resolveThresholds(file({ v: 1, components: ['takeover'] }), undefined).source, 'default');
});
