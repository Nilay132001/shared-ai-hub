// packages/daemon/src/client.ts — one-shot RPC call to aihubd (used by tests, the CLI and later aihub-mcp).
import { connect } from 'node:net';
import { RPC_VERSION } from './rpc.ts';

export class RpcCallError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export function rpcCall(socketPath: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 2000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new RpcCallError('timeout', `no reply in ${timeoutMs} ms`)); }, timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ v: RPC_VERSION, id: 1, method, params }) + '\n'));
    sock.on('error', (e: NodeJS.ErrnoException) => { clearTimeout(timer); reject(new RpcCallError(e.code ?? 'socket', e.message)); });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      sock.end();
      let res: { result?: unknown; error?: { code: string; message: string } };
      try { res = JSON.parse(buf.slice(0, nl)); } catch { reject(new RpcCallError('bad-reply', 'reply is not JSON')); return; }
      if (res.error) reject(new RpcCallError(res.error.code, res.error.message));
      else resolve(res.result);
    });
  });
}
