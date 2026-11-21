// packages/daemon/test/helpers.ts — temp hub homes and a spawned aihubd for integration tests. Temp dirs are left in
// the OS temp dir (nothing is deleted), like the M1 tests.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpcCall } from '../src/client.ts';
import { DAEMON_NODE_FLAGS } from '../src/peercred.ts';

export const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

// Short prefix: the socket path must stay under 104 bytes.
export const tempHome = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'aih-')));

export interface Spawned { child: ChildProcess; stdout: () => string; stderr: () => string; exited: Promise<number | null> }

export function spawnDaemon(home: string, extraEnv: Record<string, string> = {}, args: string[] = []): Spawned {
  const child = spawn(process.execPath, [...DAEMON_NODE_FLAGS, MAIN, ...args], { env: { ...process.env, AIHUB_HOME: home, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout!.on('data', (b) => { out += b; });
  child.stderr!.on('data', (b) => { err += b; });
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return { child, stdout: () => out, stderr: () => err, exited };
}

/** Wall-clock bounds: a generous default that tolerates a loaded parallel suite, the strict plan bound with
 *  AIHUB_STRICT_LATENCY=1 (quiet machine, e.g. `node --test --test-concurrency=1 …`). Use for every latency bound. */
export const STRICT_LATENCY = process.env.AIHUB_STRICT_LATENCY === '1';
export const latencyBound = (strictMs: number, loadedMs: number): number => (STRICT_LATENCY ? strictMs : loadedMs);

/** Readiness timeout (not a latency claim): long enough for a spawned node process under heavy parallel load. */
export const READY_TIMEOUT_MS = 20_000;

export async function waitForPing(socket: string, timeoutMs = READY_TIMEOUT_MS): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try { await rpcCall(socket, 'ping', {}, 500); return; } catch (e) {
      if (Date.now() > until) throw new Error(`daemon did not answer ping within ${timeoutMs} ms: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
