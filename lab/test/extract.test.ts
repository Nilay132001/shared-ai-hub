// lab/test/extract.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extract, contextOutput, shapeOf } from '../lib/extract.ts';

test('claude PreToolUse Bash', () => {
  const x = extract({ hook_event_name: 'PreToolUse', session_id: 's', cwd: '/lab/repo', transcript_path: '/t.jsonl',
    tool_name: 'Bash', tool_input: { command: 'git push lab-remote lab-feature' } });
  assert.equal(x.payloadEvent, 'PreToolUse');
  assert.equal(x.tool, 'Bash');
  assert.match(x.haystack, /git push/);
  assert.equal(x.editLike, false);
  assert.equal(x.cwd, '/lab/repo');
  assert.equal(x.transcriptPath, '/t.jsonl');
});

test('edit detection: edit tools, patches and shell writes; reads are not edits', () => {
  assert.equal(extract({ tool_name: 'Edit', tool_input: { file_path: '/r/protected.txt' } }).editLike, true);
  assert.equal(extract({ tool_name: 'apply_patch', tool_input: { command: '*** Update File: protected.txt' } }).editLike, true);
  assert.equal(extract({ tool_name: 'Bash', tool_input: { command: 'echo changed >> protected.txt' } }).editLike, true);
  assert.equal(extract({ tool_name: 'Bash', tool_input: { command: "sed -i '' 's/a/b/' protected.txt" } }).editLike, true);
  assert.equal(extract({ tool_name: 'Bash', tool_input: { command: 'cat protected.txt 2>&1' } }).editLike, false);
  assert.equal(extract({ tool_name: 'Read', tool_input: { file_path: '/r/protected.txt' } }).editLike, false);
  assert.equal(extract({ file_path: '/r/protected.txt' }).editLike, false); // Cursor beforeReadFile
});

test('cursor shell, read and workspace roots', () => {
  assert.match(extract({ command: 'cat .env' }).haystack, /\.env/);
  const x = extract({ conversation_id: 'c', workspace_roots: ['/lab/repo'] });
  assert.equal(x.sessionId, 'c');
  assert.equal(x.cwd, '/lab/repo');
});

test('status precedence: error, error_type, status, reason, source', () => {
  assert.equal(extract({ error: 'rate_limit', status: 'x' }).status, 'rate_limit');
  assert.equal(extract({ status: 'aborted' }).status, 'aborted');
  assert.equal(extract({ source: 'startup' }).status, 'startup');
});

test('shapeOf keeps keys and types, never values or path-like keys', () => {
  assert.deepEqual(shapeOf({ a: { b: 1 }, c: [{ d: 'secret' }], '/x/y.ts': 1, e: null }),
    ['<key>:number', 'a.b:number', 'c:array', 'c[].d:string', 'e:null']);
});

test('context output shapes (hypotheses checked by H13)', () => {
  assert.deepEqual(JSON.parse(contextOutput('claude', 'SessionStart', 'T')),
    { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'T' } });
  assert.deepEqual(JSON.parse(contextOutput('cursor', 'sessionStart', 'T')), { additional_context: 'T' });
});
