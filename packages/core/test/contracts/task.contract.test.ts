// packages/core/test/contracts/task.contract.test.ts — M8 Task 8.1: ticket parsing and resolveTask (ambiguous → asks).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTask, ticketKeys } from '../../src/contracts/task.ts';
import type { TaskIdentityV1, TaskKey } from '../../src/contracts/task.ts';

const R = 'r'.repeat(64), W = 'w'.repeat(64);
const key = (branch: string | null, repoId = R): TaskKey => ({ repoId, worktree: W, branch });
const task = (id: string, k: TaskKey, ticket: string | null, status: 'active' | 'closed' = 'active'): TaskIdentityV1 =>
  ({ v: 1, id: id as never, key: k, ticket: ticket ? { key: ticket, from: 'branch', source: null } : null, status, openedAt: 1, closedAt: status === 'closed' ? 2 : null });

test('ticketKeys', () => {
  assert.deepEqual(ticketKeys('feature/LAB-123_login', 'branch'), ['LAB-123']);
  assert.deepEqual(ticketKeys('LAB-1 and LAB-1 and AB-22', 'prompt'), ['LAB-1', 'AB-22']);
  assert.deepEqual(ticketKeys('lab-123 X-1 LAB-0 utf-8 SHA-256 UTF-8 RFC-7231 ISO-8601 LAB-1234567', 'commit'), ['LAB-1234567']);
  assert.deepEqual(ticketKeys('LAB-1 OPS-2 SHA-256', 'prompt', { prefixes: ['OPS'] }), ['OPS-2']);
  assert.deepEqual(ticketKeys('main', 'branch'), []);
});

test('rules: new, resolved, and every ambiguous reason', () => {
  const cases: [string, Parameters<typeof resolveTask>[0], TaskIdentityV1[], string][] = [
    ['new without ticket', { key: key('main'), tickets: [] }, [], 'new'],
    ['new with branch ticket', { key: key('LAB-1-x'), tickets: [{ key: 'LAB-1', from: 'branch' }] }, [], 'new'],
    ['resolved same branch', { key: key('f'), tickets: [] }, [task('T1', key('f'), null)], 'resolved'],
    ['resolved same ticket', { key: key('f'), tickets: [{ key: 'LAB-1', from: 'branch' }] }, [task('T1', key('f'), 'LAB-1')], 'resolved'],
    ['prompt mentions another ticket: branch wins', { key: key('f'), tickets: [{ key: 'LAB-1', from: 'branch' }, { key: 'LAB-9', from: 'prompt' }] }, [task('T1', key('f'), 'LAB-1')], 'resolved'],
    ['worktree-reused', { key: key('f'), tickets: [] }, [task('T1', key('f', 'x'.repeat(64)), null)], 'ambiguous:worktree-reused'],
    ['multiple-tickets in commits', { key: key('f'), tickets: [{ key: 'LAB-1', from: 'commit' }, { key: 'LAB-2', from: 'commit' }] }, [], 'ambiguous:multiple-tickets'],
    ['ticket-conflicts-branch (commits)', { key: key('LAB-1'), tickets: [{ key: 'LAB-1', from: 'branch' }, { key: 'LAB-2', from: 'commit' }] }, [], 'ambiguous:ticket-conflicts-branch'],
    ['ticket-conflicts-branch (task)', { key: key('f'), tickets: [{ key: 'LAB-2', from: 'branch' }] }, [task('T1', key('f'), 'LAB-1')], 'ambiguous:ticket-conflicts-branch'],
    ['detached-head', { key: key(null), tickets: [] }, [task('T1', key('f'), null)], 'ambiguous:detached-head'],
    ['branch-renamed', { key: key('g'), tickets: [] }, [task('T1', key('f'), null)], 'ambiguous:branch-renamed'],
    ['closed-task-matches', { key: key('f'), tickets: [] }, [task('T0', key('f'), null, 'closed')], 'ambiguous:closed-task-matches'],
    ['detached head, no task → new', { key: key(null), tickets: [] }, [], 'new'],
    ['another worktree\'s task is ignored', { key: key('f'), tickets: [] }, [{ ...task('T9', key('f'), null), key: { repoId: R, worktree: 'z'.repeat(64), branch: 'f' } }], 'new'],
  ];
  for (const [name, input, existing, want] of cases) {
    const r = resolveTask(input, existing);
    assert.equal(r.kind === 'ambiguous' ? `ambiguous:${r.reason}` : r.kind, want, name);
    if (r.kind === 'ambiguous') assert.ok(Array.isArray(r.candidates) && Array.isArray(r.tickets), name);
  }
  const n = resolveTask({ key: key('LAB-7'), tickets: [{ key: 'LAB-7', from: 'branch' }, { key: 'LAB-7', from: 'commit' }] }, []);
  assert.deepEqual(n, { kind: 'new', key: key('LAB-7'), ticket: { key: 'LAB-7', from: 'branch' } });
});
