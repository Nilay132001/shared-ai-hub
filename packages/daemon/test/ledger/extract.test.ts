// packages/daemon/test/ledger/extract.test.ts — M8 Task 8.3: extractors per app; taint and policy withhold text;
// every item has a source and passes the store; no inferred item is recorded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLedgerItem } from '../../../core/src/contracts/ledger.ts';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { extractCommits, extractDiff, extractFromRecords, isTestCommand, summaryLineOf } from '../../src/ledger/extract.ts';
import type { TaskId } from '../../../core/src/types.ts';
import { claudeRecords, codexRecords, ctx, cursorRecords, db, R, W } from './fixtures.ts';

const T = 'TASKX' as TaskId;

test('Claude: verbatim (redacted) request, ExitPlanMode plan + 2 steps, npm test with exit code and summary line from the transient output', () => {
  const items = extractFromRecords(claudeRecords, ctx(T));
  assert.deepEqual(items.map((i) => i.kind), ['user-request', 'plan', 'plan-step', 'plan-step', 'test-run']);
  assert.deepEqual(items[0].body, { kind: 'user-request', text: 'Fix the login retry for LAB-123. Token [REDACTED] is fake.' });
  assert.deepEqual(items[4].body, { kind: 'test-run', command: 'npm test', exitCode: 1, summaryLine: '1 failing' });
  assert.equal(JSON.stringify(items).includes('AssertionError'), false);   // tool output itself is never stored
  assert.equal(items[4].sources.length, 2);
  assert.deepEqual(items.map((i) => i.provenance), ['recorded', 'recorded', 'declared', 'declared', 'recorded']);   // steps = agent claims (P8)
  for (const i of items) assert.equal(parseLedgerItem(i).ok, true);
  assert.ok(items[2].sources.some((x) => x.kind === 'declaration'));
  assert.equal((items[2].body as { planId: string }).planId, items[1].id);
});

test('Codex: update_plan statuses kept; pytest via python -m with cd prefix is a test run', () => {
  const items = extractFromRecords(codexRecords, ctx(T));
  assert.deepEqual(items.filter((i) => i.kind === 'plan-step').map((i) => (i.body as { status: string }).status), ['completed', 'in_progress', 'pending']);
  const tr = items.find((i) => i.kind === 'test-run')!;
  assert.deepEqual(tr.body, { kind: 'test-run', command: 'cd lab && python3 -m pytest -q', exitCode: 0, summaryLine: '14 passed in 0.12s' });
});

test('Cursor: .plan.md plan with path; a test command without recorded output has exitCode null', () => {
  const items = extractFromRecords(cursorRecords, ctx(T));
  assert.deepEqual((items[1].body as { format: string; path: string }).format, 'cursor-plan-md');
  assert.deepEqual(items.find((i) => i.kind === 'test-run')!.body, { kind: 'test-run', command: 'npx vitest run', exitCode: null, summaryLine: null });
});

test('tainted records and metadata-only projects keep the item but withhold every free text', () => {
  const tainted = claudeRecords.map((r) => ({ ...r, tainted: true }));
  for (const items of [extractFromRecords(tainted, ctx(T)), extractFromRecords(claudeRecords, ctx(T, { contentAllowed: false }))]) {
    assert.equal(items.length, 5);
    for (const i of items) {
      const b = i.body as Record<string, unknown>;
      for (const k of ['text', 'command', 'summaryLine']) if (k in b) assert.equal(b[k], null, `${i.kind}.${k}`);
    }
  }
  assert.ok(extractFromRecords(tainted, ctx(T)).every((i) => i.taint.tainted));
});

test('summaryLineOf: the last runner summary line, or null', () => {
  const cases: [string | null, string | null][] = [
    ['collected 3 items\n3 passed in 0.01s', '3 passed in 0.01s'],
    ['ℹ tests 5\nℹ pass 5\nℹ fail 0\nℹ duration_ms 3', 'ℹ fail 0'],
    ['Tests:       1 failed, 4 passed, 5 total', 'Tests:       1 failed, 4 passed, 5 total'],
    ['ok  \texample.com/x\t0.01s', 'ok  \texample.com/x\t0.01s'.trim()],
    ['test result: ok. 4 passed; 0 failed', 'test result: ok. 4 passed; 0 failed'],
    ['✔ Test run with 15 tests in 0 suites passed after 1 seconds.', '✔ Test run with 15 tests in 0 suites passed after 1 seconds.'],
    ['compiling…\ndone', null],
    [null, null],
  ];
  for (const [out, want] of cases) assert.equal(summaryLineOf(out), want, String(out));
  assert.equal(summaryLineOf('1 passed ' + 'x'.repeat(500))?.length, 200);
});

test('isTestCommand', () => {
  for (const c of ['npm test', 'pnpm run test', 'node --test x', 'pytest -q', 'go test ./...', 'swift test', 'cargo test', 'npx jest', 'sh scripts/check.sh', 'make check', 'cd a && yarn test'])
    assert.ok(isTestCommand(c), c);
  for (const c of ['npm install', 'git status', 'cat test.txt', 'echo testing', 'mytest'])
    assert.ok(!isTestCommand(c), c);
});

test('commits are recorded; diffs are recorded only when every attribution is exact, else inferred', () => {
  const [c] = extractCommits([{ sha: 'abc1234', subject: 'LAB-123: retry', at: 5 }], ctx(T));
  assert.equal(c.provenance, 'recorded');
  const att = (id: string, confidence: 'exact' | 'window', path: string, over: Partial<AttributionV1> = {}): AttributionV1 => ({ v: 1, id: id as never, worktree: W as never, path, at: 1,
    change: 'modified', contentSha256: null, blob: null, confidence, candidates: [], revertOf: null, conflict: null,
    source: confidence === 'exact' ? { kind: 'agent-edit-tool', app: 'claude', sessionId: 's-1', spoolEventId: 'e'.repeat(64) as never, tool: 'Edit' }
      : { kind: 'agent-shell-window', app: 'codex', sessionId: 'c-1', spoolEventId: 'f'.repeat(64) as never, tool: 'exec_command' },
    evidence: confidence === 'exact' ? ['e'.repeat(64) as never, 'd'.repeat(64) as never] : ['f'.repeat(64) as never], ...over });
  assert.equal(extractDiff([att('01JC0000000000000000000A01', 'exact', 'b.ts'), att('01JC0000000000000000000A02', 'exact', 'a.ts')], ctx(T))!.provenance, 'recorded');
  // Pre-only evidence, or a competing candidate, never makes a diff recorded (review M8-I3)
  assert.equal(extractDiff([att('01JC0000000000000000000A05', 'exact', 'a.ts', { evidence: ['e'.repeat(64) as never] })], ctx(T))!.provenance, 'inferred');
  assert.equal(extractDiff([att('01JC0000000000000000000A06', 'exact', 'a.ts', { candidates: [{ kind: 'hub-restore', snapshot: '01JC0000000000000000000S01' as never }] })], ctx(T))!.provenance, 'inferred');
  const mixed = extractDiff([att('01JC0000000000000000000A03', 'exact', 'a.ts'), att('01JC0000000000000000000A04', 'window', 'a.ts')], ctx(T))!;
  assert.equal(mixed.provenance, 'inferred');
  assert.deepEqual((mixed.body as { paths: string[] }).paths, ['a.ts']);
  assert.equal(extractDiff([], ctx(T)), null);
});

test('acceptance: 0 inferred items stored as recorded, 100 % with a source, across every extractor and app', () => {
  const t = db();
  try {
    t.store.openTask(T, { repoId: R, worktree: W, branch: 'b' }, null, 1);
    const all = [...extractFromRecords([...claudeRecords, ...codexRecords, ...cursorRecords], ctx(T)),
      ...extractCommits([{ sha: 'abc1234', subject: 's', at: 1 }], ctx(T))];
    for (const i of all) t.store.insert(i);
    assert.equal(t.store.itemsWithoutSource(), 0);
    assert.equal(t.store.recordedWithoutPrimary(), 0);
    assert.equal(t.store.recordedDerivedWithoutConfirmation(), 0);
    assert.equal(t.store.textInImmutableRows(), 0);
    assert.equal(t.store.items(T).length, all.length);
  } finally { t.done(); }
});
