// lab/test/flaky-proxy.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
import { once } from 'node:events';
import { FlakyProxy, parseTarget } from '../flaky-proxy.ts';

async function echoServer() {
  const s = createServer((c) => c.pipe(c));
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  return { port: (s.address() as { port: number }).port, close: () => s.close() };
}
const readOnce = (sock: Socket) => new Promise<string>((r) => sock.once('data', (d) => r(d.toString())));

test('records hosts before trip, open tunnels cut, and refusals after', async () => {
  const echo = await echoServer();
  const proxy = new FlakyProxy();
  const port = await proxy.start();

  const s1 = connect(port, '127.0.0.1');
  await once(s1, 'connect');
  s1.write(`CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: x\r\n\r\n`);
  assert.match(await readOnce(s1), /200/);
  s1.write('ping');
  assert.equal(await readOnce(s1), 'ping');

  const closed = once(s1, 'close');
  proxy.trip();
  await closed;
  assert.deepEqual(proxy.hostsAtTrip, { '127.0.0.1': 1 });
  assert.deepEqual(proxy.cutHosts, { '127.0.0.1': 1 });

  const s2 = connect(port, '127.0.0.1');
  await once(s2, 'connect');
  s2.write(`CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: x\r\n\r\n`);
  assert.match(await readOnce(s2), /502/);
  s2.destroy();

  assert.deepEqual(proxy.refusedHosts, { '127.0.0.1': 1 });
  await proxy.stop();
  assert.deepEqual(proxy.cutHosts, { '127.0.0.1': 1 }); // stop() after a trip does not count again
  echo.close();
});

test('upstream connect failure answers 502 and closes', async () => {
  const dead = createServer();
  dead.listen(0, '127.0.0.1');
  await once(dead, 'listening');
  const deadPort = (dead.address() as { port: number }).port;
  dead.close();
  await once(dead, 'close');
  const proxy = new FlakyProxy();
  const port = await proxy.start();
  const s = connect(port, '127.0.0.1');
  await once(s, 'connect');
  s.write(`CONNECT 127.0.0.1:${deadPort} HTTP/1.1\r\nHost: x\r\n\r\n`);
  assert.match(await readOnce(s), /502/);
  await once(s, 'close');
  await proxy.stop();
});

test('when the upstream closes, the client is closed too', async () => {
  const up = createServer((c) => { c.write('hi'); setTimeout(() => c.destroy(), 20); });
  up.listen(0, '127.0.0.1');
  await once(up, 'listening');
  const proxy = new FlakyProxy();
  const port = await proxy.start();
  const s = connect(port, '127.0.0.1');
  await once(s, 'connect');
  s.write(`CONNECT 127.0.0.1:${(up.address() as { port: number }).port} HTTP/1.1\r\nHost: x\r\n\r\n`);
  s.resume();
  await once(s, 'close');
  await proxy.stop();
  up.close();
});

test('stop() does not hang on an open idle connection', async () => {
  const proxy = new FlakyProxy();
  const port = await proxy.start();
  const s = connect(port, '127.0.0.1');
  await once(s, 'connect');
  await proxy.stop();
  s.destroy();
});

test('parseTarget handles host:port, bare hosts and bracketed IPv6', () => {
  assert.deepEqual(parseTarget('api.anthropic.com:443'), { host: 'api.anthropic.com', port: '443' });
  assert.deepEqual(parseTarget('[::1]:443'), { host: '::1', port: '443' });
  assert.deepEqual(parseTarget('[::1]'), { host: '::1', port: '' });
  assert.deepEqual(parseTarget('example.com'), { host: 'example.com', port: '' });
});

test('an unused proxy reports no hosts', async () => {
  const proxy = new FlakyProxy();
  await proxy.start();
  proxy.trip();
  assert.deepEqual(proxy.hostsAtTrip, {});
  assert.deepEqual(proxy.cutHosts, {});
  await proxy.stop();
});
