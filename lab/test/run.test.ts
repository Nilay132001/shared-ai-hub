import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runApp } from '../lib/run.ts';
import { encodeLine } from '../lib/record.ts';
import { rec } from './helpers.ts';

test('kills the process group when the trigger fires', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-'));
  const log = join(dir, 'log');
  setTimeout(() => appendFileSync(log, encodeLine(rec('PreToolUse', Date.now(), 1, { tool: 'Bash' }))), 300);
  const res = await runApp({ cmd: 'sh', args: ['-c', 'sleep 30 & wait'], cwd: dir, env: process.env, timeoutMs: 10_000, log,
    trigger: { when: (rs) => rs.some((x) => x.event === 'PreToolUse'), action: 'sigkill' } });
  assert.equal(res.triggered, true);
  assert.ok(res.durationMs < 5000);
});

test('does not hang when a grandchild keeps the pipes open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-'));
  const res = await runApp({ cmd: 'sh', args: ['-c', 'sleep 30 &'], cwd: dir, env: process.env, timeoutMs: 20_000, log: join(dir, 'log') });
  assert.ok(res.durationMs < 5000);
});

test('times out with SIGKILL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-'));
  const res = await runApp({ cmd: 'sleep', args: ['30'], cwd: dir, env: process.env, timeoutMs: 500, log: join(dir, 'log') });
  assert.equal(res.signal, 'SIGKILL');
});
