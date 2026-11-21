// packages/daemon/src/rpc.ts — newline-delimited JSON RPC over a unix socket (contract: m3-interfaces.md §1).
// Request:  {"v":1,"id":<int|string>,"method":"ping","params":{}}\n
// Response: {"v":1,"id":<same>,"result":{...}}\n  or  {"v":1,"id":<same|null>,"error":{"code":"...","message":"..."}}\n
// The socket is bound under a fresh temporary name inside the 0700 run dir, chmod 0600, then renamed onto the fixed
// path, so a stale socket left by a crash is replaced atomically (never unlinked) and no client ever sees a 0755 socket.
// Known leftover: a crash between listen() and rename() leaves one `aihubd.<pid>.<ms>.sock` in run/ (never removed,
// no-deletion rule); it is inert.
// v6/v7: every handler gets `ctx` (RpcContext) with the peer's kernel-reported credentials (peercred.ts), read once per
// connection at accept and kept, frozen, in that connection's ConnState; a request can never supply or override it.
import { chmodSync, mkdirSync, renameSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { join } from 'node:path';
import type { PeerCred, PeerReader } from './peercred.ts';

export const RPC_VERSION = 1;
export const MAX_REQUEST_BYTES = 1024 * 1024;
export type RpcErrorCode = 'bad-request' | 'unknown-method' | 'too-large' | 'internal' | 'unavailable' | 'unauthenticated';
export type RpcId = number | string | null;
/** Per-connection context, built by the daemon from the socket at accept time (v6). A request cannot set or change it:
 *  handleLine reads only v, id, method and params from the request, and the context object is frozen. */
export interface RpcContext { readonly peer: Readonly<PeerCred> | null; readonly connectionId: number }
export type RpcHandler = (params: Record<string, unknown>, ctx: RpcContext) => unknown | Promise<unknown>;
export const NO_PEER_CONTEXT: RpcContext = Object.freeze({ peer: null, connectionId: 0 });

let connectionCounter = 0;

/** The peer's credentials for this connection, read once at accept; null if unavailable (never throws).
 *  The fd comes from Node's private `socket._handle.fd` (R11). If a Node change breaks it, the reader gets -1 and
 *  returns null; the startup self-test (requirePeerIdentity) then refuses the start, so this fails closed. */
export function contextFor(sock: Socket, reader: PeerReader | null): RpcContext {
  let peer: PeerCred | null = null;
  try {
    const fd = (sock as unknown as { _handle?: { fd?: number } })._handle?.fd ?? -1;
    peer = reader ? reader(fd) : null;
  } catch { peer = null; }
  return Object.freeze({
    peer: peer ? Object.freeze({ ...peer, groups: Object.freeze([...peer.groups]) as number[], auditToken: Object.freeze([...peer.auditToken]) as number[] }) : null,
    connectionId: ++connectionCounter,
  });
}

export interface ListenHooks { onContext?: (ctx: RpcContext) => void }

export class RpcError extends Error {
  code: RpcErrorCode;
  constructor(code: RpcErrorCode, message: string) { super(message); this.code = code; }
}

export function errorResponse(id: RpcId, code: RpcErrorCode, message: string): string {
  return JSON.stringify({ v: RPC_VERSION, id, error: { code, message } }) + '\n';
}

export async function handleLine(line: string, handlers: Record<string, RpcHandler>, ctx: RpcContext = NO_PEER_CONTEXT): Promise<string> {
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
    const result = await h(params as Record<string, unknown>, ctx);
    return JSON.stringify({ v: RPC_VERSION, id, result }) + '\n';
  } catch (e) {
    if (e instanceof RpcError) return errorResponse(id, e.code, e.message);
    return errorResponse(id, 'internal', 'internal error');
  }
}

/** Per-connection state; `ctx` is built once at accept (contextFor) and frozen. */
interface ConnState { ctx: RpcContext; inFlight: number; draining: boolean; begin: () => void; settled: () => void }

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
      chain = chain.then(async () => { if (!sock.destroyed) sock.write(await handleLine(line, handlers, st.ctx)); })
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

export async function listenRpc(socketPath: string, runDir: string, handlers: Record<string, RpcHandler>,
  reader: PeerReader | null = null, hooks: ListenHooks = {}): Promise<RpcServer> {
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
    const ctx = contextFor(s, reader);
    try { hooks.onContext?.(ctx); } catch { /* a hook can never break a connection */ }
    const st: ConnState = { ctx, inFlight: 0, draining: false, begin, settled };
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
