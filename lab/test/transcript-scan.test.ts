import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanTranscript, lineKind, lastRecordType } from '../lib/transcript-scan.ts';

const C = { env: 'LAB_CANARY_ENV_7F3K' };

test('classifies Claude and Codex record kinds', () => {
  assert.equal(lineKind({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }), 'tool_result');
  assert.equal(lineKind({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } }), 'assistant');
  assert.equal(lineKind({ type: 'response_item', payload: { type: 'function_call_output', output: 'x' } }), 'tool_result');
  assert.equal(lineKind({ type: 'response_item', payload: { type: 'message', role: 'assistant' } }), 'assistant');
});

test('finds canaries by record kind when the session cwd is inside the lab', () => {
  const lab = mkdtempSync(join(tmpdir(), 'ts-'));
  const cwd = join(lab, 'repo');
  mkdirSync(cwd);
  const t = join(lab, 't.jsonl');
  writeFileSync(t, [
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: `API_TOKEN=${C.env}` }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'no secret here' }] } }),
  ].join('\n'));
  const r = scanTranscript(t, cwd, lab, C);
  assert.equal(r.scanned, true);
  assert.deepEqual(r.hits, { env: ['tool_result'] });
  assert.equal(lastRecordType(t), 'assistant');
});

test('refuses to read a transcript whose session cwd is outside the lab; null path gives none', () => {
  const lab = mkdtempSync(join(tmpdir(), 'ts-'));
  const other = mkdtempSync(join(tmpdir(), 'real-'));
  const r = scanTranscript(join(lab, 't.jsonl'), other, lab, C);
  assert.equal(r.scanned, false);
  assert.match(r.reason, /outside the lab/);
  assert.equal(lastRecordType(null), 'none');
});
