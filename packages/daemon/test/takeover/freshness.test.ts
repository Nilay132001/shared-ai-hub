// packages/daemon/test/takeover/freshness.test.ts — Task 9.1: 30 seeded changes → 0 reported `fresh`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFreshness, type FreshnessBaseline, type FreshnessObserved } from '../../src/takeover/freshness.ts';
import { validateFreshness } from '../../../core/src/contracts/takeover.ts';

const NOW = 1_700_000_100_000;
const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const base = (): FreshnessBaseline => ({
  head: H1, branch: 'feature/lab-1', snapshot: '01HZZZZZZZZZZZZZZZZZZZZZZZ', ledgerAt: NOW - 60_000, callerVerifiedAt: null,
  lease: { app: 'claude', sessionId: 's-1', heartbeatAt: NOW - 1_000 },
});
const clean = (): FreshnessObserved => ({
  caller: { app: 'codex', sessionId: 's-9' },
  head: { ok: true, value: H1 }, branch: { ok: true, value: 'feature/lab-1' }, dirty: false, headDescendsFromBaseline: true,
  treeVsSnapshot: { ok: true, value: [] }, filesSinceLedger: { ok: true, value: [] }, newRecords: { ok: true, value: [] },
  lease: { ok: true, value: { app: 'claude', sessionId: 's-1', heartbeatAt: NOW - 1_000 } }, leaseIdleMs: 900_000,
});
const agent = (app: 'claude' | 'codex', sessionId: string) => ({ kind: 'agent-edit-tool' as const, app, sessionId });

test('a clean observation against a complete baseline is fresh, and validates', () => {
  const r = checkFreshness(base(), clean(), NOW);
  assert.equal(r.status, 'fresh');
  assert.deepEqual(r.checksNotRun, []);
  assert.equal(r.checksRun.length, 6);
  assert.equal(validateFreshness(r).ok, true);
});

// Each seed changes exactly one thing; none may come back `fresh`.
const seeds: [string, (b: FreshnessBaseline, o: FreshnessObserved) => void, 'changed' | 'conflicting'][] = [
  ['head moved', (_b, o) => { o.head = { ok: true, value: H2 }; }, 'changed'],
  ['head unreadable', (_b, o) => { o.head = { ok: false, reason: 'git-failed' }; }, 'changed'],
  ['detached head', (_b, o) => { o.head = { ok: true, value: H2 }; o.branch = { ok: true, value: null }; }, 'changed'],
  ['branch switched, descends', (_b, o) => { o.branch = { ok: true, value: 'feature/lab-2' }; }, 'changed'],
  ['branch switched, unrelated history', (_b, o) => { o.branch = { ok: true, value: 'other' }; o.headDescendsFromBaseline = false; }, 'conflicting'],
  ['branch unreadable', (_b, o) => { o.branch = { ok: false, reason: 'git-failed' }; }, 'changed'],
  ['one file differs, explained', (_b, o) => {
    o.treeVsSnapshot = { ok: true, value: ['src/a.ts'] };
    o.filesSinceLedger = { ok: true, value: [{ path: 'src/a.ts', source: agent('claude', 's-1') }] };
  }, 'changed'],
  ['one file differs, unexplained', (_b, o) => { o.treeVsSnapshot = { ok: true, value: ['src/b.ts'] }; }, 'conflicting'],
  ['ten files differ, explained', (_b, o) => {
    const ps = Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`);
    o.treeVsSnapshot = { ok: true, value: ps };
    o.filesSinceLedger = { ok: true, value: ps.map((path) => ({ path, source: agent('claude', 's-1') })) };
  }, 'changed'],
  ['snapshot diff unavailable', (_b, o) => { o.treeVsSnapshot = { ok: false, reason: 'source-unavailable' }; }, 'changed'],
  ['no snapshot baseline', (b) => { b.snapshot = null; }, 'changed'],
  ['file changed by an unknown source', (_b, o) => {
    o.filesSinceLedger = { ok: true, value: [{ path: 'README.md', source: { kind: 'unknown', app: null, sessionId: null } }] };
  }, 'changed'],
  ['file changed by a shell window', (_b, o) => {
    o.filesSinceLedger = { ok: true, value: [{ path: 'gen/out.json', source: { kind: 'agent-shell-window', app: 'codex', sessionId: 's-4' } }] };
  }, 'changed'],
  ['two sources on one file', (_b, o) => {
    o.filesSinceLedger = { ok: true, value: [{ path: 'src/c.ts', source: agent('claude', 's-1') },
      { path: 'src/c.ts', source: { kind: 'unknown', app: null, sessionId: null } }] };
  }, 'conflicting'],
  ['cursor tab edit (attribution BLOCKED, reported as a change)', (_b, o) => {
    o.filesSinceLedger = { ok: true, value: [{ path: 'src/d.ts', source: { kind: 'cursor-tab', app: 'cursor', sessionId: null } }] };
  }, 'changed'],
  ['hub restore', (_b, o) => {
    o.filesSinceLedger = { ok: true, value: [{ path: 'src/e.ts', source: { kind: 'hub-restore', app: null, sessionId: null } }] };
  }, 'changed'],
  ['changes source unavailable', (_b, o) => { o.filesSinceLedger = { ok: false, reason: 'source-unavailable' }; }, 'changed'],
  ['no ledger yet', (b) => { b.ledgerAt = null; }, 'changed'],
  ['new claude records', (_b, o) => { o.newRecords = { ok: true, value: [{ app: 'claude', sessionId: 's-1', count: 3, lastAt: NOW - 10 }] }; }, 'changed'],
  ['new codex records', (_b, o) => { o.newRecords = { ok: true, value: [{ app: 'codex', sessionId: 's-2', count: 1, lastAt: NOW - 10 }] }; }, 'changed'],
  ['new cursor records', (_b, o) => { o.newRecords = { ok: true, value: [{ app: 'cursor', sessionId: 'c-1', count: 7, lastAt: NOW - 10 }] }; }, 'changed'],
  ['records after the caller verified', (b, o) => {
    b.callerVerifiedAt = NOW - 5_000;
    o.newRecords = { ok: true, value: [{ app: 'claude', sessionId: 's-1', count: 2, lastAt: NOW - 1_000 }] };
  }, 'conflicting'],
  ['records unavailable (store gate closed)', (_b, o) => { o.newRecords = { ok: false, reason: 'blocked' }; }, 'changed'],
  ['lease moved to another session', (_b, o) => { o.lease = { ok: true, value: { app: 'codex', sessionId: 's-3', heartbeatAt: NOW } }; }, 'changed'],
  ['lease released', (_b, o) => { o.lease = { ok: true, value: null }; }, 'changed'],
  ['lease acquired where there was none', (b) => { b.lease = null; }, 'changed'],
  ['lease heartbeat stale', (_b, o) => { o.lease = { ok: true, value: { app: 'claude', sessionId: 's-1', heartbeatAt: NOW - 900_000 } }; }, 'changed'],
  ['lease file unreadable', (_b, o) => { o.lease = { ok: false, reason: 'source-unavailable' }; }, 'changed'],
  ['daemon read-only (disk)', (_b, o) => { o.newRecords = { ok: false, reason: 'degraded-read-only' }; }, 'changed'],
  ['no baseline at all', () => {}, 'changed'],
];

test('30 seeded changes: none is reported fresh, each has the expected status, each validates', () => {
  assert.equal(seeds.length, 30);
  let fresh = 0;
  for (const [name, seed, want] of seeds) {
    const b = base(), o = clean();
    seed(b, o);
    const r = checkFreshness(name === 'no baseline at all' ? null : b, o, NOW);
    if (r.status === 'fresh') fresh++;
    assert.equal(r.status, want, name);
    assert.equal(validateFreshness(r).ok, true, name);
  }
  assert.equal(fresh, 0);
});

test('identical changes are grouped and the list is capped at 200 with an overflow entry', () => {
  const o = clean();
  const files = Array.from({ length: 450 }, (_, i) => ({ path: `f/${i}.txt`, source: agent('codex', 's-2') }));
  o.filesSinceLedger = { ok: true, value: [...files, files[0]] };
  const r = checkFreshness(base(), o, NOW);
  assert.equal(r.changes.length, 200);
  assert.equal(r.changes[0].count, 2);                       // f/0.txt twice
  assert.deepEqual(r.changes[199], { kind: 'file-changed', path: null, source: null, count: 251 });
});

test('a check that cannot run is listed with its reason, and the result is never fresh', () => {
  const o = clean();
  o.lease = { ok: false, reason: 'source-unavailable' };
  const r = checkFreshness(base(), o, NOW);
  assert.deepEqual(r.checksNotRun, [{ check: 'lease', reason: 'source-unavailable' }]);
  assert.equal(r.status, 'changed');
});

test('the validator rejects a fresh result with gaps and a conflicting result without conflicts', () => {
  const r = checkFreshness(base(), clean(), NOW);
  assert.equal(validateFreshness({ ...r, checksRun: r.checksRun.slice(1), checksNotRun: [{ check: 'head', reason: 'git-failed' }] }).ok, false);
  assert.equal(validateFreshness({ ...r, status: 'conflicting' }).ok, false);
});
