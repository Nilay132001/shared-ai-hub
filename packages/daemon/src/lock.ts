// packages/daemon/src/lock.ts — single-instance lock. An exclusive SQLite lock on `run/aihubd.lock` is a kernel fcntl
// lock: it is released when the process dies (including kill -9), so there is no stale lock to clean up and nothing is
// ever deleted. The pid file is informational only (written after the lock is held).
import { mkdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export interface DaemonLock { release(): void }
export class AlreadyRunningError extends Error {}

const SQLITE_BUSY = 5;

export function acquireLock(lockFile: string, pidFile: string, runDir: string): DaemonLock {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(lockFile, { timeout: 0 });
  try {
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
  } catch (e) {
    db.close();
    if ((e as { errcode?: number }).errcode === SQLITE_BUSY) throw new AlreadyRunningError(`aihubd is already running (lock ${lockFile} is held)`);
    throw e;
  }
  writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      try { db.exec('ROLLBACK'); } catch { /* lock released by close anyway */ }
      db.close();
    },
  };
}
