import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync, readFileSync } from 'node:fs';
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

test('reaps a descendant that left the process group and reports it as a survivor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-'));
  const pidFile = join(dir, 'pid');
  const script = `const c=require('node:child_process').spawn('sleep',['31'],{detached:true,stdio:'ignore'});` +
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();setTimeout(()=>{},30000);`;
  const res = await runApp({ cmd: 'node', args: ['-e', script], cwd: dir, env: process.env, timeoutMs: 1000, log: join(dir, 'log') });
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(res.survivors.includes(pid));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100)); // killed process may linger as a zombie until init reaps it
  assert.equal(alive(), false);
});

test('a missing binary resolves with an error instead of crashing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-'));
  const res = await runApp({ cmd: 'lab-no-such-binary', args: [], cwd: dir, env: process.env, timeoutMs: 1000, log: join(dir, 'log') });
  assert.equal(res.exitCode, null);
  assert.equal(res.signal, null);
  assert.match(res.error ?? '', /ENOENT/);
});

test('times out with SIGKILL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-'));
  const res = await runApp({ cmd: 'sleep', args: ['30'], cwd: dir, env: process.env, timeoutMs: 500, log: join(dir, 'log') });
  assert.equal(res.signal, 'SIGKILL');
});
