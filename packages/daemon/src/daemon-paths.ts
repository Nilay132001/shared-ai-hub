// packages/daemon/src/daemon-paths.ts — daemon-only paths under the hub home (spec §5). Pure: creates nothing.
// The spool file name is a placeholder until the M2 spool contract lands (see the M3 plan, "align with M2").
import { join } from 'node:path';
import { hubPaths } from '../../core/src/paths.ts';
import type { HubPaths } from '../../core/src/paths.ts';

export interface DaemonPaths extends HubPaths {
  run: string; socket: string; lockFile: string; pidFile: string; restartsFile: string; logFile: string; spoolFile: string;
  backups: string; app: string; configFile: string;
}

// macOS sun_path is 104 bytes including the terminating NUL.
export const MAX_SOCKET_PATH_BYTES = 103;

export function daemonPaths(home: string): DaemonPaths {
  const p = hubPaths(home);
  const run = join(home, 'run');
  const socket = join(run, 'aihubd.sock');
  if (Buffer.byteLength(socket) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`socket path is ${Buffer.byteLength(socket)} bytes, over the macOS limit of ${MAX_SOCKET_PATH_BYTES}: ${socket}`);
  }
  return {
    ...p, run, socket, lockFile: join(run, 'aihubd.lock'), pidFile: join(run, 'aihubd.pid'), restartsFile: join(run, 'restarts.json'),
    logFile: join(p.logs, 'aihubd.log'), spoolFile: join(p.spool, 'events.ndjson'), backups: join(home, 'backups'),
    app: join(home, 'app'), configFile: join(p.config, 'daemon.json'),
  };
}
