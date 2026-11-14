// packages/daemon/src/rpc.ts — newline-delimited JSON RPC over a unix socket (contract: m3-interfaces.md §1).
// Request:  {"v":1,"id":<int|string>,"method":"ping","params":{}}\n
// Response: {"v":1,"id":<same>,"result":{...}}\n  or  {"v":1,"id":<same|null>,"error":{"code":"...","message":"..."}}\n
// The socket is bound under a fresh temporary name inside the 0700 run dir, chmod 0600, then renamed onto the fixed
// path, so a stale socket left by a crash is replaced atomically (never unlinked) and no client ever sees a 0755 socket.
// Known leftover: a crash between listen() and rename() leaves one `aihubd.<pid>.<ms>.sock` in run/ (never removed,
// no-deletion rule); it is inert.
import { chmodSync, mkdirSync, renameSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { join } from 'node:path';

export const RPC_VERSION = 1;
export const MAX_REQUEST_BYTES = 1024 * 1024;
export type RpcErrorCode = 'bad-request' | 'unknown-method' | 'too-large' | 'internal' | 'unavailable';
export type RpcId = number | string | null;
export type RpcHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

export class RpcError extends Error {
  code: RpcErrorCode;
  constructor(code: RpcErrorCode, message: string) { super(message); this.code = code; }
}

export function errorResponse(id: RpcId, code: RpcErrorCode, message: string): string {
  return JSON.stringify({ v: RPC_VERSION, id, error: { code, message } }) + '\n';
}

export async function handleLine(line: string, handlers: Record<string, RpcHandler>): Promise<string> {
  let req: unknown;
  try { req = JSON.parse(line); } catch { return errorResponse(null, 'bad-request', 'request is not JSON'); }
  if (req === null || typeof req !== 'object' || Array.isArray(req)) return errorResponse(null, 'bad-request', 'request must be an object');
  const r = req as Record<string, unknown>;
  const id: RpcId = typeof r.id === 'number' || typeof r.id === 'string' ? r.id : null;
  if (r.v !== RPC_VERSION) return errorResponse(id, 'bad-request', `unsupported protocol version ${String(r.v)}`);
  if (id === null) return errorResponse(null, 'bad-request', 'id must be a number or string');
  if (typeof r.method !== 'string') return errorResponse(id, 'bad-request', 'method must be a string');
  const params = r.params === undefined ? {} : r.params;
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return errorResponse(id, 'bad-request', 'params must be an object');
  const h = Object.hasOwn(handlers, r.method) ? handlers[r.method] : undefined;
  if (!h) return errorResponse(id, 'unknown-method', `unknown method ${r.method}`);
  try {
    const result = await h(params as Record<string, unknown>);
    return JSON.stringify({ v: RPC_VERSION, id, result }) + '\n';
  } catch (e) {
    if (e instanceof RpcError) return errorResponse(id, e.code, e.message);
    return errorResponse(id, 'internal', 'internal error');
  }
}

interface ConnState { inFlight: number; draining: boolean; begin: () => void; settled: () => void }

function serveConnection(sock: Socket, handlers: Record<string, RpcHandler>, st: ConnState): void {
  let buf = '';
  let chain = Promise.resolve();
  let closed = false;
  // one too-large error, then the connection is closed and the rest of the stream is ignored
  // The reply is written and our side half-closed, but the socket is NOT destroyed while the client may still be
  // sending: its remaining bytes are read and discarded (`closed`), and the socket is destroyed when the client ends
  // or after 1 s. Destroying at once made a client still writing a large request get EPIPE instead of the reply.
  const tooLarge = () => {
    buf = '';
    closed = true;
    chain = chain.then(() => {
      sock.end(errorResponse(null, 'too-large', `request over ${MAX_REQUEST_BYTES} bytes`));
      sock.setTimeout(1000, () => sock.destroy());
    });
  };
  sock.setEncoding('utf8');
  sock.on('error', () => sock.destroy());
  sock.on('data', (chunk: string) => {
    if (closed || st.draining) return;   // stopping: no new requests are accepted
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) { tooLarge(); return; }
      if (line.trim() === '') continue;
      st.inFlight++;
      st.begin();
      chain = chain.then(async () => { if (!sock.destroyed) sock.write(await handleLine(line, handlers)); })
        .finally(() => {
          st.settled();
          if (--st.inFlight === 0 && st.draining && !sock.destroyed) sock.end();
        });
    }
    if (Buffer.byteLength(buf) > MAX_REQUEST_BYTES) tooLarge();
  });
}

export interface RpcServer {
  server: Server;
  /** Stop accepting, end idle connections, let in-flight requests finish (their reply is sent, then the connection is
   *  ended), destroy any connection still open after `graceMs`. Resolves when the server is closed and no handler is
   *  still running (bounded by `handlerWaitMs`, so a hung handler cannot block a stop forever). */
  close(graceMs?: number, handlerWaitMs?: number): Promise<void>;
}

export const RPC_CLOSE_GRACE_MS = 500;
export const RPC_HANDLER_WAIT_MS = 5000;

export async function listenRpc(socketPath: string, runDir: string, handlers: Record<string, RpcHandler>): Promise<RpcServer> {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  const tmp = join(runDir, `aihubd.${process.pid}.${Date.now()}.sock`);
  // `net.Server.close` waits for every open connection to end, and clients may keep a connection open indefinitely
  // (contract §1), so connections are tracked and closed explicitly on stop.
  const conns = new Map<Socket, ConnState>();
  let running = 0;                                   // handlers queued or running, over all connections
  let idleWaiter: (() => void) | null = null;
  const begin = () => { running++; };
  const settled = () => { if (--running === 0 && idleWaiter) idleWaiter(); };
  const server = createServer((s) => {
    const st: ConnState = { inFlight: 0, draining: false, begin, settled };
    conns.set(s, st);
    s.on('close', () => conns.delete(s));
    serveConnection(s, handlers, st);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(tmp, () => { server.off('error', reject); resolve(); });
  });
  chmodSync(tmp, 0o600);
  renameSync(tmp, socketPath);
  let closing: Promise<void> | null = null;
  const close = (graceMs = RPC_CLOSE_GRACE_MS, handlerWaitMs = RPC_HANDLER_WAIT_MS): Promise<void> => {
    closing ??= (async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const [s, st] of conns) {
        st.draining = true;
        if (st.inFlight === 0) s.end();          // idle: half-close now; busy: ended after its last reply
      }
      const t = setTimeout(() => { for (const s of conns.keys()) s.destroy(); }, graceMs);
      t.unref();
      await closed;
      clearTimeout(t);
      if (running > 0) {
        await new Promise<void>((resolve) => {
          idleWaiter = resolve;
          setTimeout(resolve, handlerWaitMs).unref();
        });
      }
    })();
    return closing;
  };
  return { server, close };
}
