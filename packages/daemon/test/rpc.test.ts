import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { connect, createServer } from 'node:net';
import { handleLine, listenRpc, MAX_REQUEST_BYTES, RpcError } from '../src/rpc.ts';
import { rpcCall, RpcCallError } from '../src/client.ts';
import { tempHome } from './helpers.ts';

const handlers = {
  echo: (p: Record<string, unknown>) => ({ got: p }),
  boom: () => { throw new Error('secret detail'); },
  busy: () => { throw new RpcError('unavailable', 'db is read-only'); },
};
const parse = async (line: string) => JSON.parse(await handleLine(line, handlers));

test('a valid request gets its result with the same id', async () => {
  assert.deepEqual(await parse('{"v":1,"id":7,"method":"echo","params":{"a":1}}'), { v: 1, id: 7, result: { got: { a: 1 } } });
  assert.deepEqual(await parse('{"v":1,"id":"x","method":"echo"}'), { v: 1, id: 'x', result: { got: {} } });
});

test('malformed requests get bad-request', async () => {
  for (const line of ['not json', '[]', '{"v":2,"id":1,"method":"echo"}', '{"v":1,"method":"echo"}',
    '{"v":1,"id":1,"method":5}', '{"v":1,"id":1,"method":"echo","params":[]}']) {
    assert.equal((await parse(line)).error.code, 'bad-request', line);
  }
});

test('unknown and inherited method names get unknown-method', async () => {
  assert.equal((await parse('{"v":1,"id":1,"method":"nope"}')).error.code, 'unknown-method');
  assert.equal((await parse('{"v":1,"id":1,"method":"toString"}')).error.code, 'unknown-method');
});

test('handler errors: RpcError code passes through, anything else is internal with no detail', async () => {
  assert.deepEqual((await parse('{"v":1,"id":1,"method":"busy"}')).error, { code: 'unavailable', message: 'db is read-only' });
  assert.deepEqual((await parse('{"v":1,"id":1,"method":"boom"}')).error, { code: 'internal', message: 'internal error' });
});

test('listenRpc: socket 0600 in a 0700 dir, replaces a stale socket file, answers calls', async () => {
  const run = join(tempHome(), 'run');
  mkdirSync(run, { mode: 0o755 });
  const sock = join(run, 'aihubd.sock');
  writeFileSync(sock, 'stale');                 // a leftover file at the socket path
  const server = await listenRpc(sock, run, handlers);
  try {
    assert.equal(statSync(sock).mode & 0o777, 0o600);
    assert.ok(statSync(sock).isSocket());
    assert.equal(statSync(run).mode & 0o777, 0o700);
    assert.deepEqual(await rpcCall(sock, 'echo', { b: 2 }), { got: { b: 2 } });
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('a too-large request (1 MiB + 10, 2 MiB, 8 MiB in one write) gets exactly one too-large reply, no EPIPE; later bytes are ignored', async () => {
  const run = join(tempHome(), 'run');
  const sock = join(run, 'aihubd.sock');
  const server = await listenRpc(sock, run, handlers);
  try {
    for (const size of [MAX_REQUEST_BYTES + 10, 2 * 1024 * 1024, 8 * 1024 * 1024]) {
      const { out, err } = await new Promise<{ out: string; err: string | null }>((resolve) => {
        const c = connect(sock);
        let out = '';
        let err: string | null = null;
        c.setEncoding('utf8');
        c.on('data', (d: string) => { out += d; });
        c.on('error', (e: NodeJS.ErrnoException) => { err = e.code ?? e.message; });
        c.on('close', () => resolve({ out, err }));
        c.write('x'.repeat(size) + '\n{"v":1,"id":2,"method":"echo"}\n', () => c.end());
      });
      assert.equal(err, null, `${size} bytes: client saw ${err}`);
      const lines = out.trim().split('\n');
      assert.equal(lines.length, 1, `${size} bytes: exactly one reply`);
      assert.equal(JSON.parse(lines[0]).error.code, 'too-large', `${size} bytes`);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('client: a reply that is not JSON rejects with bad-reply instead of throwing', async () => {
  const sock = join(tempHome(), 'bad.sock');
  const server = createServer((c) => c.on('data', () => c.end('not json\n')));
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    await assert.rejects(rpcCall(sock, 'ping'), (e: unknown) => e instanceof RpcCallError && e.code === 'bad-reply');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
