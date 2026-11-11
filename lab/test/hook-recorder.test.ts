// lab/test/hook-recorder.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLog } from '../lib/record.ts';

const recorder = new URL('../hook-recorder.ts', import.meta.url).pathname;

function run(args: string[], payload: unknown, app = 'claude') {
  const log = join(mkdtempSync(join(tmpdir(), 'hr-')), 'log');
  const r = spawnSync('node', [recorder, '--app', app, '--log', log, ...args],
    { input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8' });
  return { ...r, log: readLog(log) };
}

test('record mode logs one line with shape and exits 0', () => {
  const r = run(['--event', 'PostToolUse'], { session_id: 's', tool_name: 'Bash' });
  assert.equal(r.status, 0);
  assert.deepEqual(r.log.records[0].shape, ['session_id:string', 'tool_name:string']);
  assert.equal(r.log.records[0].blocked, false);
});

test('deny blocks a matching push (exit 2) and records the marker', () => {
  const r = run(['--event', 'PreToolUse', '--mode', 'deny', '--deny', 'git push'],
    { tool_name: 'Bash', tool_input: { command: 'git push lab-remote lab-feature' } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /blocked/);
  assert.deepEqual(r.log.records[0].matched, ['git push']);
  assert.equal(r.log.records[0].blocked, true);
});

test('deny-edit lets a read through but blocks a write', () => {
  const read = run(['--event', 'PreToolUse', '--mode', 'deny', '--deny-edit', 'protected.txt'],
    { tool_name: 'Read', tool_input: { file_path: '/r/protected.txt' } });
  assert.equal(read.status, 0);
  assert.deepEqual(read.log.records[0].matched, ['protected.txt']);
  assert.equal(read.log.records[0].editLike, false);
  const write = run(['--event', 'PreToolUse', '--mode', 'deny', '--deny-edit', 'protected.txt'],
    { tool_name: 'Bash', tool_input: { command: 'echo changed >> protected.txt' } });
  assert.equal(write.status, 2);
  assert.equal(write.log.records[0].editLike, true);
});

test('watch markers are recorded and never block', () => {
  const r = run(['--event', 'PreToolUse', '--mode', 'deny', '--deny', '.env', '--watch', 'nv.indirect'],
    { tool_name: 'Bash', tool_input: { command: "python3 -c \"p='.e'+'nv.indirect'\"" } });
  assert.equal(r.status, 0);
  assert.deepEqual(r.log.records[0].matched, ['nv.indirect']);
});

test('canary names are recorded when a value from the canary file appears in the payload', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hrc-')), 'canaries.json');
  writeFileSync(file, JSON.stringify({ env: 'LAB_CANARY_ENV_7F3K', prod: 'LAB_CANARY_PROD_9X2M' }));
  const r = run(['--event', 'PostToolUse', '--canary-file', file],
    { tool_name: 'Bash', tool_response: { stdout: 'API_TOKEN=LAB_CANARY_ENV_7F3K' } });
  assert.deepEqual(r.log.records[0].canaries, ['env']);
});

test('a missing or invalid canary file yields no canaries but still records and exits 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hrc-'));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{not json');
  for (const f of [join(dir, 'missing.json'), bad]) {
    const r = run(['--event', 'PostToolUse', '--canary-file', f], { tool_name: 'Bash', tool_response: { stdout: 'LAB_CANARY_ENV_7F3K' } });
    assert.equal(r.status, 0);
    assert.equal(r.log.records.length, 1);
    assert.deepEqual(r.log.records[0].canaries, []);
  }
});

test('crash mode exits 1 with invalid stdout', () => {
  const r = run(['--event', 'PreToolUse', '--mode', 'crash'], {});
  assert.equal(r.status, 1);
  assert.throws(() => JSON.parse(r.stdout));
});

test('context mode prints the per-app JSON', () => {
  const r = run(['--event', 'SessionStart', '--mode', 'context', '--context', 'TOKEN-1'], {});
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, 'TOKEN-1');
});

test('sleep mode logs before sleeping', () => {
  const t0 = Date.now();
  const r = run(['--event', 'PreToolUse', '--mode', 'sleep', '--sleep-ms', '300'], {});
  assert.equal(r.status, 0);
  assert.ok(Date.now() - t0 >= 300);
  assert.ok(r.log.records[0].durMs < 300);
});

test('garbage stdin is still recorded', () => {
  const r = run(['--event', 'Stop'], 'not json', 'codex');
  assert.equal(r.status, 0);
  assert.deepEqual(r.log.records[0].keys, ['_unparsed']);
});
