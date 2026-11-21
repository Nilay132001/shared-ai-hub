// packages/core/test/types.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { HubEvent, SessionRef, Provenance, EventId, WorktreeId } from '../src/types.ts';
import { APPS, ACCESS_LEVELS, HOOK_DECISIONS, WORK_ITEM_STATES, isApp, isAccessLevel } from '../src/types.ts';

const src = fileURLToPath(new URL('../src/types.ts', import.meta.url));

test('types.ts passes node --check', () => {
  execFileSync(process.execPath, ['--check', src]);
});

test('value lists match the spec vocabularies', () => {
  assert.deepEqual([...APPS], ['claude', 'codex', 'cursor']);
  assert.deepEqual([...ACCESS_LEVELS], ['restricted', 'internal', 'open']);
  assert.deepEqual([...WORK_ITEM_STATES], ['done', 'probably-done', 'uncertain', 'remaining']);
  assert.deepEqual([...HOOK_DECISIONS], ['allow', 'deny', 'context']);
});

test('guards accept members only', () => {
  assert.equal(isApp('codex'), true);
  assert.equal(isApp('vscode'), false);
  assert.equal(isApp(1), false);
  assert.equal(isAccessLevel('restricted'), true);
  assert.equal(isAccessLevel('public'), false);
});

test('a HubEvent with provenance is constructible from the exported types', () => {
  const session: SessionRef = { app: 'claude', sessionId: 's-1', transcriptPath: null };
  const prov: Provenance = { kind: 'recorded', source: session, recordId: 'r-1', verified: true };
  const ev: HubEvent = { v: 1, id: 'e' as EventId, at: 1, app: 'claude', session, event: 'PreToolUse',
    worktree: 'w' as WorktreeId, cwd: '/tmp/x', tool: 'Bash', shape: ['tool_name:string'],
    decision: 'deny', reason: 'git-push-protected', paths: [], clone: null, flags: [], hook: { pid: 1, durMs: 3 },
    agent: { pid: 4321, startMs: 1_700_000_000_000 } };
  assert.equal(ev.session.sessionId, prov.source.sessionId);
});
