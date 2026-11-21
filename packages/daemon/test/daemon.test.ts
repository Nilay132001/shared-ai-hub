import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { daemonPaths, MAX_SOCKET_PATH_BYTES } from '../src/daemon-paths.ts';
import { registerComponentRpc, startDaemon } from '../src/daemon.ts';
import type { DaemonComponent } from '../src/daemon.ts';
import { RpcCallError } from '../src/client.ts';
import { rpcCall } from '../src/client.ts';
import { latencyBound, spawnDaemon, tempHome, waitForPing } from './helpers.ts';

test('daemonPaths: everything under the home; an over-long socket path is refused', () => {
  const p = daemonPaths('/tmp/h');
  assert.equal(p.socket, '/tmp/h/run/aihubd.sock');
  assert.equal(p.lockFile, '/tmp/h/run/aihubd.lock');
  assert.equal(p.logFile, '/tmp/h/logs/aihubd.log');
  assert.equal(p.spoolFile, '/tmp/h/spool/events.ndjson');
  assert.throws(() => daemonPaths('/' + 'x'.repeat(MAX_SOCKET_PATH_BYTES)), /over the macOS limit/);
});

test('aihubd: ping and status over a 0600 socket; second start exits 3; SIGTERM stops it', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const a = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    assert.equal(statSync(p.socket).mode & 0o777, 0o600);
    assert.equal(statSync(p.run).mode & 0o777, 0o700);
    const pong = await rpcCall(p.socket, 'ping') as { pong: boolean; pid: number };
    assert.equal(pong.pong, true);
    assert.equal(pong.pid, a.child.pid);
    const st = await rpcCall(p.socket, 'status') as { pid: number; home: string; version: string };
    assert.equal(st.pid, a.child.pid);
    assert.equal(st.home, home);
    assert.equal(readFileSync(p.pidFile, 'utf8'), `${a.child.pid}\n`);

    const b = spawnDaemon(home);
    assert.equal(await b.exited, 3);
    assert.match(b.stderr(), /already running/);
    assert.equal(((await rpcCall(p.socket, 'ping')) as { pid: number }).pid, a.child.pid, 'first daemon still serving');
  } finally {
    a.child.kill('SIGTERM');
  }
  assert.equal(await a.exited, 0);
  const log = readFileSync(p.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.map((l) => l.msg), ['started', 'stopped']);
});

test('aihubd: after kill -9 the lock is free and a new daemon replaces the stale socket', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const a = spawnDaemon(home);
  await waitForPing(p.socket);
  a.child.kill('SIGKILL');
  await a.exited;
  const b = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    assert.equal(((await rpcCall(p.socket, 'ping')) as { pid: number }).pid, b.child.pid);
  } finally {
    b.child.kill('SIGTERM');
  }
  assert.equal(await b.exited, 0);
});

test('aihubd: five simultaneous starts → exactly one keeps running', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const all = Array.from({ length: 5 }, () => spawnDaemon(home));
  await waitForPing(p.socket);
  const winner = ((await rpcCall(p.socket, 'ping')) as { pid: number }).pid;
  const losers = all.filter((s) => s.child.pid !== winner);
  assert.equal(losers.length, 4);
  assert.deepEqual(await Promise.all(losers.map((s) => s.exited)), [3, 3, 3, 3]);
  const w = all.find((s) => s.child.pid === winner)!;
  w.child.kill('SIGTERM');
  assert.equal(await w.exited, 0);
});

test('restart guard: 5 kill -9 crashes in the window → next start under launchd exits 0 with ONE log line and stays down; reset recovers; clean stops never count', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  for (let i = 0; i < 3; i++) {                            // clean stops do not count
    const d = spawnDaemon(home);
    await waitForPing(p.socket);
    d.child.kill('SIGTERM');
    assert.equal(await d.exited, 0);
  }
  for (let i = 0; i < 5; i++) {                            // five crashes
    const d = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
    await waitForPing(p.socket);
    d.child.kill('SIGKILL');
    await d.exited;
  }
  const tripped = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
  assert.equal(await tripped.exited, 0, 'exits successfully so launchd KeepAlive {SuccessfulExit:false} stops respawning');
  assert.match(tripped.stderr(), /restart guard tripped/);
  const again = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
  assert.equal(await again.exited, 0);
  const manual = spawnDaemon(home);
  assert.equal(await manual.exited, 4, 'a manual start reports the tripped guard with exit 4');
  const logLines = readFileSync(p.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logLines.filter((l) => /restart guard tripped/.test(l.msg)).length, 1, 'exactly one log line however often it is started');
  assert.ok(JSON.parse(readFileSync(p.restartsFile, 'utf8')).tripped, 'status flag in run/restarts.json');

  const fixed = spawnDaemon(home, {}, ['--reset-restart-guard']);
  try {
    await waitForPing(p.socket);
    const st = await rpcCall(p.socket, 'status') as { restartGuard: Record<string, number> };
    assert.deepEqual(st.restartGuard, { uncleanInWindow: 0, limit: 5, windowMs: 600_000, uncleanInLongWindow: 0, longLimit: 20, longWindowMs: 86_400_000 });
  } finally {
    fixed.child.kill('SIGTERM');
  }
  assert.equal(await fixed.exited, 0);
});

test('a configuration error under launchd exits 0 (no respawn loop); without launchd it exits 1', async () => {
  const longHome = '/' + 'x'.repeat(120);
  const a = spawnDaemon(longHome, { AIHUB_LAUNCHD: '1' });
  assert.equal(await a.exited, 0);
  assert.match(a.stderr(), /configuration error/);
  const b = spawnDaemon(longHome);
  assert.equal(await b.exited, 1);
});

const fake = (name: string, rpc: DaemonComponent['rpc'], start: () => Promise<void> = async () => {}): DaemonComponent =>
  ({ name, start, stop() {}, status: () => ({}), rpc });
/** In-process daemons run without --experimental-ffi; component calls need an identity (v7), so tests inject one. */
const fakeReader = () => ({ uid: process.getuid!(), gid: process.getgid!(), groups: [process.getgid!()], pid: process.pid, pidversion: 1,
  auditToken: [0, process.getuid!(), process.getgid!(), 0, 0, process.pid, 0, 1], identity: `${process.pid}@v1` });

test('component RPC: `<name>.<verb>` methods are served after start, `unavailable` before, `unknown-method` otherwise', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const home = tempHome();
  const p = daemonPaths(home);
  const starting = startDaemon({ home, peerReader: fakeReader, components: () => [fake('demo', { 'demo.echo': (x) => ({ echo: x }) }, () => gate)] });
  await waitForPing(p.socket);
  await assert.rejects(rpcCall(p.socket, 'demo.echo', { a: 1 }), (e: unknown) => e instanceof RpcCallError && e.code === 'unavailable');
  await assert.rejects(rpcCall(p.socket, 'demo.nope'), (e: unknown) => e instanceof RpcCallError && e.code === 'unknown-method');
  release();
  const d = await starting;
  try {
    assert.deepEqual(await rpcCall(p.socket, 'demo.echo', { a: 1 }), { echo: { a: 1 } });
    assert.equal(((await rpcCall(p.socket, 'ping')) as { pong: boolean }).pong, true, 'reserved methods still work');
  } finally {
    await d.stop();
  }
});

test('component RPC names are validated: missing or wrong namespace, bad verb, duplicate method or component → registration fails', () => {
  const reg = (cs: DaemonComponent[]) => registerComponentRpc(cs, { ping: () => 1, status: () => 2 }, () => true);
  const h = () => 1;
  assert.throws(() => reg([fake('demo', { echo: h })]), /must be named demo\.<verb>/);
  assert.throws(() => reg([fake('demo', { 'other.echo': h })]), /must be named demo\.<verb>/);
  assert.throws(() => reg([fake('demo', { 'demo.': h })]), /must be named/);
  assert.throws(() => reg([fake('demo', { 'demo.a.b': h })]), /must be named/);
  assert.throws(() => reg([fake('Demo', {})]), /component name/);
  assert.throws(() => reg([fake('demo', {}), fake('demo', {})]), /duplicate component name/);
  assert.throws(() => registerComponentRpc([fake('demo', { 'demo.x': h })], { 'demo.x': h }, () => true), /already registered/);
  assert.doesNotThrow(() => reg([fake('snapshots', { 'snapshots.create': h, 'snapshots.list': h }), fake('disk', {})]));
});

test('a bad component RPC name is a start failure (counted by the restart guard), not a silent skip', async () => {
  const home = tempHome();
  await assert.rejects(startDaemon({ home, components: () => [fake('demo', { echo: () => 1 })] }), /must be named demo\.<verb>/);
  const st = JSON.parse(readFileSync(daemonPaths(home).restartsFile, 'utf8')) as { attempts: { clean: boolean }[] };
  assert.deepEqual(st.attempts.map((a) => a.clean), [false]);
});

test('A1: a start failure the guard cannot record (run dir is a file) exits 0 under launchd every time, one stderr line each; exit 5 by hand', async () => {
  const home = tempHome();
  writeFileSync(join(home, 'run'), 'not a directory');            // acquireLock cannot create run/
  const codes: (number | null)[] = [];
  for (let i = 0; i < 6; i++) {
    const d = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
    codes.push(await d.exited);
    assert.equal(d.stderr().trim().split('\n').length, 1, d.stderr());
    assert.match(d.stderr(), /could not be counted/);
  }
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0], 'launchd never respawns it');
  const manual = spawnDaemon(home);
  assert.equal(await manual.exited, 5);
});

test('A1: an unwritable restarts.json (the guard cannot record the attempt) exits 0 under launchd every time; exit 5 by hand', async () => {
  const home = tempHome();
  mkdirSync(join(home, 'run', 'restarts.json'), { recursive: true });   // rename onto a directory fails (EISDIR)
  const codes: (number | null)[] = [];
  for (let i = 0; i < 6; i++) {
    const d = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
    codes.push(await d.exited);
    assert.equal(d.stderr().trim().split('\n').length, 1, d.stderr());
  }
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
  const manual = spawnDaemon(home);
  assert.equal(await manual.exited, 5);
  const p = daemonPaths(home);
  const log = readFileSync(p.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.every((l) => /restart guard state cannot be written/.test(l.msg)), 'only the one explanatory line per attempt, no stack traces');
});

// ---- final-review fixes -----------------------------------------------------------------------------------------
import { connect } from 'node:net';

const lastAttempt = (home: string) => (JSON.parse(readFileSync(daemonPaths(home).restartsFile, 'utf8')) as { attempts: { clean: boolean }[] }).attempts.at(-1);

test('F1: an idle RPC client does not block SIGTERM: exit 0 within 2 s (10 s without AIHUB_STRICT_LATENCY=1) and the attempt is recorded clean', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const d = spawnDaemon(home);
  await waitForPing(p.socket);
  const idle = connect(p.socket);
  await new Promise<void>((r, j) => { idle.once('connect', () => r()); idle.once('error', j); });
  idle.on('error', () => {});
  const t0 = Date.now();
  d.child.kill('SIGTERM');
  // The property is "an idle client cannot hold the exit open" (unfixed, server.close() waits forever); 2 s is the
  // strict plan bound, the loaded-suite default is 10 s (AIHUB_STRICT_LATENCY, as for every latency bound).
  const exitLimit = latencyBound(2000, 10_000);
  const code = await Promise.race([d.exited, new Promise<string>((r) => setTimeout(() => r(`still running after ${exitLimit} ms`), exitLimit))]);
  const ms = Date.now() - t0;
  if (code !== 0) { idle.destroy(); d.child.kill('SIGKILL'); await d.exited; }
  else idle.destroy();
  assert.equal(code, 0, `exit after ${ms} ms`);
  assert.equal(lastAttempt(home)?.clean, true);
});

test('F1: a request in flight at SIGTERM still gets its reply before the socket closes', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const home = tempHome();
  const p = daemonPaths(home);
  const slow = fake('slow', { 'slow.wait': async () => { await gate; return { done: true }; } });
  const d = await startDaemon({ home, peerReader: fakeReader, components: () => [slow] });
  const idle = connect(p.socket);
  await new Promise<void>((r) => idle.once('connect', () => r()));
  idle.on('error', () => {});
  const reply = rpcCall(p.socket, 'slow.wait', {}, 5000);
  await new Promise((r) => setTimeout(r, 100));
  const stopping = d.stop();
  setTimeout(release, 100);
  assert.deepEqual(await reply, { done: true });
  const stopLimit = latencyBound(2000, 10_000);
  const outcome = await Promise.race([stopping.then(() => 'stopped'), new Promise<string>((r) => setTimeout(() => r(`stop() still pending after ${stopLimit} ms`), stopLimit))]);
  idle.destroy();
  await stopping;
  assert.equal(outcome, 'stopped');
  assert.equal(lastAttempt(home)?.clean, true);
});

const attempts = (home: string): number => {
  try { return (JSON.parse(readFileSync(daemonPaths(home).restartsFile, 'utf8')) as { attempts: unknown[] }).attempts.length; } catch { return 0; }
};

test('F3: bad disk thresholds are a configuration error: exit 0 under launchd, 1 by hand, one stderr line naming the source, no guard attempt', async () => {
  const home = tempHome();
  const env = { AIHUB_DISK_THRESHOLDS: '{"bogus": 1}' };
  const a = spawnDaemon(home, { ...env, AIHUB_LAUNCHD: '1' });
  assert.equal(await a.exited, 0);
  assert.equal(a.stderr().trim().split('\n').length, 1, a.stderr());
  assert.match(a.stderr(), /configuration error: AIHUB_DISK_THRESHOLDS: unknown key bogus/);
  const b = spawnDaemon(home, env);
  assert.equal(await b.exited, 1);
  assert.match(b.stderr(), /configuration error/);
  assert.equal(attempts(home), 0, 'no restart-guard attempt recorded');

  const cfgHome = tempHome();
  const cfg = daemonPaths(cfgHome).configFile;
  mkdirSync(join(cfgHome, 'config'), { recursive: true });
  writeFileSync(cfg, JSON.stringify({ v: 1, diskThresholds: { thinFreeBytes: -1 } }));
  const c = spawnDaemon(cfgHome, { AIHUB_LAUNCHD: '1', AIHUB_DISK_THRESHOLDS: '' });
  assert.equal(await c.exited, 0);
  assert.equal(c.stderr().trim().split('\n').length, 1, c.stderr());
  assert.ok(c.stderr().includes(`configuration error: ${cfg}: diskThresholds.thinFreeBytes must be a positive number`), c.stderr());
  assert.doesNotMatch(c.stderr(), /AIHUB_DISK_THRESHOLDS/, 'a config-file error names the file, not the env variable');
  assert.equal(attempts(cfgHome), 0);
});
