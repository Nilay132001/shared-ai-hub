// packages/daemon/test/snapshots/triggers.test.ts — master plan 6.2 trigger matrix: M2 spool events (m2-formats §1,
// no command text) × tool classes → trigger kinds and pins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { worktreeId } from '../../../core/src/ids.ts';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { parseSpoolPayload, toolClass, triggersFromSpool, worktreeRootOf } from '../../src/snapshots/triggers.ts';
import type { SpoolEventView } from '../../src/snapshots/triggers.ts';

const WT = 'a'.repeat(64);
const ev = (o: Partial<SpoolEventView>): SpoolEventView => ({ id: 'e'.repeat(64), at: 1_700_000_000_000, app: 'claude',
  session: { app: 'claude', sessionId: 's-1' }, event: 'PreToolUse', worktree: WT, cwd: '/Users/fake/dev/lab-repo', tool: null,
  decision: 'allow', paths: [], clone: null, flags: [], ...o });

test('tool classes', () => {
  for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']) assert.equal(toolClass(t), 'edit');
  for (const t of ['Bash', 'shell', 'exec_command']) assert.equal(toolClass(t), 'shell');
  for (const t of ['Read', 'Grep', 'Glob', 'mcp__aihub__takeover_task', null]) assert.equal(toolClass(t), 'none');
});

test('trigger matrix: event × tool class × decision', () => {
  const kinds = (e: SpoolEventView) => triggersFromSpool(e, '/w').map((p) => p.trigger.kind);
  const cases: [Partial<SpoolEventView>, string[]][] = [
    [{ event: 'SessionStart' }, ['session-start']],
    [{ event: 'SessionEnd' }, ['session-end']],
    [{ event: 'Stop' }, ['turn-end']],
    [{ event: 'PreToolUse', tool: 'Edit', clone: 'clones/k/01ARZ3NDEKTSV4RRFFQ69G5FAV', paths: ['/w/a.ts'] }, ['pre-agent-edit']],
    [{ event: 'PostToolUse', tool: 'Edit' }, ['post-agent-edit']],
    [{ event: 'PostToolUse', tool: 'apply_patch', app: 'codex', session: { app: 'codex', sessionId: 'c' } }, ['post-agent-edit']],
    [{ event: 'PreToolUse', tool: 'Bash' }, ['pre-shell']],
    [{ event: 'PostToolUse', tool: 'Bash' }, ['post-shell']],
    [{ event: 'PreToolUse', tool: 'Read' }, []],
    [{ event: 'PostToolUse', tool: 'mcp__x__y' }, []],
    [{ event: 'UserPromptSubmit' }, []],
    [{ event: 'PreToolUse', tool: 'Edit', decision: 'deny' }, []],
    [{ event: 'PostToolUse', tool: 'Edit', worktree: null }, []],
  ];
  for (const [o, want] of cases) assert.deepEqual(kinds(ev(o)), want, JSON.stringify(o));
});

test('risky flag pins the pre-shell capture; secret path refs never reach a trigger', () => {
  const [p] = triggersFromSpool(ev({ tool: 'Bash', flags: ['risky:git-reset-hard', 'tainted'] }), '/w');
  assert.deepEqual(p.pin, { reason: 'pre-risky-command', task: null });
  const [q] = triggersFromSpool(ev({ tool: 'Write', clone: 'clones/k/u', paths: ['/w/a.ts', `secret:${'f'.repeat(64)}`] }), '/w');
  assert.deepEqual(q.trigger.paths, ['/w/a.ts']);
  assert.deepEqual(q.clonePaths, ['/w/a.ts']);
  assert.equal(q.trigger.cloneRef, 'clones/k/u');
  assert.deepEqual(q.trigger.session, { app: 'claude', sessionId: 's-1' });
});

test('worktreeRootOf: canonical root whose sha256 equals the event worktree; anything else null', () => {
  const root = realpathSync.native(initRepo('wtroot'));
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  assert.equal(worktreeRootOf(join(root, 'src', 'deep'), worktreeId(root)), root);
  assert.equal(worktreeRootOf(join(root, 'src'), 'b'.repeat(64)), null, 'id mismatch');
  assert.equal(worktreeRootOf('relative/dir', worktreeId(root)), null);
  assert.equal(worktreeRootOf(join(root, 'missing'), worktreeId(root)), null);
  const link = join(makeTempRoot('wtlink'), 'ln');
  symlinkSync(join(root, 'src'), link);
  assert.equal(worktreeRootOf(link, worktreeId(root)), root, 'symlinked cwd resolves to the real root');
});

test('parseSpoolPayload: the M2 example record parses; malformed payloads are null', () => {
  const line = '{"v":1,"id":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","at":1700000000123,"app":"claude","session":{"app":"claude","sessionId":"s-1","transcriptPath":"/Users/fake/transcripts/s-1.jsonl"},"event":"PreToolUse","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","cwd":"/Users/fake/dev/lab-repo","tool":"Edit","shape":["tool_input.file_path:string","tool_name:string"],"decision":"allow","reason":null,"paths":["/Users/fake/dev/lab-repo/src/ünïcode \\"q\\".ts"],"clone":"clones/0a0884c0cc0310db286cf608e2dcdd0a163123104f1978dda0e6cd7e390efdd3/01ARZ3NDEKTSV4RRFFQ69G5FAV","flags":["stale-stat-only"],"hook":{"pid":4242,"durMs":7}}';
  const e = parseSpoolPayload(line)!;
  assert.equal(e.tool, 'Edit'); assert.equal(e.paths[0], '/Users/fake/dev/lab-repo/src/ünïcode "q".ts');
  assert.equal(parseSpoolPayload('{"v":2}'), null);
  assert.equal(parseSpoolPayload('not json'), null);
  assert.equal(parseSpoolPayload(line.replace('"paths":[', '"paths":[1,')), null);
});
