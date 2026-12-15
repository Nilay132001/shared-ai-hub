// packages/daemon/src/main.ts — `aihubd` entry point. Exit codes: 0 stopped by signal, 3 already running, 4 restart guard
// tripped, 5 start failure the guard could not record, 1 other start failure or crash. Under launchd (AIHUB_LAUNCHD=1,
// set by the plist) "already running", "restart guard tripped", an uncounted start failure (lock or guard file
// unwritable: full disk, EROFS, damaged run dir) and a configuration error (bad AIHUB_HOME / socket path) all exit 0,
// each after ONE stderr line, so KeepAlive {SuccessfulExit:false} never respawns a process that cannot succeed. Other
// start failures and crashes exit 1 and are counted by the restart guard (5 in 10 min or 20 in 24 h stops the loop);
// a crash writes one stderr line, not a stack trace. `--reset-restart-guard` clears a tripped guard (manual recovery).
// Disk thresholds: config/daemon.json `diskThresholds`, overridden by AIHUB_DISK_THRESHOLDS. They are resolved before
// the lock and the restart guard, so a bad value is a configuration error (one stderr line naming its source, exit 0
// under launchd / 1 by hand) and never counts as a crash.
// v6/v7 fail closed: without `node:ffi` (DAEMON_NODE_FLAGS) or when the peer-credential self-test fails, aihubd refuses
// to start: one stderr line, exit 1 by hand, 0 under launchd.
import { hubHome } from '../../core/src/paths.ts';
import { IdentityUnavailableError, startDaemon } from './daemon.ts';
import { DAEMON_NODE_FLAGS, loadPeerReader } from './peercred.ts';
import { daemonPaths } from './daemon-paths.ts';
import { resolveComponents, resolveThresholds } from './disk.ts';
import type { DiskThresholds, OptInComponent } from './disk.ts';
import { AlreadyRunningError } from './lock.ts';
import { CrashLoopError, installCrashHandler, UncountedStartError } from './restart-guard.ts';
import { hubComponents } from './services.ts';
import { assertHandlerSet } from './fn/socket-allowlist.ts';

installCrashHandler();
const underLaunchd = process.env.AIHUB_LAUNCHD === '1';
const reset = process.argv.includes('--reset-restart-guard');

let home: string;
let thresholds: DiskThresholds;
let optIn: OptInComponent[];
try {
  home = hubHome();
  const paths = daemonPaths(home);
  thresholds = resolveThresholds(paths.configFile, process.env.AIHUB_DISK_THRESHOLDS).thresholds;
  optIn = resolveComponents(paths.configFile);   // config/daemon.json `components`; default none
} catch (e) {
  process.stderr.write(`aihubd: configuration error: ${(e as Error).message}\n`);
  process.exit(underLaunchd ? 0 : 1);
}
// v6 fail closed: without peer credentials no caller could be identified, so the daemon does not start.
const peerReader = loadPeerReader();
if (!peerReader) {
  process.stderr.write(`aihubd: configuration error: peer credentials unavailable; run node with ${DAEMON_NODE_FLAGS.join(' ')}\n`);
  process.exit(underLaunchd ? 0 : 1);
}

try {
  const d = await startDaemon({
    home, resetRestartGuard: reset, peerReader, requirePeerIdentity: true, onRegistered: assertHandlerSet,
    components: hubComponents({ thresholds,
      takeover: optIn.includes('takeover') ? {} : undefined, worktree: optIn.includes('worktree') ? {} : undefined }),
  });
  const shutdown = () => { void d.stop().then(() => process.exit(0)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdout.write(`aihubd ready ${d.paths.socket}\n`);
} catch (e) {
  if (e instanceof AlreadyRunningError) {
    process.stderr.write(`aihubd: ${e.message}\n`);
    process.exit(underLaunchd ? 0 : 3);
  }
  if (e instanceof CrashLoopError) {
    process.stderr.write(`aihubd: ${e.message}\n`);
    process.exit(underLaunchd ? 0 : 4);
  }
  if (e instanceof IdentityUnavailableError) {
    process.stderr.write(`aihubd: configuration error: ${e.message}\n`);
    process.exit(underLaunchd ? 0 : 1);
  }
  if (e instanceof UncountedStartError) {
    process.stderr.write(`aihubd: start failed and could not be counted (not respawning under launchd): ${e.message}\n`);
    process.exit(underLaunchd ? 0 : 5);
  }
  process.stderr.write(`aihubd: start failed: ${(e as Error).message}\n`);
  process.exit(1);
}
