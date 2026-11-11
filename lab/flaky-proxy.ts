// lab/flaky-proxy.ts
import { createServer, type Server, type IncomingMessage } from 'node:http';
import { connect, type Socket } from 'node:net';

const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };

export class FlakyProxy {
  private server: Server | null = null;
  private sockets = new Set<Socket>();
  private tunnels = new Map<Socket, string>(); // open client socket → host
  tripped = false;
  hosts: Record<string, number> = {};
  hostsAtTrip: Record<string, number> | null = null;
  cutHosts: Record<string, number> = {};
  refusedHosts: Record<string, number> = {};

  async start(): Promise<number> {
    const server = createServer((_req, res) => { res.writeHead(405); res.end(); });
    server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
      const [host, portStr] = (req.url ?? '').split(':');
      if (this.tripped) {
        bump(this.refusedHosts, host);
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
      bump(this.hosts, host);
      const upstream = connect(Number(portStr) || 443, host, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        this.tunnels.set(client, host);
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      for (const s of [client, upstream]) {
        this.sockets.add(s);
        s.on('close', () => { this.sockets.delete(s); this.tunnels.delete(s); });
        s.on('error', () => s.destroy());
      }
    });
    this.server = server;
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return (server.address() as { port: number }).port;
  }

  trip(): void {
    if (!this.tripped) {
      this.tripped = true;
      this.hostsAtTrip = { ...this.hosts };
      for (const host of this.tunnels.values()) bump(this.cutHosts, host);
    }
    for (const s of this.sockets) s.destroy();
  }

  async stop(): Promise<void> {
    this.trip();
    const server = this.server;
    if (server) await new Promise<void>((r) => server.close(() => r()));
  }
}
