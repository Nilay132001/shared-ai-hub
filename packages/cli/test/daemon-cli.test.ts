// CLI tests run with a fake HOME and a temp AIHUB_HOME, and never pass --approve without --launch-agents-dir, so the
// real ~/Library/LaunchAgents and launchctl are never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aihub-cli-')));
const run = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('aihub daemon install without --approve is a dry run (exit 2) and names the launchctl step it would run', () => {
  const fakeHome = tmp();
  const r = run(['daemon', 'install'], { HOME: fakeHome, AIHUB_HOME: tmp() });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /dry run/);
  assert.match(r.stdout, /would: launchctl bootstrap gui\/\d+ /);
  assert.equal(existsSync(join(fakeHome, 'Library')), false);
});

test('aihub daemon install --approve --launch-agents-dir <temp> writes only there; uninstall moves it to backups', () => {
  const dir = join(tmp(), 'LaunchAgents');
  const env = { HOME: tmp(), AIHUB_HOME: tmp() };
  const i = run(['daemon', 'install', '--approve', '--launch-agents-dir', dir], env);
  assert.equal(i.status, 0, i.stderr);
  assert.match(i.stdout, /not loaded: not the real LaunchAgents dir/);
  assert.ok(existsSync(join(dir, 'local.aihub.aihubd.plist')));
  const u = run(['daemon', 'uninstall', '--approve', '--launch-agents-dir', dir], env);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(existsSync(join(dir, 'local.aihub.aihubd.plist')), false);
  assert.ok(existsSync(join(env.AIHUB_HOME, 'backups', 'launchd')));
});

test('bad usage exits 64', () => {
  assert.equal(run(['daemon', 'start'], { HOME: tmp(), AIHUB_HOME: tmp() }).status, 64);
  assert.equal(run(['daemon', 'install', '--bogus'], { HOME: tmp(), AIHUB_HOME: tmp() }).status, 64);
});

test('--launch-agents-dir with a missing value or a value starting with -- is a usage error (64)', () => {
  const env = { HOME: tmp(), AIHUB_HOME: tmp() };
  assert.equal(run(['daemon', 'install', '--launch-agents-dir'], env).status, 64);
  assert.equal(run(['daemon', 'install', '--launch-agents-dir', '--approve'], env).status, 64);
});

test('M10: with no daemon, `aihub status` exits 69 (hub offline), `aihub health` exits 20, a reserved root exits 64', () => {
  const home = mkdtempSync(join(tmpdir(), 'm10c-'));
  const run = (...a: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url)), ...a],
    { env: { ...process.env, AIHUB_HOME: home, HOME: tmp() }, encoding: 'utf8' });
  assert.equal(run('status').status, 69);
  assert.match(run('status').stderr, /hub offline/);
  assert.equal(run('health', '--app', 'codex').status, 20);
  assert.equal(run('restore').status, 64);
});
