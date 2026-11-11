// lab/test/flaky-proxy.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
import { once } from 'node:events';
import { FlakyProxy } from '../flaky-proxy.ts';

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

test('an unused proxy reports no hosts', async () => {
  const proxy = new FlakyProxy();
  await proxy.start();
  proxy.trip();
  assert.deepEqual(proxy.hostsAtTrip, {});
  assert.deepEqual(proxy.cutHosts, {});
  await proxy.stop();
});
