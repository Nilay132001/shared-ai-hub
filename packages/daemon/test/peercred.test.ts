// v6/v7: every RPC handler gets `ctx` with the caller's kernel-reported credentials; a request cannot supply or change it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { rpcCall } from '../src/client.ts';
import { daemonPaths } from '../src/daemon-paths.ts';
import { IdentityUnavailableError, startDaemon } from '../src/daemon.ts';
import type { DaemonComponent } from '../src/daemon.ts';
import { DAEMON_NODE_FLAGS, loadPeerReader, makePeerReader, readSockopt } from '../src/peercred.ts';
import type { PeerCred } from '../src/peercred.ts';
import { handleLine } from '../src/rpc.ts';
import type { RpcContext } from '../src/rpc.ts';
import { MAIN, spawnDaemon, tempHome, waitForPing } from './helpers.ts';

type Who = { peer: PeerCred | null; connectionId: number };
const CLIENT = fileURLToPath(new URL('../src/client.ts', import.meta.url));

/** Send several raw request lines on ONE connection; resolve with the parsed replies. */
function rawCalls(socket: string, lines: string[]): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const c = connect(socket);
    let buf = '';
    c.setEncoding('utf8');
    c.on('connect', () => c.write(lines.map((l) => l + '\n').join('')));
    c.on('data', (d: string) => {
      buf += d;
      const got = buf.split('\n').filter((l) => l !== '');
      if (got.length === lines.length) { c.end(); resolve(got.map((l) => JSON.parse(l))); }
    });
    c.on('error', reject);
  });
}

test('handleLine passes the server-built ctx; request fields named ctx/peer are ignored', async () => {
  const ctx: RpcContext = Object.freeze({ peer: null, connectionId: 7 });
  const seen: RpcContext[] = [];
  const handlers = { echo: (_p: Record<string, unknown>, c: RpcContext) => { seen.push(c); return { ok: true }; } };
  await handleLine(JSON.stringify({ v: 1, id: 1, method: 'echo', ctx: { peer: { uid: 0 } }, peer: { uid: 0 }, params: { ctx: { peer: { uid: 0 } } } }), handlers, ctx);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], ctx, 'the very same frozen object, not a merge with request data');
});

test('loadPeerReader is available exactly when node runs with --experimental-ffi (fail closed otherwise)', () => {
  const hasFfi = process.getBuiltinModule('node:ffi') !== undefined;
  assert.equal(loadPeerReader() !== null, hasFfi && process.platform === 'darwin');
  const withFlags = spawnSync(process.execPath, [...DAEMON_NODE_FLAGS, '--input-type=module', '-e',
    `import { loadPeerReader } from ${JSON.stringify(fileURLToPath(new URL('../src/peercred.ts', import.meta.url)))}; console.log(loadPeerReader() !== null);`], { encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } });
  assert.equal(withFlags.stdout.trim(), String(process.platform === 'darwin'), withFlags.stderr);
  assert.equal(withFlags.stderr, '', 'no ExperimentalWarning on stderr with the daemon flags');
});

test('aihubd started without the flags refuses to start: exit 1 by hand, exit 0 under launchd (no respawn)', async () => {
  for (const [env, code] of [[{}, 1], [{ AIHUB_LAUNCHD: '1' }, 0]] as const) {
    const r = spawnSync(process.execPath, [MAIN], { env: { ...process.env, AIHUB_HOME: tempHome(), ...env }, encoding: 'utf8' });
    assert.equal(r.status, code);
    assert.match(r.stderr, /peer credentials unavailable; run node with --experimental-ffi/);
    assert.equal(r.stderr.trim().split('\n').length, 1);
  }
});

test('real connection: whoami reports this test process (uid, gid, pid) with the connect-time audit-token identity pid@v<pidversion>', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const d = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    const a = await rpcCall(p.socket, 'whoami') as Who;
    const b = await rpcCall(p.socket, 'whoami') as Who;
    assert.ok(a.peer, 'peer credentials present');
    assert.equal(a.peer!.uid, process.getuid!());
    assert.equal(a.peer!.gid, process.getgid!());
    assert.equal(a.peer!.pid, process.pid);
    assert.ok(a.peer!.pidversion > 0);
    assert.equal(a.peer!.identity, `${process.pid}@v${a.peer!.pidversion}`);
    assert.equal(a.peer!.auditToken.length, 8);
    assert.equal(a.peer!.auditToken[5], process.pid, 'audit token pid');
    assert.equal(a.peer!.auditToken[1], process.getuid!(), 'audit token euid');
    assert.equal(a.peer!.auditToken[7], a.peer!.pidversion);
    assert.equal(b.peer!.identity, a.peer!.identity, 'same process → same identity');
    assert.notEqual(b.connectionId, a.connectionId, 'each connection gets its own id');
    const st = await rpcCall(p.socket, 'status') as { peerCredentials: unknown };
    assert.deepEqual(st.peerCredentials, { reader: true, selfTest: 'ok', anonymousConnections: 0 }, 'self-test passed at start; the self-test connection is not counted');
  } finally {
    d.child.kill('SIGTERM');
  }
  assert.equal(await d.exited, 0);
});

test('real connection from other processes: ctx names each process; two processes never share an identity', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const d = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    const ask = async () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e',
        `import { rpcCall } from ${JSON.stringify(CLIENT)}; const w = await rpcCall(${JSON.stringify(p.socket)}, 'whoami'); console.log(JSON.stringify({ me: process.pid, w }));`],
        { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout!.on('data', (x) => { out += x; });
      await new Promise((r) => child.on('exit', r));
      return JSON.parse(out) as { me: number; w: Who };
    };
    const one = await ask();
    const two = await ask();
    for (const { me, w } of [one, two]) {
      assert.equal(w.peer!.pid, me);
      assert.notEqual(w.peer!.pid, process.pid);
      assert.equal(w.peer!.uid, process.getuid!());
      assert.equal(w.peer!.auditToken[5], me, 'audit token pid is the child');
      assert.equal(w.peer!.identity, `${me}@v${w.peer!.pidversion}`);
    }
    assert.notEqual(one.w.peer!.identity, two.w.peer!.identity);
  } finally {
    d.child.kill('SIGTERM');
  }
  assert.equal(await d.exited, 0);
});

test('a client cannot supply or override ctx: ctx/peer in the request (top level or params) change nothing', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const d = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    const fake = { uid: 0, gid: 0, groups: [0], pid: 1, pidversion: 1, auditToken: [0, 0, 0, 0, 0, 1, 0, 1], identity: '1@v1' };
    const replies = await rawCalls(p.socket, [
      JSON.stringify({ v: 1, id: 1, method: 'whoami' }),
      JSON.stringify({ v: 1, id: 2, method: 'whoami', ctx: { peer: fake, connectionId: 999 }, peer: fake }),
      JSON.stringify({ v: 1, id: 3, method: 'whoami', params: { ctx: { peer: fake }, peer: fake } }),
    ]);
    const [plain, top, inParams] = replies.map((r) => (r as { result: Who }).result);
    assert.equal(plain.peer!.pid, process.pid);
    assert.deepEqual(top, plain, 'top-level ctx/peer ignored');
    assert.deepEqual(inParams, plain, 'ctx/peer inside params ignored');
    assert.notEqual(plain.connectionId, 999);
  } finally {
    d.child.kill('SIGTERM');
  }
  assert.equal(await d.exited, 0);
});

test('component handlers get the same ctx, frozen: a handler cannot rewrite the caller identity for later calls', async () => {
  const fakePeer: PeerCred = { uid: 4242, gid: 20, groups: [20], pid: 777, pidversion: 3, auditToken: [0, 4242, 20, 4242, 20, 777, 0, 3], identity: '777@v3' };
  const seen: RpcContext[] = [];
  const comp: DaemonComponent = {
    name: 'demo', start() {}, stop() {}, status: () => ({}),
    rpc: {
      'demo.who': (_p, ctx) => { seen.push(ctx); return { uid: ctx.peer?.uid }; },
      'demo.tamper': (_p, ctx) => { (ctx.peer as { uid: number }).uid = 0; return 'tampered'; },
    },
  };
  const home = tempHome();
  const dmn = await startDaemon({ home, peerReader: () => fakePeer, components: () => [comp] });
  const sock = daemonPaths(home).socket;
  try {
    const replies = await rawCalls(sock, [
      JSON.stringify({ v: 1, id: 1, method: 'demo.who', params: { ctx: { peer: { uid: 0 } } } }),
      JSON.stringify({ v: 1, id: 2, method: 'demo.tamper' }),
      JSON.stringify({ v: 1, id: 3, method: 'demo.who' }),
    ]);
    assert.deepEqual((replies[0] as { result: unknown }).result, { uid: 4242 });
    assert.equal((replies[1] as { error: { code: string } }).error.code, 'internal', 'writing to the frozen ctx throws');
    assert.deepEqual((replies[2] as { result: unknown }).result, { uid: 4242 }, 'identity unchanged for the next call');
    assert.equal(seen[0], seen[1], 'one ctx object per connection');
    assert.ok(Object.isFrozen(seen[0]) && Object.isFrozen(seen[0].peer));
  } finally {
    await dmn.stop();
  }
});

test('peerReader null (e.g. in-process tests without the flag): ctx.peer is null, never a guess; status says so', async () => {
  const home = tempHome();
  const comp: DaemonComponent = { name: 'demo', start() {}, stop() {}, status: () => ({}), rpc: { 'demo.write': () => 'written' } };
  const dmn = await startDaemon({ home, peerReader: null, components: () => [comp] });
  const sock = daemonPaths(home).socket;
  try {
    const w = await rpcCall(sock, 'whoami') as Who;
    assert.equal(w.peer, null);
    await assert.rejects(rpcCall(sock, 'demo.write'), (e: unknown) => (e as { code?: string }).code === 'unauthenticated');
    assert.deepEqual((await rpcCall(sock, 'status') as { peerCredentials: unknown }).peerCredentials,
      { reader: false, selfTest: 'not-run', anonymousConnections: 0 });
  } finally {
    await dmn.stop();
  }
});

test('G1: with requirePeerIdentity, a reader that identifies nobody (or the wrong process) makes the start fail; the failed start is counted', async () => {
  for (const reader of [() => null, () => ({ uid: process.getuid!(), gid: 20, groups: [20], pid: process.pid + 1, pidversion: 1, auditToken: [0, 0, 0, 0, 0, 0, 0, 1], identity: 'x' })]) {
    const home = tempHome();
    await assert.rejects(startDaemon({ home, peerReader: reader, requirePeerIdentity: true }), IdentityUnavailableError);
    const restarts = JSON.parse(readFileSync(daemonPaths(home).restartsFile, 'utf8')) as { attempts: { clean: boolean }[] };
    assert.deepEqual(restarts.attempts.map((a) => a.clean), [false]);
  }
});

test('G1: identity lost at runtime is visible in status, logged once, and component (write) calls fail closed with unauthenticated', async () => {
  const home = tempHome();
  const comp: DaemonComponent = { name: 'demo', start() {}, stop() {}, status: () => ({}), rpc: { 'demo.write': () => 'written' } };
  const dmn = await startDaemon({ home, peerReader: () => null, components: () => [comp] });   // a reader that has stopped working
  const sock = daemonPaths(home).socket;
  try {
    assert.equal((await rpcCall(sock, 'whoami') as Who).peer, null, 'read-only built-ins still answer, with peer null');
    await assert.rejects(rpcCall(sock, 'demo.write'), (e: unknown) => (e as { code?: string }).code === 'unauthenticated');
    await assert.rejects(rpcCall(sock, 'demo.write'), (e: unknown) => (e as { code?: string }).code === 'unauthenticated');
    const st = await rpcCall(sock, 'status') as { peerCredentials: { reader: boolean; selfTest: string; anonymousConnections: number } };
    assert.equal(st.peerCredentials.reader, true);
    assert.equal(st.peerCredentials.selfTest, 'not-run');
    assert.equal(st.peerCredentials.anonymousConnections, 4, 'every connection without an identity is counted');
  } finally {
    await dmn.stop();
  }
  const log = readFileSync(daemonPaths(home).logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.filter((l) => /caller identity unavailable/.test(l.msg)).length, 1, 'logged once, not per connection');
});

test('G3: a getsockopt result shorter than the struct (silent kernel truncation) is rejected', () => {
  const fake = (filled: number) => (_fd: unknown, _l: unknown, _o: unknown, buf: unknown, len: unknown) => {
    (buf as Buffer).fill(1, 0, Math.min(filled, (buf as Buffer).length));
    (len as Buffer).writeUInt32LE(filled);
    return 0;
  };
  assert.equal(readSockopt(fake(8), 3, 1, 76), null, 'xucred truncated to 8 bytes');
  assert.equal(readSockopt(fake(16), 3, 6, 32), null, 'audit token truncated');
  assert.ok(readSockopt(fake(32), 3, 6, 32), 'full length accepted');
  assert.equal(readSockopt(() => -1, 3, 6, 32), null, 'rc != 0');
});

test('G2: the three kernel views must agree: token euid ≠ xucred uid → null; token pid ≠ LOCAL_PEERPID → null', () => {
  const fake = (tokenUid: number, credUid: number, tokenPid: number, peerPid: number) =>
    (_fd: unknown, _l: unknown, opt: unknown, buf: unknown, len: unknown) => {
      const b = buf as Buffer;
      if (opt === 6) { b.writeUInt32LE(tokenUid, 4); b.writeUInt32LE(20, 8); b.writeUInt32LE(tokenPid, 20); b.writeUInt32LE(9, 28); }
      if (opt === 1) { b.writeUInt32LE(0, 0); b.writeUInt32LE(credUid, 4); b.writeInt16LE(1, 8); b.writeUInt32LE(20, 12); }
      if (opt === 2) b.writeInt32LE(peerPid, 0);
      (len as Buffer).writeUInt32LE(b.length);
      return 0;
    };
  assert.equal(makePeerReader(fake(501, 501, 4000, 4000))(3)?.identity, '4000@v9', 'agreeing views accepted');
  assert.equal(makePeerReader(fake(0, 501, 4000, 4000))(3), null, 'euid mismatch');
  assert.equal(makePeerReader(fake(501, 501, 4000, 4001))(3), null, 'pid mismatch');
});
