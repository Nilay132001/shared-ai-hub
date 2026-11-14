// packages/daemon/src/daemon.ts — aihubd lifecycle: lock → RPC socket → components; stop in reverse.
// The socket is bound right after the lock, before any component starts, so `ping`/`status` answer while the DB opens
// and a backlog is ingested (`status` shows such components as {"state":"starting"}). Components are created by a
// factory that runs only after the lock is held; their start() must not block for long (ingest and reconcile defer
// their first pass). After the lock, the restart guard decides whether this start may proceed (crash-loop bound).
// Components may expose RPC methods (`rpc`), named `<component name>.<verb>`. They are registered as soon as the factory
// returns; until that component's start() has finished they answer `unavailable`. A bad or duplicate name is a start
// failure. `ping` and `status` are reserved (they contain no dot, so a namespaced name can never shadow them).
import { acquireLock } from './lock.ts';
import type { DaemonLock } from './lock.ts';
import { createLogger } from './log.ts';
import type { Logger } from './log.ts';
import { daemonPaths } from './daemon-paths.ts';
import type { DaemonPaths } from './daemon-paths.ts';
import { AlreadyRunningError } from './lock.ts';
import { CrashLoopError, DEFAULT_RESTART_POLICY, guardStart, markCleanStop, UncountedStartError } from './restart-guard.ts';
import type { GuardDecision, RestartPolicy } from './restart-guard.ts';
import { listenRpc, RpcError } from './rpc.ts';
import type { RpcHandler, RpcServer } from './rpc.ts';

export const DAEMON_VERSION = '0.3.0';

export interface DaemonComponent {
  name: string;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  status(): Record<string, unknown>;
  /** RPC methods this component serves, each named `<name>.<verb>` (e.g. `snapshots.create`). */
  rpc?: Record<string, RpcHandler>;
}

const COMPONENT_NAME = /^[a-z][a-z0-9-]*$/;
const RPC_VERB = /^[a-z][a-zA-Z0-9-]*$/;

/** Register every component's RPC methods into `handlers` (validated; unavailable until the component has started). */
export function registerComponentRpc(components: DaemonComponent[], handlers: Record<string, RpcHandler>, isStarted: (c: DaemonComponent) => boolean): void {
  const names = new Set<string>();
  for (const c of components) {
    if (!COMPONENT_NAME.test(c.name)) throw new Error(`component name ${JSON.stringify(c.name)} must match ${COMPONENT_NAME}`);
    if (names.has(c.name)) throw new Error(`duplicate component name ${c.name}`);
    names.add(c.name);
  }
  for (const c of components) {
    for (const [method, fn] of Object.entries(c.rpc ?? {})) {
      const verb = method.startsWith(`${c.name}.`) ? method.slice(c.name.length + 1) : '';
      if (!RPC_VERB.test(verb)) throw new Error(`component ${c.name}: RPC method ${JSON.stringify(method)} must be named ${c.name}.<verb>`);
      if (Object.hasOwn(handlers, method)) throw new Error(`RPC method ${method} is already registered`);
      handlers[method] = (params) => {
        if (!isStarted(c)) throw new RpcError('unavailable', `${c.name} is not started yet`);
        return fn(params);
      };
    }
  }
}
export interface DaemonContext { paths: DaemonPaths; log: Logger; now: () => number }
export interface DaemonOptions {
  home: string;
  now?: () => number;
  components?: (ctx: DaemonContext) => DaemonComponent[];
  restartPolicy?: RestartPolicy;
  resetRestartGuard?: boolean;
  logMaxBytes?: number;
}
export interface DaemonHandle { paths: DaemonPaths; status(): Record<string, unknown>; stop(): Promise<void> }

export async function startDaemon(opts: DaemonOptions): Promise<DaemonHandle> {
  const now = opts.now ?? Date.now;
  const paths = daemonPaths(opts.home);
  let lock: DaemonLock;
  try {
    lock = acquireLock(paths.lockFile, paths.pidFile, paths.run);
  } catch (e) {
    if (e instanceof AlreadyRunningError) throw e;
    throw new UncountedStartError(`cannot take the lock: ${(e as Error).message}`, { cause: e });
  }
  const log = createLogger(paths.logFile, now, opts.logMaxBytes);
  const policy = opts.restartPolicy ?? DEFAULT_RESTART_POLICY;
  let guard: GuardDecision;
  try {
    guard = guardStart(paths.restartsFile, now(), process.pid, policy, opts.resetRestartGuard ?? false);
  } catch (e) {
    lock.release();
    log.log('error', 'restart guard state cannot be written; start not counted', { error: (e as Error).message });
    throw new UncountedStartError(`cannot record the start in ${paths.restartsFile}: ${(e as Error).message}`, { cause: e });
  }
  if (!guard.allowed) {
    if (guard.newlyTripped) {
      log.log('error', 'restart guard tripped: not starting until `aihubd --reset-restart-guard`', {
        uncleanInWindow: guard.uncleanInWindow, limit: policy.limit, windowMs: policy.windowMs,
        uncleanInLongWindow: guard.uncleanInLongWindow, longLimit: policy.longLimit, longWindowMs: policy.longWindowMs,
      });
    }
    lock.release();
    throw new CrashLoopError(`restart guard tripped (${guard.uncleanInWindow} unclean exits in ${policy.windowMs} ms, ${guard.uncleanInLongWindow} in ${policy.longWindowMs} ms); run aihubd --reset-restart-guard after fixing the cause`);
  }
  const startedAt = now();
  let planned: DaemonComponent[] = [];
  const started = new Set<DaemonComponent>();
  let server: RpcServer | null = null;
  let state: 'starting' | 'running' | 'stopping' = 'starting';

  const status = (): Record<string, unknown> => {
    const components: Record<string, unknown> = {};
    for (const c of planned) components[c.name] = started.has(c) ? c.status() : { state: 'starting' };
    return { version: DAEMON_VERSION, pid: process.pid, state, startedAt, uptimeMs: now() - startedAt, home: paths.home,
      logDropped: log.dropped(), logCapped: log.capped(),
      restartGuard: { uncleanInWindow: guard.uncleanInWindow, limit: policy.limit, windowMs: policy.windowMs,
        uncleanInLongWindow: guard.uncleanInLongWindow, longLimit: policy.longLimit, longWindowMs: policy.longWindowMs }, components };
  };
  const handlers: Record<string, RpcHandler> = {
    ping: () => ({ pong: true, pid: process.pid, at: now() }),
    status,
  };

  let stopping: Promise<void> | null = null;
  const stop = (clean = true): Promise<void> => {
    stopping ??= (async () => {
      state = 'stopping';
      // Stop accepting, let in-flight requests finish, close idle connections (an idle client must not block a
      // SIGTERM stop: net.Server.close alone waits for every connection to end). Components stop only after that,
      // so the DB is never closed under an in-flight request.
      if (server) await server.close();
      for (const c of [...planned].reverse()) {
        if (!started.has(c)) continue;
        try { await c.stop(); } catch (e) { log.log('error', 'component stop failed', { component: c.name, error: (e as Error).message }); }
      }
      log.log('info', 'stopped', { clean });
      if (clean) markCleanStop(paths.restartsFile, process.pid);   // a failed start stays counted as unclean
      lock.release();
    })();
    return stopping;
  };

  try {
    server = await listenRpc(paths.socket, paths.run, handlers);
    planned = opts.components?.({ paths, log, now }) ?? [];
    registerComponentRpc(planned, handlers, (c) => started.has(c));
    for (const c of planned) {
      await c.start();
      started.add(c);
    }
  } catch (e) {
    log.log('error', 'start failed', { error: (e as Error).message });
    await stop(false);
    throw e;
  }
  state = 'running';
  log.log('info', 'started', { version: DAEMON_VERSION, socket: paths.socket });
  return { paths, status, stop: () => stop(true) };
}
