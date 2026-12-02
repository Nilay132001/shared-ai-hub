// packages/daemon/src/snapshots/lock.ts — cross-process store lock. Human-only actions (restore, pin, unpin) run in the
// `aihub` CLI process, not in aihubd (m10-functions §5), so captures, restores and gc of one store must exclude each
// other across processes. Same pattern as M3's daemon lock: an exclusive SQLite transaction on a lock file, released
// by COMMIT or by the kernel when the process dies. Acquisition polls (never blocks the event loop).
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class LockTimeoutError extends Error {}

export interface StoreLock { release(): void }

export async function acquireStoreLock(file: string, o: { signal?: AbortSignal; timeoutMs?: number; pollMs?: number } = {}): Promise<StoreLock> {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { timeout: 0 });
  const until = Date.now() + (o.timeoutMs ?? 10 * 60_000);
  for (;;) {
    try {
      db.exec('BEGIN EXCLUSIVE');
      let done = false;
      return { release() { if (done) return; done = true; try { db.exec('COMMIT'); } finally { db.close(); } } };
    } catch (e) {
      const busy = /locked|busy/i.test((e as Error).message);
      if (!busy) { db.close(); throw e; }
      if (o.signal?.aborted || Date.now() >= until) { db.close(); throw new LockTimeoutError('store is locked by another process'); }
      await new Promise((r) => setTimeout(r, o.pollMs ?? 25));
    }
  }
}

export const storeLockFile = (storeDir: string): string => `${storeDir}.lock`;
