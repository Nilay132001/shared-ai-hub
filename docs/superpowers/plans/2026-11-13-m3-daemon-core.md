# M3 — Daemon core — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Status: PLAN ONLY.** M3 is not approved for implementation. Nilay reviews this plan first; nothing below is run
> until he approves it.

**Goal:** The `aihubd` daemon core: a single-instance process with a unix-socket RPC (`ping`, `status`), structured logs,
the SQLite schema v1 with migrations and FTS5, a crash-safe spool ingester, a reconciler loop over the `Adapter`
interface (stub adapter only), disk-pressure degraded modes, a kill -9 crash harness, and an approval-gated launchd
agent install — all tested on synthetic data in temp hub homes.

**Architecture:** `packages/daemon` (zero dependencies, Node built-ins only). `daemon.ts` owns the lifecycle: take the
single-instance lock (an exclusive SQLite lock on `run/aihubd.lock`, released by the kernel on any exit, so no stale
lock exists), start the components in order (db → disk → ingest → reconciler), then bind the RPC socket. Every DB
write path commits its data and its source offset in one transaction, so a crash at any instant keeps a whole batch or
none of it, and re-reading after a crash is harmless because event ids are primary keys. Nothing in M3 deletes a file:
stale sockets are replaced by `rename(2)`, and uninstall moves the plist into the hub's `backups/`.

**Tech Stack:** Node 26.7 (type stripping, `node:test`, `node:sqlite` with SQLite 3.53.4 and FTS5, `node:net` unix
sockets, `fs.statfsSync`), macOS `plutil` (lint only, read-only), launchd (only at an approval STOP).

**Spec:** `docs/superpowers/specs/2026-11-11-shared-ai-hub-design.md` (§4 architecture, §5 data and storage and quotas,
§7.2 what is stored, §7.5 history gate, §8 failure handling, §11 guarantees) and the master plan M3 section
(`docs/superpowers/plans/2026-11-11-shared-ai-hub-master-plan.md`). Spool format: M2 contract
`m2-formats.md` §1 (draft v1, 2026-11-13, in the coordinator's shared notes `contracts/`). Published M3 contract:
`contracts/m3-interfaces.md` (draft v1, same folder).

## Global Constraints

- All work inside `~/Developer/shared-ai-hub` (or its worktree). Never write to `~/.claude*`, `~/.codex*`, `~/.cursor*`,
  the real hub home `~/Library/Application Support/AIHub`, `~/Library/LaunchAgents`, or any other repository. Tests use
  temp dirs only (`mkdtempSync(tmpdir())`); temp dirs are left in place (nothing is deleted), as in M1.
- Synthetic data only: no real AI conversation history is read, parsed or indexed (master plan "History security"; the
  5.7 gate is closed). Adapters pointing at a real app store root are refused in code (Task 3.4).
- Zero new dependencies; no `npm install`; no system-setting changes. No TypeScript compiler is installed → typecheck
  skipped (M2 Part A3 proposes one, gated on Nilay).
- TypeScript style: explicit `.ts` import extensions, `import type` for types, no enums, namespaces or parameter
  properties (Node type stripping). Cross-package imports are relative paths (`../../core/src/…`).
- **launchd: no `launchctl` against the real user domain and no write to the real `~/Library/LaunchAgents` without
  Nilay's explicit go at that step** (Task 3.7 Step 9 is a STOP). Tests use a temp LaunchAgents dir and a fake user home.
- **Disk image: none.** A real small APFS disk image for 3.5 is created only with Nilay's approval; until then the real
  full-disk run is reported as "not run".
- **No deletions.** Hub code in M3 never unlinks or truncates: the stale socket is replaced with `rename(2)`, the stale
  lock does not exist (kernel lock), the spool is never truncated or rotated, uninstall moves the plist to `backups/`.
- The daemon never logs or stores raw command text, prompts, tool output or secrets. The spool already excludes them
  (M2 decision 5); records from adapters are stored **metadata-only** (`text = NULL`) until M5 (spec §7.2).
- File writes during implementation use the Write/Edit tools. If a guard, hook or permission blocks a command: stop and
  report the exact command and message; never reword, relocate or work around it.
- Every commit: Conventional Commits, explicit paths staged, message ends with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. One commit per task minimum.
- Spec §11: no task claims more than is guaranteed. 3.5's guarantee is "never deletes pinned data to free space; DB
  writes stop at read-only" — measured with an injected free-space source, not a full disk.

## Decisions (made in this plan; Nilay may overrule)

| # | Decision | Why |
|---|---|---|
| D1 | Single-instance lock = exclusive SQLite lock (`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE`) on `run/aihubd.lock`; pid file informational | Node has no `flock`; an fcntl lock is released by the kernel on kill -9, so there is no stale-lock takeover race and nothing to delete. Verified: 5 simultaneous starts → exactly one survives; kill -9 → next start succeeds |
| D2 | Socket `run/aihubd.sock` in a 0700 dir, bound under a temp name, `chmod 0600`, then `rename(2)` onto the fixed path | A stale socket from a crash is replaced atomically, never unlinked; no window where the socket is world-accessible |
| D3 | RPC = newline-delimited JSON `{"v":1,"id","method","params"}` → `{"v":1,"id","result"}` / `{"v":1,"id","error":{code,message}}`, 1 MiB request cap | Simple, testable with `nc -U`; M10's MCP server and the CLI reuse `client.ts` |
| D4 | Schema version = `PRAGMA user_version`; each migration in its own `BEGIN IMMEDIATE` transaction; DB newer than the code → refuse to open; migration 1 frozen by a golden SQL file | Downgrades never silently corrupt; a changed v1 fails the build |
| D5 | `journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000`, all tables `STRICT` | FULL makes a committed batch survive power loss (NORMAL only survives process crashes); STRICT catches type bugs |
| D6 | Extra table `quarantine` (not in the master-plan list) holding offset, length, reason, sha256 and a ≤ 4 KiB sample of each bad spool line | Spec §8: partial lines are "quarantined, counted"; the spool carries no secrets (M2 decision 5), so a sample is safe and helps debugging |
| D7 | Spool offsets are byte offsets keyed by `spool:<file name>` plus the inode; a new inode or a file shorter than the offset → re-read from 0 (dedupe makes it safe) | The hook only appends; replacement is the only other case |
| D8 | Session state from the spool: `SessionEnd` → `ended`, any other event → `active`, applied only when the event is not older than the session's latest activity | Out-of-order lines must not revive or end a session wrongly; M9.2 refines interruption per app |
| D9 | Reconciler stores adapter records metadata-only (`text = NULL`, nothing in `records_fts`) | No content may be stored before M5 policy/taint/redaction (spec §7.2) |
| D10 | Store-root guard refuses `~/.claude`, `~/.codex`, `~/.cursor`, `~/Library/Application Support/Cursor`, anything inside them, any parent of them, and any symlink resolving into them, while the 5.7 gate is closed; the lexical check runs before any file-system call | The real stores are never touched, not even stat'ed, by M3; M4 adds the lab-cwd exception inside its adapters |
| D11 | Degraded modes on volume usage of the hub home: `thin` ≥ 80 %, `pinned-only` ≥ 95 %, `read-only` when free < 256 MiB or a write fails with ENOSPC/SQLITE_FULL; 2-point hysteresis; read-only exits at 2 × 256 MiB free | Master plan 3.5 thresholds; hysteresis avoids flapping. M3 has no snapshots, so `thin`/`pinned-only` only change `status` (M6 acts on them); `read-only` stops all DB writes (ingest, reconcile) — the spool keeps the events |
| D12 | launchd label `local.aihub.aihubd`; `KeepAlive {SuccessfulExit:false}`, `RunAtLoad`, `ThrottleInterval 10`, `ProcessType Background`, `Umask 077`, `AIHUB_HOME` set explicitly | `local.` avoids implying a domain we do not own; restart on crash but not after a clean stop |
| D13 | The daemon's own paths (`run/`, socket, lock, pid, log, spool file, backups) live in `packages/daemon/src/daemon-paths.ts`, not in `packages/core/src/paths.ts` | M2 Part A1 edits `paths.ts`; keeping M3 out of it avoids a merge conflict. After M2 merges, `spoolFile` should come from core (open item O1) |
| D14 | `Adapter.sessionMeta(sessionId)` takes the session id (the master plan writes `sessionMeta()`), and `readRecords` takes a `limit` | A per-session meta call is what the reconciler and the 4.1 cwd check need; the limit bounds a transaction |

## Dependencies

None new. Runtime: Node built-ins only (`node:sqlite`, `node:net`, `node:fs`, `node:crypto`, `node:zlib`,
`node:child_process`). `node:sqlite` is available in Node 26.7.0 without a flag and without a warning; SQLite version
3.53.4; FTS5 compiled in (checked 2026-11-13: `new DatabaseSync(':memory:').exec('create virtual table t using fts5(a)')`).
System tool used read-only in one test: `/usr/bin/plutil -lint` (skipped if absent).

## Approval gates (Nilay's explicit go needed at that moment)

| Gate | Where | Until approved |
|---|---|---|
| Implement M3 at all | whole plan | plan only |
| Real small APFS disk image for the 3.5 full-disk run (`hdiutil create -size 64m …`, mount, fill to 95 % / 100 %, run the daemon with `AIHUB_HOME` on it) | Task 3.5 Step 8 | "not run, needs Nilay's approval" in the M3 report |
| `aihub daemon install --approve` into the real `~/Library/LaunchAgents` (writes the plist and runs `launchctl bootstrap gui/<uid>`) and any `uninstall --approve` there (`launchctl bootout`) | Task 3.7 Step 9 | **STOP** — not run; tests use temp dirs and a fake home only |
| Merging the M3 branch to `main` | after independent review | not merged |

## File Structure

```
packages/daemon/src/
  daemon-paths.ts     # run dir, socket (≤ 103 bytes), lock, pid, log, spool file, backups — under the hub home
  log.ts              # structured NDJSON logger (sync append, 0600)
  lock.ts             # single-instance lock (exclusive SQLite lock) + pid file
  rpc.ts              # NDJSON RPC protocol, request handling, 0600 socket listener (rename into place)
  client.ts           # rpcCall(socket, method, params, timeout)
  daemon.ts           # lifecycle: lock → components → socket; ping/status; stop in reverse
  main.ts             # `aihubd` entry point (exit 0 / 1 / 3)
  schema.ts           # MIGRATIONS (v1 SQL), SCHEMA_VERSION
  db.ts               # openDb (WAL, FULL, FK, busy timeout), migrate, tx, schemaSql
  spool-record.ts     # M2 spool record v1 validation
  ingest.ts           # ingestSpool: CRC verify, quarantine, dedupe, transactional offsets
  ingest-service.ts   # periodic ingest component
  adapter.ts          # Adapter interface, store-root guard, StubAdapter
  reconciler.ts       # reconciler component (30 s + on start), idle/interrupted marking
  disk.ts             # free-space source, nextMode, disk monitor component
  services.ts         # hubComponents(): db → disk → ingest → reconciler
  launchd.ts          # plist render, approval-gated install/uninstall logic
packages/daemon/test/
  helpers.ts  spool-fixtures.ts  crash-worker.ts  fixtures/schema-v1.sql
  rpc.test.ts daemon.test.ts db.test.ts ingest.test.ts daemon-ingest.test.ts reconciler.test.ts disk.test.ts
  crash.test.ts launchd.test.ts
packages/cli/src/main.ts            # `aihub daemon install|uninstall [--approve] [--launch-agents-dir DIR]`
packages/cli/test/daemon-cli.test.ts
```

No existing file is modified. `scripts/check.sh` already discovers every `*.test.ts` under `packages/`.

---

### Task 3.1: `aihubd` process, unix-socket RPC, structured logs, single-instance lock

**Files:**
- Create: `packages/daemon/src/daemon-paths.ts`, `log.ts`, `lock.ts`, `rpc.ts`, `client.ts`, `daemon.ts`, `main.ts`
- Test: `packages/daemon/test/helpers.ts`, `packages/daemon/test/rpc.test.ts`, `packages/daemon/test/daemon.test.ts`

**Interfaces:**
- Consumes: `hubHome(env)`, `hubPaths(home)`, `HubPaths` from `packages/core/src/paths.ts`.
- Produces:
  - `daemonPaths(home: string): DaemonPaths` — `HubPaths` plus `run`, `socket` (`<home>/run/aihubd.sock`), `lockFile`,
    `pidFile`, `logFile` (`<home>/logs/aihubd.log`), `spoolFile` (`<home>/spool/events.ndjson`), `backups`; throws if
    the socket path exceeds `MAX_SOCKET_PATH_BYTES = 103`.
  - `createLogger(file, now?): Logger` with `log(level, msg, fields?)`; `nullLogger`.
  - `acquireLock(lockFile, pidFile, runDir): DaemonLock` (throws `AlreadyRunningError`).
  - `handleLine(line, handlers): Promise<string>`, `listenRpc(socketPath, runDir, handlers): Promise<Server>`,
    `RpcError(code, message)`, `RPC_VERSION = 1`, `MAX_REQUEST_BYTES`.
  - `rpcCall(socketPath, method, params?, timeoutMs?): Promise<unknown>` (rejects with `RpcCallError{code}`).
  - `startDaemon({home, now?, components?}): Promise<DaemonHandle>`; `DaemonComponent {name, start, stop, status}`;
    `DaemonContext {paths, log, now}`; `DAEMON_VERSION`.
  - `aihubd` = `node packages/daemon/src/main.ts`; exit 0 after SIGTERM/SIGINT, 3 if already running, 1 on start failure.
  - Test helpers: `tempHome()`, `spawnDaemon(home)`, `waitForPing(socket)`, `waitFor(cond)`.

- [ ] **Step 1: Write the test helpers**

**File: `packages/daemon/test/helpers.ts`**

```ts
// packages/daemon/test/helpers.ts — temp hub homes and a spawned aihubd for integration tests. Temp dirs are left in
// the OS temp dir (nothing is deleted), like the M1 tests.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpcCall } from '../src/client.ts';

export const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

// Short prefix: the socket path must stay under 104 bytes.
export const tempHome = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'aih-')));

export interface Spawned { child: ChildProcess; stdout: () => string; stderr: () => string; exited: Promise<number | null> }

export function spawnDaemon(home: string, extraEnv: Record<string, string> = {}): Spawned {
  const child = spawn(process.execPath, [MAIN], { env: { ...process.env, AIHUB_HOME: home, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout!.on('data', (b) => { out += b; });
  child.stderr!.on('data', (b) => { err += b; });
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return { child, stdout: () => out, stderr: () => err, exited };
}

export async function waitForPing(socket: string, timeoutMs = 5000): Promise<void> {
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
```

- [ ] **Step 2: Write the failing RPC tests**

**File: `packages/daemon/test/rpc.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { handleLine, listenRpc, RpcError } from '../src/rpc.ts';
import { rpcCall } from '../src/client.ts';
import { tempHome } from './helpers.ts';

const handlers = {
  echo: (p: Record<string, unknown>) => ({ got: p }),
  boom: () => { throw new Error('secret detail'); },
  busy: () => { throw new RpcError('unavailable', 'db is read-only'); },
};
const parse = async (line: string) => JSON.parse(await handleLine(line, handlers));

test('a valid request gets its result with the same id', async () => {
  assert.deepEqual(await parse('{"v":1,"id":7,"method":"echo","params":{"a":1}}'), { v: 1, id: 7, result: { got: { a: 1 } } });
  assert.deepEqual(await parse('{"v":1,"id":"x","method":"echo"}'), { v: 1, id: 'x', result: { got: {} } });
});

test('malformed requests get bad-request', async () => {
  for (const line of ['not json', '[]', '{"v":2,"id":1,"method":"echo"}', '{"v":1,"method":"echo"}',
    '{"v":1,"id":1,"method":5}', '{"v":1,"id":1,"method":"echo","params":[]}']) {
    assert.equal((await parse(line)).error.code, 'bad-request', line);
  }
});

test('unknown and inherited method names get unknown-method', async () => {
  assert.equal((await parse('{"v":1,"id":1,"method":"nope"}')).error.code, 'unknown-method');
  assert.equal((await parse('{"v":1,"id":1,"method":"toString"}')).error.code, 'unknown-method');
});

test('handler errors: RpcError code passes through, anything else is internal with no detail', async () => {
  assert.deepEqual((await parse('{"v":1,"id":1,"method":"busy"}')).error, { code: 'unavailable', message: 'db is read-only' });
  assert.deepEqual((await parse('{"v":1,"id":1,"method":"boom"}')).error, { code: 'internal', message: 'internal error' });
});

test('listenRpc: socket 0600 in a 0700 dir, replaces a stale socket file, answers calls', async () => {
  const run = join(tempHome(), 'run');
  mkdirSync(run, { mode: 0o755 });
  const sock = join(run, 'aihubd.sock');
  writeFileSync(sock, 'stale');                 // a leftover file at the socket path
  const server = await listenRpc(sock, run, handlers);
  try {
    assert.equal(statSync(sock).mode & 0o777, 0o600);
    assert.ok(statSync(sock).isSocket());
    assert.equal(statSync(run).mode & 0o777, 0o700);
    assert.deepEqual(await rpcCall(sock, 'echo', { b: 2 }), { got: { b: 2 } });
  } finally {
    await new Promise((r) => server.close(r));
  }
});
```

- [ ] **Step 3: Write the failing daemon tests** (start twice → second exits 3; socket 0600; kill -9 recovery; five racing starts)

**File: `packages/daemon/test/daemon.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { daemonPaths, MAX_SOCKET_PATH_BYTES } from '../src/daemon-paths.ts';
import { rpcCall } from '../src/client.ts';
import { spawnDaemon, tempHome, waitForPing } from './helpers.ts';

test('daemonPaths: everything under the home; an over-long socket path is refused', () => {
  const p = daemonPaths('/tmp/h');
  assert.equal(p.socket, '/tmp/h/run/aihubd.sock');
  assert.equal(p.lockFile, '/tmp/h/run/aihubd.lock');
  assert.equal(p.logFile, '/tmp/h/logs/aihubd.log');
  assert.equal(p.spoolFile, '/tmp/h/spool/events.ndjson');
  assert.throws(() => daemonPaths('/' + 'x'.repeat(MAX_SOCKET_PATH_BYTES)), /over the macOS limit/);
});

test('aihubd: ping and status over a 0600 socket; second start exits 3; SIGTERM stops it', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const a = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    assert.equal(statSync(p.socket).mode & 0o777, 0o600);
    assert.equal(statSync(p.run).mode & 0o777, 0o700);
    const pong = await rpcCall(p.socket, 'ping') as { pong: boolean; pid: number };
    assert.equal(pong.pong, true);
    assert.equal(pong.pid, a.child.pid);
    const st = await rpcCall(p.socket, 'status') as { pid: number; home: string; version: string };
    assert.equal(st.pid, a.child.pid);
    assert.equal(st.home, home);
    assert.equal(readFileSync(p.pidFile, 'utf8'), `${a.child.pid}\n`);

    const b = spawnDaemon(home);
    assert.equal(await b.exited, 3);
    assert.match(b.stderr(), /already running/);
    assert.equal(((await rpcCall(p.socket, 'ping')) as { pid: number }).pid, a.child.pid, 'first daemon still serving');
  } finally {
    a.child.kill('SIGTERM');
  }
  assert.equal(await a.exited, 0);
  const log = readFileSync(p.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.map((l) => l.msg), ['started', 'stopped']);
});

test('aihubd: after kill -9 the lock is free and a new daemon replaces the stale socket', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const a = spawnDaemon(home);
  await waitForPing(p.socket);
  a.child.kill('SIGKILL');
  await a.exited;
  const b = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    assert.equal(((await rpcCall(p.socket, 'ping')) as { pid: number }).pid, b.child.pid);
  } finally {
    b.child.kill('SIGTERM');
  }
  assert.equal(await b.exited, 0);
});

test('aihubd: five simultaneous starts → exactly one keeps running', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const all = Array.from({ length: 5 }, () => spawnDaemon(home));
  await waitForPing(p.socket);
  const winner = ((await rpcCall(p.socket, 'ping')) as { pid: number }).pid;
  const losers = all.filter((s) => s.child.pid !== winner);
  assert.equal(losers.length, 4);
  assert.deepEqual(await Promise.all(losers.map((s) => s.exited)), [3, 3, 3, 3]);
  const w = all.find((s) => s.child.pid === winner)!;
  w.child.kill('SIGTERM');
  assert.equal(await w.exited, 0);
});
```

- [ ] **Step 4: Run the tests to verify they fail**

Run: `node --test packages/daemon/test/rpc.test.ts packages/daemon/test/daemon.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../src/rpc.ts` / `../src/client.ts`.

- [ ] **Step 5: Implement the paths, logger and lock**

**File: `packages/daemon/src/daemon-paths.ts`**

```ts
// packages/daemon/src/daemon-paths.ts — daemon-only paths under the hub home (spec §5). Pure: creates nothing.
// The spool file name is a placeholder until the M2 spool contract lands (see the M3 plan, "align with M2").
import { join } from 'node:path';
import { hubPaths } from '../../core/src/paths.ts';
import type { HubPaths } from '../../core/src/paths.ts';

export interface DaemonPaths extends HubPaths {
  run: string; socket: string; lockFile: string; pidFile: string; logFile: string; spoolFile: string; backups: string;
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
    ...p, run, socket, lockFile: join(run, 'aihubd.lock'), pidFile: join(run, 'aihubd.pid'),
    logFile: join(p.logs, 'aihubd.log'), spoolFile: join(p.spool, 'events.ndjson'), backups: join(home, 'backups'),
  };
}
```

**File: `packages/daemon/src/log.ts`**

```ts
// packages/daemon/src/log.ts — structured logs: one JSON object per line, appended synchronously (a crash loses nothing
// already logged). Callers log ids, counts and reasons only — never spool payloads, record text or secrets.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, string | number | boolean | null>;
export interface Logger { log(level: LogLevel, msg: string, fields?: LogFields): void }

export function createLogger(file: string, now: () => number = Date.now): Logger {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  return {
    log(level, msg, fields = {}) {
      const line = JSON.stringify({ at: new Date(now()).toISOString(), level, msg, pid: process.pid, ...fields });
      appendFileSync(file, line + '\n', { mode: 0o600 });
    },
  };
}

export const nullLogger: Logger = { log() {} };
```

**File: `packages/daemon/src/lock.ts`**

```ts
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
```

- [ ] **Step 6: Implement the RPC protocol, listener and client**

**File: `packages/daemon/src/rpc.ts`**

```ts
// packages/daemon/src/rpc.ts — newline-delimited JSON RPC over a unix socket (contract: m3-interfaces.md §1).
// Request:  {"v":1,"id":<int|string>,"method":"ping","params":{}}\n
// Response: {"v":1,"id":<same>,"result":{...}}\n  or  {"v":1,"id":<same|null>,"error":{"code":"...","message":"..."}}\n
// The socket is bound under a fresh temporary name inside the 0700 run dir, chmod 0600, then renamed onto the fixed
// path, so a stale socket left by a crash is replaced atomically (never unlinked) and no client ever sees a 0755 socket.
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

function serveConnection(sock: Socket, handlers: Record<string, RpcHandler>): void {
  let buf = '';
  let chain = Promise.resolve();
  sock.setEncoding('utf8');
  sock.on('error', () => sock.destroy());
  sock.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim() === '') continue;
      chain = chain.then(async () => { if (!sock.destroyed) sock.write(await handleLine(line, handlers)); });
    }
    if (Buffer.byteLength(buf) > MAX_REQUEST_BYTES) {
      buf = '';
      chain = chain.then(() => { sock.end(errorResponse(null, 'too-large', `request over ${MAX_REQUEST_BYTES} bytes`)); });
    }
  });
}

export async function listenRpc(socketPath: string, runDir: string, handlers: Record<string, RpcHandler>): Promise<Server> {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  const tmp = join(runDir, `aihubd.${process.pid}.${Date.now()}.sock`);
  const server = createServer((s) => serveConnection(s, handlers));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(tmp, () => { server.off('error', reject); resolve(); });
  });
  chmodSync(tmp, 0o600);
  renameSync(tmp, socketPath);
  return server;
}
```

**File: `packages/daemon/src/client.ts`**

```ts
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
      const res = JSON.parse(buf.slice(0, nl)) as { result?: unknown; error?: { code: string; message: string } };
      if (res.error) reject(new RpcCallError(res.error.code, res.error.message));
      else resolve(res.result);
    });
  });
}
```

- [ ] **Step 7: Implement the daemon lifecycle and entry point**

**File: `packages/daemon/src/daemon.ts`**

```ts
// packages/daemon/src/daemon.ts — aihubd lifecycle: lock → components → RPC socket; stop in reverse order.
// Components (DB, ingester, reconciler, disk monitor) are created by a factory that runs only after the lock is held.
import type { Server } from 'node:net';
import { acquireLock } from './lock.ts';
import type { DaemonLock } from './lock.ts';
import { createLogger } from './log.ts';
import type { Logger } from './log.ts';
import { daemonPaths } from './daemon-paths.ts';
import type { DaemonPaths } from './daemon-paths.ts';
import { listenRpc } from './rpc.ts';
import type { RpcHandler } from './rpc.ts';

export const DAEMON_VERSION = '0.3.0';

export interface DaemonComponent {
  name: string;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  status(): Record<string, unknown>;
}
export interface DaemonContext { paths: DaemonPaths; log: Logger; now: () => number }
export interface DaemonOptions {
  home: string;
  now?: () => number;
  components?: (ctx: DaemonContext) => DaemonComponent[];
}
export interface DaemonHandle { paths: DaemonPaths; status(): Record<string, unknown>; stop(): Promise<void> }

export async function startDaemon(opts: DaemonOptions): Promise<DaemonHandle> {
  const now = opts.now ?? Date.now;
  const paths = daemonPaths(opts.home);
  const lock: DaemonLock = acquireLock(paths.lockFile, paths.pidFile, paths.run);   // throws AlreadyRunningError
  const log = createLogger(paths.logFile, now);
  const startedAt = now();
  const started: DaemonComponent[] = [];
  let server: Server | null = null;

  const status = (): Record<string, unknown> => {
    const components: Record<string, unknown> = {};
    for (const c of started) components[c.name] = c.status();
    return { version: DAEMON_VERSION, pid: process.pid, startedAt, uptimeMs: now() - startedAt, home: paths.home, components };
  };
  const handlers: Record<string, RpcHandler> = {
    ping: () => ({ pong: true, pid: process.pid, at: now() }),
    status,
  };

  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      for (const c of [...started].reverse()) {
        try { await c.stop(); } catch (e) { log.log('error', 'component stop failed', { component: c.name, error: (e as Error).message }); }
      }
      log.log('info', 'stopped', {});
      lock.release();
    })();
    return stopping;
  };

  try {
    for (const c of opts.components?.({ paths, log, now }) ?? []) {
      await c.start();
      started.push(c);
    }
    server = await listenRpc(paths.socket, paths.run, handlers);
  } catch (e) {
    log.log('error', 'start failed', { error: (e as Error).message });
    await stop();
    throw e;
  }
  log.log('info', 'started', { version: DAEMON_VERSION, socket: paths.socket });
  return { paths, status, stop };
}
```

**File: `packages/daemon/src/main.ts`**

```ts
// packages/daemon/src/main.ts — `aihubd` entry point. Exit codes: 0 stopped by signal, 3 already running, 1 start failure.
import { hubHome } from '../../core/src/paths.ts';
import { startDaemon } from './daemon.ts';
import { AlreadyRunningError } from './lock.ts';

try {
  const d = await startDaemon({ home: hubHome() });
  const shutdown = () => { void d.stop().then(() => process.exit(0)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdout.write(`aihubd ready ${d.paths.socket}\n`);
} catch (e) {
  if (e instanceof AlreadyRunningError) { process.stderr.write(`aihubd: ${e.message}\n`); process.exit(3); }
  process.stderr.write(`aihubd: start failed: ${(e as Error).message}\n`);
  process.exit(1);
}
```

- [ ] **Step 8: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/rpc.test.ts packages/daemon/test/daemon.test.ts`
Expected: `ℹ pass 9`, `ℹ fail 0`.

- [ ] **Step 9: Run the whole check**

Run: `npm run test:node`
Expected: all Node tests pass (M1 baseline 313 + 9 = 322), exit 0.

- [ ] **Step 10: Commit**

```bash
git add packages/daemon/src/daemon-paths.ts packages/daemon/src/log.ts packages/daemon/src/lock.ts packages/daemon/src/rpc.ts packages/daemon/src/client.ts packages/daemon/src/daemon.ts packages/daemon/src/main.ts packages/daemon/test/helpers.ts packages/daemon/test/rpc.test.ts packages/daemon/test/daemon.test.ts
git commit -m "feat(daemon): aihubd with single-instance lock, 0600 unix-socket RPC (ping, status) and structured logs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3.2: SQLite schema v1, migrations, WAL, FTS5 `records_fts`

**Files:**
- Create: `packages/daemon/src/schema.ts`, `packages/daemon/src/db.ts`
- Test: `packages/daemon/test/db.test.ts`, `packages/daemon/test/fixtures/schema-v1.sql`

**Interfaces:**
- Consumes: `tempHome()` from `test/helpers.ts` (Task 3.1).
- Produces:
  - `MIGRATIONS: readonly Migration[]` (`{version, sql}`), `SCHEMA_VERSION = 1`.
  - `openDb(file, migrations?): DatabaseSync` (creates the dir 0700, WAL, `synchronous=FULL`, FK on, busy 5 s, migrates).
  - `migrate(db, migrations?): {from, to}`; `userVersion(db)`; `tx(db, fn)` (`BEGIN IMMEDIATE` … `COMMIT`/`ROLLBACK`);
    `schemaSql(db)` (creation-ordered schema text, FTS shadow tables excluded); `SchemaTooNewError`.
  - Tables (columns in the contract `m3-interfaces.md` §3): `sessions`, `events`, `records`, `records_fts` (+ triggers
    `records_ai/ad/au`), `snapshots`, `tasks`, `items`, `leases`, `audit`, `ingest_offsets`, `quarantine`.

- [ ] **Step 1: Write the failing DB tests**

**File: `packages/daemon/test/db.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, openDb, schemaSql, SchemaTooNewError, tx, userVersion } from '../src/db.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../src/schema.ts';
import { tempHome } from './helpers.ts';

const GOLDEN = readFileSync(new URL('./fixtures/schema-v1.sql', import.meta.url), 'utf8');
const dbFile = () => join(tempHome(), 'db', 'aihub.sqlite');

test('migrate up from empty: v1, WAL, foreign keys on, schema equals the v1 golden', () => {
  const db = openDb(dbFile());
  assert.equal(SCHEMA_VERSION, 1);
  assert.equal(userVersion(db), 1);
  assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
  assert.equal(schemaSql(db), GOLDEN);
  db.close();
});

test('every master-plan table exists', () => {
  const db = openDb(dbFile());
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table')").all() as { name: string }[]).map((r) => r.name);
  for (const t of ['sessions', 'records', 'events', 'snapshots', 'tasks', 'items', 'leases', 'audit', 'ingest_offsets', 'records_fts', 'quarantine']) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  db.close();
});

test('migrate up from a v1 fixture: no-op, data kept; a later migration applies on top', () => {
  const file = dbFile();
  const fixture = openDb(file, []);                 // empty DB, then the golden v1 SQL as a frozen fixture
  fixture.exec(GOLDEN);
  fixture.exec('PRAGMA user_version = 1');
  fixture.prepare("INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES ('spool:events.ndjson', 1, 42, 0)").run();
  fixture.close();

  const db = openDb(file);
  assert.deepEqual(migrate(db), { from: 1, to: 1 });
  assert.equal((db.prepare('SELECT offset FROM ingest_offsets').get() as { offset: number }).offset, 42);
  const v2 = [...MIGRATIONS, { version: 2, sql: 'ALTER TABLE sessions ADD COLUMN label TEXT;' }];
  assert.deepEqual(migrate(db, v2), { from: 1, to: 2 });
  assert.equal((db.prepare('SELECT offset FROM ingest_offsets').get() as { offset: number }).offset, 42);
  db.close();
});

test('a failing migration rolls back completely and leaves the version unchanged', () => {
  const db = openDb(dbFile());
  const bad = [...MIGRATIONS, { version: 2, sql: 'CREATE TABLE extra (x INTEGER); CREATE TABLE sessions (x INTEGER);' }];
  assert.throws(() => migrate(db, bad), /already exists/);
  assert.equal(userVersion(db), 1);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'extra'").get(), undefined);
  db.close();
});

test('a database newer than this daemon is refused', () => {
  const file = dbFile();
  const raw = openDb(file);
  raw.exec('PRAGMA user_version = 99');
  raw.close();
  assert.throws(() => openDb(file), SchemaTooNewError);
});

test('records_fts follows inserts, updates and deletes; NULL text is not indexed', () => {
  const db = openDb(dbFile());
  const ins = db.prepare("INSERT INTO records (app, session_id, record_id, source_offset, at, kind, text, ingested_at) VALUES ('claude', 's', ?, 0, 0, 'user', ?, 0)");
  ins.run('r1', 'synthetic lighthouse keeper');
  ins.run('r2', null);
  const hits = (q: string) => (db.prepare('SELECT rowid FROM records_fts WHERE records_fts MATCH ?').all(q) as unknown[]).length;
  assert.equal(hits('lighthouse'), 1);
  db.prepare("UPDATE records SET text = 'synthetic harbour pilot' WHERE record_id = 'r1'").run();
  assert.equal(hits('lighthouse'), 0);
  assert.equal(hits('harbour'), 1);
  db.prepare("UPDATE records SET text = 'now indexed' WHERE record_id = 'r2'").run();
  assert.equal(hits('indexed'), 1);
  db.prepare("DELETE FROM records WHERE record_id = 'r1'").run();
  assert.equal(hits('harbour'), 0);
  db.exec("INSERT INTO records_fts (records_fts) VALUES ('integrity-check')");
  db.close();
});

test('constraints: bad enum values and orphan items are rejected; tx rolls back on throw', () => {
  const db = openDb(dbFile());
  assert.throws(() => db.prepare("INSERT INTO sessions (app, session_id, first_seen_at, last_activity_at, updated_at) VALUES ('vim', 's', 0, 0, 0)").run(), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO items (id, task_id, kind, state, provenance, source_app, source_session, created_at, updated_at) VALUES ('i', 'no-task', 'k', 'done', 'recorded', 'claude', 's', 0, 0)").run(), /FOREIGN KEY/);
  assert.throws(() => tx(db, () => {
    db.prepare("INSERT INTO ingest_offsets (source, offset, updated_at) VALUES ('x', 1, 0)").run();
    throw new Error('abort');
  }), /abort/);
  assert.equal(db.prepare("SELECT 1 FROM ingest_offsets WHERE source = 'x'").get(), undefined);
  db.close();
});

test('a second connection reads while a write transaction is open (WAL)', () => {
  const file = dbFile();
  const w = openDb(file);
  const r = new DatabaseSync(file, { readOnly: true });
  w.exec('BEGIN IMMEDIATE');
  w.prepare("INSERT INTO ingest_offsets (source, offset, updated_at) VALUES ('y', 1, 0)").run();
  assert.equal(r.prepare('SELECT count(*) AS n FROM ingest_offsets').get()!.n, 0);
  w.exec('COMMIT');
  assert.equal(r.prepare('SELECT count(*) AS n FROM ingest_offsets').get()!.n, 1);
  r.close();
  w.close();
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/db.test.ts`
Expected: FAIL — `ENOENT` for `fixtures/schema-v1.sql` / `ERR_MODULE_NOT_FOUND` for `../src/db.ts`.

- [ ] **Step 3: Write the schema**

**File: `packages/daemon/src/schema.ts`**

```ts
// packages/daemon/src/schema.ts — SQLite schema migrations (contract: m3-interfaces.md §3). The schema version is
// `PRAGMA user_version`. A released migration is never edited: later milestones append migrations; the v1 golden
// (test/fixtures/schema-v1.sql) fails the build if migration 1 changes.
export interface Migration { version: number; sql: string }

const V1 = `
CREATE TABLE sessions (
  app TEXT NOT NULL CHECK (app IN ('claude','codex','cursor')),
  session_id TEXT NOT NULL,
  worktree TEXT,
  cwd TEXT,
  transcript_path TEXT,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','idle','interrupted','ended')),
  access TEXT NOT NULL DEFAULT 'restricted' CHECK (access IN ('restricted','internal','open')),
  first_seen_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app, session_id)
) STRICT;

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  app TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event TEXT NOT NULL,
  worktree TEXT,
  tool TEXT,
  payload TEXT NOT NULL,
  source TEXT NOT NULL,
  source_offset INTEGER NOT NULL,
  ingested_at INTEGER NOT NULL
) STRICT;
CREATE INDEX events_session ON events (app, session_id, at);

CREATE TABLE records (
  id INTEGER PRIMARY KEY,
  app TEXT NOT NULL,
  session_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  source_offset INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0,1)),
  ingested_at INTEGER NOT NULL,
  UNIQUE (app, session_id, record_id)
) STRICT;

CREATE VIRTUAL TABLE records_fts USING fts5(text, content='records', content_rowid='id');
CREATE TRIGGER records_ai AFTER INSERT ON records WHEN new.text IS NOT NULL BEGIN
  INSERT INTO records_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER records_ad AFTER DELETE ON records WHEN old.text IS NOT NULL BEGIN
  INSERT INTO records_fts (records_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER records_au AFTER UPDATE OF text ON records BEGIN
  INSERT INTO records_fts (records_fts, rowid, text) SELECT 'delete', old.id, old.text WHERE old.text IS NOT NULL;
  INSERT INTO records_fts (rowid, text) SELECT new.id, new.text WHERE new.text IS NOT NULL;
END;

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  worktree TEXT NOT NULL,
  ref TEXT NOT NULL,
  commit_sha TEXT,
  at INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('ok','partial','failed'))
) STRICT;

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  worktree TEXT NOT NULL,
  branch TEXT,
  ticket TEXT,
  state TEXT NOT NULL CHECK (state IN ('active','closed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('done','probably-done','uncertain','remaining')),
  provenance TEXT NOT NULL CHECK (provenance IN ('recorded','declared','inferred')),
  source_app TEXT NOT NULL,
  source_session TEXT NOT NULL,
  source_record TEXT,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
  text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE leases (
  worktree TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  session_id TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  calling_app TEXT NOT NULL,
  provider TEXT NOT NULL,
  items TEXT NOT NULL,
  reason TEXT NOT NULL
) STRICT;

CREATE TABLE ingest_offsets (
  source TEXT PRIMARY KEY,
  inode INTEGER,
  offset INTEGER NOT NULL CHECK (offset >= 0),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE quarantine (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  inode INTEGER,
  offset INTEGER NOT NULL,
  length INTEGER NOT NULL,
  reason TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  sample TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (source, inode, offset)
) STRICT;
`;

export const MIGRATIONS: readonly Migration[] = Object.freeze([{ version: 1, sql: V1 }]);
export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
```

- [ ] **Step 4: Write the DB module**

**File: `packages/daemon/src/db.ts`**

```ts
// packages/daemon/src/db.ts — open the hub database: WAL, foreign keys, busy timeout, migrations in one transaction each.
// synchronous=FULL: a committed ingest batch (events + its offset) survives power loss, not only a process crash.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './schema.ts';
import type { Migration } from './schema.ts';

export class SchemaTooNewError extends Error {}

export function userVersion(db: DatabaseSync): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

export function migrate(db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS): { from: number; to: number } {
  const from = userVersion(db);
  const latest = migrations.length === 0 ? 0 : migrations[migrations.length - 1].version;
  if (from > latest) throw new SchemaTooNewError(`database schema v${from} is newer than this aihubd (v${latest}); refusing to open`);
  for (const m of migrations) {
    if (m.version <= from) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return { from, to: userVersion(db) };
}

export function openDb(file: string, migrations: readonly Migration[] = MIGRATIONS): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { timeout: 5000, enableForeignKeyConstraints: true });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  migrate(db, migrations);
  return db;
}

export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function schemaSql(db: DatabaseSync): string {
  const rows = db.prepare(
    "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'records_fts_%' ORDER BY rowid",
  ).all() as { sql: string }[];
  return rows.map((r) => r.sql.trim() + ';').join('\n') + '\n';
}
```

- [ ] **Step 5: Write the v1 golden schema fixture** (exactly what `schemaSql` returns for a fresh v1 database; a later
edit to migration 1 makes `db.test.ts` fail)

**File: `packages/daemon/test/fixtures/schema-v1.sql`**

```sql
CREATE TABLE sessions (
  app TEXT NOT NULL CHECK (app IN ('claude','codex','cursor')),
  session_id TEXT NOT NULL,
  worktree TEXT,
  cwd TEXT,
  transcript_path TEXT,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','idle','interrupted','ended')),
  access TEXT NOT NULL DEFAULT 'restricted' CHECK (access IN ('restricted','internal','open')),
  first_seen_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app, session_id)
) STRICT;
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  app TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event TEXT NOT NULL,
  worktree TEXT,
  tool TEXT,
  payload TEXT NOT NULL,
  source TEXT NOT NULL,
  source_offset INTEGER NOT NULL,
  ingested_at INTEGER NOT NULL
) STRICT;
CREATE INDEX events_session ON events (app, session_id, at);
CREATE TABLE records (
  id INTEGER PRIMARY KEY,
  app TEXT NOT NULL,
  session_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  source_offset INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0,1)),
  ingested_at INTEGER NOT NULL,
  UNIQUE (app, session_id, record_id)
) STRICT;
CREATE VIRTUAL TABLE records_fts USING fts5(text, content='records', content_rowid='id');
CREATE TRIGGER records_ai AFTER INSERT ON records WHEN new.text IS NOT NULL BEGIN
  INSERT INTO records_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER records_ad AFTER DELETE ON records WHEN old.text IS NOT NULL BEGIN
  INSERT INTO records_fts (records_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER records_au AFTER UPDATE OF text ON records BEGIN
  INSERT INTO records_fts (records_fts, rowid, text) SELECT 'delete', old.id, old.text WHERE old.text IS NOT NULL;
  INSERT INTO records_fts (rowid, text) SELECT new.id, new.text WHERE new.text IS NOT NULL;
END;
CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  worktree TEXT NOT NULL,
  ref TEXT NOT NULL,
  commit_sha TEXT,
  at INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('ok','partial','failed'))
) STRICT;
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  worktree TEXT NOT NULL,
  branch TEXT,
  ticket TEXT,
  state TEXT NOT NULL CHECK (state IN ('active','closed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE items (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('done','probably-done','uncertain','remaining')),
  provenance TEXT NOT NULL CHECK (provenance IN ('recorded','declared','inferred')),
  source_app TEXT NOT NULL,
  source_session TEXT NOT NULL,
  source_record TEXT,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
  text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE leases (
  worktree TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  session_id TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  calling_app TEXT NOT NULL,
  provider TEXT NOT NULL,
  items TEXT NOT NULL,
  reason TEXT NOT NULL
) STRICT;
CREATE TABLE ingest_offsets (
  source TEXT PRIMARY KEY,
  inode INTEGER,
  offset INTEGER NOT NULL CHECK (offset >= 0),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE quarantine (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  inode INTEGER,
  offset INTEGER NOT NULL,
  length INTEGER NOT NULL,
  reason TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  sample TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (source, inode, offset)
) STRICT;
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/db.test.ts`
Expected: `ℹ pass 8`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole check**

Run: `npm run test:node`
Expected: exit 0 (322 + 8 = 330 Node tests).

- [ ] **Step 8: Commit**

```bash
git add packages/daemon/src/schema.ts packages/daemon/src/db.ts packages/daemon/test/db.test.ts packages/daemon/test/fixtures/schema-v1.sql
git commit -m "feat(daemon): SQLite schema v1 with migrations, WAL and FTS5 records_fts

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3.3: Spool ingester (CRC verify, quarantine, dedupe, transactional offsets) wired into `aihubd`

**Files:**
- Create: `packages/daemon/src/spool-record.ts`, `ingest.ts`, `ingest-service.ts`, `services.ts`
- Modify: `packages/daemon/src/main.ts` (start the components)
- Test: `packages/daemon/test/spool-fixtures.ts`, `packages/daemon/test/ingest.test.ts`, `packages/daemon/test/daemon-ingest.test.ts`

**Interfaces:**
- Consumes: `decodeFrame`, `encodeFrame` (`packages/core/src/frame.ts`); `eventId` (`ids.ts`); `isApp`, `App`
  (`types.ts`); `openDb`, `tx` (Task 3.2); `DaemonComponent`, `DaemonContext`, `startDaemon` (Task 3.1).
- Produces:
  - `checkSpoolRecord(obj): {ok:true, record: SpoolRecordV1} | {ok:false, reason:'unknown-version'|'bad-schema', field}`.
  - `ingestSpool(db, file, {batchLines?=1000, maxLineBytes?=1 MiB, readBytes?=4 MiB, now?}): IngestStats`
    (`{lines, inserted, duplicates, quarantined, offset, size, reset}`); `spoolSource(file)` = `spool:<basename>`;
    quarantine reasons `truncated | bad-crc | bad-json | not-object | unknown-version | bad-schema | too-long`.
  - `createIngestService({db, file, log, intervalMs?=1000, canWrite?, onWriteError?})` → component `ingest` with
    `runOnce(): IngestStats | null`.
  - `hubComponents(opts?)` → component factory for `startDaemon` (this task: `db`, `ingest`).
  - Status (`status` RPC): `components.db = {schemaVersion, file}`, `components.ingest = {inserted, duplicates,
    quarantined, passes, skippedReadOnly, errors, offset, lagBytes, lastPassAt}`.

Spool format: M2 contract `m2-formats.md` §1, draft v1 (`HubEvent` + `decision`, `reason`, `paths`, `clone`, `flags`,
`hook`). Required keys are type-checked; unknown extra keys are tolerated and kept in `events.payload`; `v ≠ 1` is
quarantined (`unknown-version`) with its sample, never dropped silently.

- [ ] **Step 1: Write the synthetic spool fixtures**

**File: `packages/daemon/test/spool-fixtures.ts`**

```ts
// packages/daemon/test/spool-fixtures.ts — synthetic spool lines in the M2 spool record v1 shape (fake data only).
import { encodeFrame } from '../../core/src/frame.ts';
import { eventId } from '../../core/src/ids.ts';
import type { App } from '../../core/src/types.ts';

export interface FakeEvent { app?: App; sessionId?: string; event?: string; seq: number; at?: number; cwd?: string }

export function spoolRecord(e: FakeEvent): Record<string, unknown> {
  const app = e.app ?? 'claude';
  const sessionId = e.sessionId ?? 'fake-session-1';
  const event = e.event ?? 'PreToolUse';
  return {
    v: 1, id: eventId(app, sessionId, event, { recordId: `ulid:fake-${e.seq}` }), at: e.at ?? 1_700_000_000_000 + e.seq,
    app, session: { app, sessionId, transcriptPath: null }, event, worktree: null, cwd: e.cwd ?? '/Users/fake/dev/lab-repo',
    tool: event === 'PreToolUse' ? 'Edit' : null, shape: ['tool_name:string'], decision: 'allow', reason: null, paths: [],
    clone: null, flags: [], hook: { pid: 4242, durMs: 3 },
  };
}

export const spoolLine = (e: FakeEvent): string => encodeFrame(spoolRecord(e));
export const idOf = (e: FakeEvent): string => spoolRecord(e).id as string;
```

- [ ] **Step 2: Write the failing ingester tests** (truncated tail, duplicates ×3, out-of-order timestamps, 100 k lines,
every quarantine reason, replaced file, too-long line)

**File: `packages/daemon/test/ingest.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import { encodeFrame } from '../../core/src/frame.ts';
import { openDb } from '../src/db.ts';
import { ingestSpool, spoolSource } from '../src/ingest.ts';
import { checkSpoolRecord } from '../src/spool-record.ts';
import { tempHome } from './helpers.ts';
import { idOf, spoolLine, spoolRecord } from './spool-fixtures.ts';

function setup() {
  const home = tempHome();
  mkdirSync(join(home, 'spool'));
  const file = join(home, 'spool', 'events.ndjson');
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  return { home, file, db };
}
const count = (db: DatabaseSync, sql: string) => (db.prepare(sql).get() as { n: number }).n;
const offsetOf = (db: DatabaseSync, file: string) => (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(spoolSource(file)) as { offset: number } | undefined)?.offset;

test('checkSpoolRecord: accepts the M2 v1 record, rejects each broken required field', () => {
  assert.equal(checkSpoolRecord(spoolRecord({ seq: 1 })).ok, true);
  const cases: [string, unknown][] = [['id', 'xyz'], ['at', -1], ['app', 'vim'], ['session', { app: 'codex', sessionId: 's', transcriptPath: null }],
    ['event', ''], ['worktree', 'abc'], ['cwd', null], ['tool', 3], ['shape', [1]], ['decision', 'maybe'], ['reason', 1],
    ['paths', 'x'], ['clone', 2], ['flags', null], ['hook', { pid: 1 }]];
  for (const [field, value] of cases) {
    const r = checkSpoolRecord({ ...spoolRecord({ seq: 1 }), [field]: value });
    assert.deepEqual(r, { ok: false, reason: 'bad-schema', field }, field);
  }
  assert.deepEqual(checkSpoolRecord({ ...spoolRecord({ seq: 1 }), v: 2 }), { ok: false, reason: 'unknown-version', field: 'v' });
  assert.equal(checkSpoolRecord({ ...spoolRecord({ seq: 1 }), extra: 'kept' }).ok, true, 'unknown extra keys are tolerated');
});

test('missing spool file: nothing ingested, no error', () => {
  const { file, db } = setup();
  assert.deepEqual(ingestSpool(db, file), { lines: 0, inserted: 0, duplicates: 0, quarantined: 0, offset: 0, size: 0, reset: false });
});

test('valid lines are ingested once; offset ends at the file size; a second pass reads nothing', () => {
  const { file, db } = setup();
  writeFileSync(file, [1, 2, 3].map((seq) => spoolLine({ seq })).join(''));
  const s1 = ingestSpool(db, file);
  assert.equal(s1.inserted, 3);
  assert.equal(s1.offset, s1.size);
  assert.equal(offsetOf(db, file), s1.size);
  assert.deepEqual(ingestSpool(db, file), { ...s1, lines: 0, inserted: 0 });
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 3);
  const row = db.prepare('SELECT payload, source_offset FROM events WHERE id = ?').get(idOf({ seq: 2 })) as { payload: string; source_offset: number };
  assert.deepEqual(JSON.parse(row.payload), spoolRecord({ seq: 2 }));
  assert.equal(row.source_offset, Buffer.byteLength(spoolLine({ seq: 1 })));
});

test('truncated tail: a partial last line is not consumed until its newline arrives', () => {
  const { file, db } = setup();
  const full = spoolLine({ seq: 2 });
  writeFileSync(file, spoolLine({ seq: 1 }) + full.slice(0, 40));
  const s1 = ingestSpool(db, file);
  assert.equal(s1.inserted, 1);
  assert.equal(s1.offset, Buffer.byteLength(spoolLine({ seq: 1 })));
  assert.equal(count(db, 'SELECT count(*) AS n FROM quarantine'), 0);
  appendFileSync(file, full.slice(40));
  assert.equal(ingestSpool(db, file).inserted, 1);
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 2);
});

test('a short write terminated by a lone newline is quarantined alone; the next line is fine', () => {
  const { file, db } = setup();
  writeFileSync(file, spoolLine({ seq: 1 }).slice(0, 50) + '\n' + spoolLine({ seq: 2 }));
  const s = ingestSpool(db, file);
  assert.equal(s.inserted, 1);
  assert.equal(s.quarantined, 1);
  const q = db.prepare('SELECT offset, length, reason FROM quarantine').get() as { offset: number; length: number; reason: string };
  assert.deepEqual({ ...q }, { offset: 0, length: 50, reason: 'truncated' });
});

test('bad CRC, bad JSON, non-object, unknown version and bad schema are each quarantined with their reason', () => {
  const { file, db } = setup();
  const good = spoolLine({ seq: 1 });
  const badCrc = good.replace(/\t[0-9a-f]{8}\n$/, '\t00000000\n');
  const lines = [badCrc, encodeFrame({ v: 2, id: 'x' }), encodeFrame({ ...spoolRecord({ seq: 3 }), decision: 'maybe' })];
  // bad-json and not-object need a valid CRC over invalid content: build them by hand.
  const frame = (json: string) => `${json}\t${(crc32(json) >>> 0).toString(16).padStart(8, '0')}\n`;
  lines.push(frame('{"v":1,'), frame('[1,2]'));
  writeFileSync(file, lines.join('') + spoolLine({ seq: 9 }));
  const s = ingestSpool(db, file);
  assert.equal(s.inserted, 1);
  assert.equal(s.quarantined, 5);
  const reasons = (db.prepare('SELECT reason FROM quarantine ORDER BY offset').all() as { reason: string }[]).map((r) => r.reason);
  assert.deepEqual(reasons, ['bad-crc', 'unknown-version', 'bad-schema', 'bad-json', 'not-object']);
  assert.equal(ingestSpool(db, file).quarantined, 0, 'quarantine is not re-counted');
});

test('duplicates ×3 (same event id) are stored once and counted as duplicates', () => {
  const { file, db } = setup();
  const line = spoolLine({ seq: 7 });
  writeFileSync(file, line + line + spoolLine({ seq: 8 }) + line);
  const s = ingestSpool(db, file);
  assert.equal(s.inserted, 2);
  assert.equal(s.duplicates, 2);
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 2);
});

test('out-of-order timestamps: all ingested; session keeps the max time and the state of the latest event', () => {
  const { file, db } = setup();
  writeFileSync(file, [
    spoolLine({ seq: 1, at: 5000, event: 'SessionEnd' }),
    spoolLine({ seq: 2, at: 1000 }),
    spoolLine({ seq: 3, at: 3000 }),
  ].join(''));
  assert.equal(ingestSpool(db, file).inserted, 3);
  const s = db.prepare('SELECT state, first_seen_at, last_activity_at, ended_at FROM sessions').get() as Record<string, unknown>;
  assert.deepEqual({ ...s }, { state: 'ended', first_seen_at: 1000, last_activity_at: 5000, ended_at: 5000 });
  appendFileSync(file, spoolLine({ seq: 4, at: 6000, event: 'SessionStart' }));
  ingestSpool(db, file);
  assert.equal((db.prepare('SELECT state FROM sessions').get() as { state: string }).state, 'active', 'a resumed session is active again');
});

test('a too-long line is quarantined whole, both inside one read and across reads', () => {
  const { file, db } = setup();
  const huge = 'x'.repeat(3000);
  writeFileSync(file, spoolLine({ seq: 1 }) + huge + '\n' + spoolLine({ seq: 2 }));
  const s = ingestSpool(db, file, { maxLineBytes: 1000, readBytes: 1001 });
  assert.equal(s.inserted, 2);
  assert.equal(s.quarantined, 1);
  const q = db.prepare('SELECT length, reason FROM quarantine').get() as { length: number; reason: string };
  assert.deepEqual({ ...q }, { length: 3000, reason: 'too-long' });
  assert.equal(s.offset, s.size);
});

test('a replaced spool file (new inode) is re-read from 0; dedupe keeps one copy of each event', () => {
  const { file, db } = setup();
  writeFileSync(file, spoolLine({ seq: 1 }) + spoolLine({ seq: 2 }));
  ingestSpool(db, file);
  renameSync(file, file + '.old');
  writeFileSync(file, spoolLine({ seq: 2 }) + spoolLine({ seq: 3 }));
  const s = ingestSpool(db, file);
  assert.equal(s.reset, true);
  assert.equal(s.inserted, 1);
  assert.equal(s.duplicates, 1);
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 3);
});

test('100 k lines with corrupt lines and duplicates mixed in: exact counts, one transaction per batch', () => {
  const { file, db } = setup();
  const parts: string[] = [];
  for (let i = 0; i < 100_000; i++) {
    if (i % 1000 === 500) parts.push('garbage line\n');
    else if (i % 1000 === 501) parts.push(spoolLine({ seq: i - 2, sessionId: `fake-session-${(i - 2) % 50}` }));   // duplicate of an earlier line
    else parts.push(spoolLine({ seq: i, sessionId: `fake-session-${i % 50}` }));
  }
  writeFileSync(file, parts.join(''));
  const t0 = Date.now();
  const s = ingestSpool(db, file, { batchLines: 2000 });
  const ms = Date.now() - t0;
  assert.equal(s.lines, 100_000);
  assert.equal(s.quarantined, 100);
  assert.equal(s.duplicates, 100);
  assert.equal(s.inserted, 99_800);
  assert.equal(count(db, 'SELECT count(*) AS n FROM events'), 99_800);
  assert.equal(count(db, 'SELECT count(*) AS n FROM sessions'), 50);
  assert.equal(s.offset, s.size);
  assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  console.log(`# 100k lines ingested in ${ms} ms`);
});
```

- [ ] **Step 3: Run them to verify they fail**

Run: `node --test packages/daemon/test/ingest.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../src/ingest.ts`.

- [ ] **Step 4: Implement the record check and the ingester**

**File: `packages/daemon/src/spool-record.ts`**

```ts
// packages/daemon/src/spool-record.ts — validation of one decoded spool line against the M2 spool record v1
// (NOTES/contracts/m2-formats.md §1, draft v1, 2026-11-13). Required keys are type-checked; unknown extra keys are
// tolerated and kept in the stored payload. A line that fails is quarantined, never ingested.
import { isApp } from '../../core/src/types.ts';
import type { App } from '../../core/src/types.ts';

export interface SpoolRecordV1 {
  v: 1; id: string; at: number; app: App;
  session: { app: App; sessionId: string; transcriptPath: string | null };
  event: string; worktree: string | null; cwd: string; tool: string | null; shape: string[];
  decision: 'allow' | 'deny' | 'context'; reason: string | null; paths: string[]; clone: string | null; flags: string[];
  hook: { pid: number; durMs: number };
}

const HEX64 = /^[0-9a-f]{64}$/;
const isStr = (x: unknown): x is string => typeof x === 'string';
const isStrOrNull = (x: unknown) => x === null || typeof x === 'string';
const isStrArr = (x: unknown) => Array.isArray(x) && x.every(isStr);
const isInt = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);

export type SpoolCheck = { ok: true; record: SpoolRecordV1 } | { ok: false; reason: 'unknown-version' | 'bad-schema'; field: string };

export function checkSpoolRecord(x: Record<string, unknown>): SpoolCheck {
  if (x.v !== 1) return { ok: false, reason: 'unknown-version', field: 'v' };
  const bad = (field: string): SpoolCheck => ({ ok: false, reason: 'bad-schema', field });
  if (!isStr(x.id) || !HEX64.test(x.id)) return bad('id');
  if (!isInt(x.at)) return bad('at');
  if (!isApp(x.app)) return bad('app');
  const s = x.session;
  if (!isObj(s) || s.app !== x.app || !isStr(s.sessionId) || s.sessionId === '' || !isStrOrNull(s.transcriptPath)) return bad('session');
  if (!isStr(x.event) || x.event === '') return bad('event');
  if (!(x.worktree === null || (isStr(x.worktree) && HEX64.test(x.worktree)))) return bad('worktree');
  if (!isStr(x.cwd)) return bad('cwd');
  if (!isStrOrNull(x.tool)) return bad('tool');
  if (!isStrArr(x.shape)) return bad('shape');
  if (x.decision !== 'allow' && x.decision !== 'deny' && x.decision !== 'context') return bad('decision');
  if (!isStrOrNull(x.reason)) return bad('reason');
  if (!isStrArr(x.paths)) return bad('paths');
  if (!isStrOrNull(x.clone)) return bad('clone');
  if (!isStrArr(x.flags)) return bad('flags');
  if (!isObj(x.hook) || !isInt(x.hook.pid) || !isInt(x.hook.durMs)) return bad('hook');
  return { ok: true, record: x as unknown as SpoolRecordV1 };
}
```

**File: `packages/daemon/src/ingest.ts`**

```ts
// packages/daemon/src/ingest.ts — spool ingester (master plan 3.3, spec §8). Reads complete lines after the stored byte
// offset, verifies the CRC frame and the M2 record schema, quarantines bad lines (counted, never parsed as events),
// drops duplicate event ids, and commits events + quarantine rows + the new offset in ONE transaction per batch, so a
// crash at any point either keeps a whole batch or none of it. A trailing partial line (no "\n" yet) is left for the
// next pass. The spool file is opened read-only and never truncated, rotated or deleted here.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { decodeFrame } from '../../core/src/frame.ts';
import { tx } from './db.ts';
import { checkSpoolRecord } from './spool-record.ts';
import type { SpoolRecordV1 } from './spool-record.ts';

export interface IngestOptions {
  batchLines?: number;      // lines per transaction (default 1000)
  maxLineBytes?: number;    // longer lines are quarantined as too-long (default 1 MiB)
  readBytes?: number;       // read size (default 4 MiB, must exceed maxLineBytes)
  now?: () => number;
}
export interface IngestStats {
  lines: number; inserted: number; duplicates: number; quarantined: number;
  offset: number; size: number; reset: boolean;
}
export type QuarantineReason = 'truncated' | 'bad-crc' | 'bad-json' | 'not-object' | 'unknown-version' | 'bad-schema' | 'too-long';

export const spoolSource = (file: string) => `spool:${basename(file)}`;
const SAMPLE_BYTES = 4096;
const NL = 0x0a;

type Bad = { kind: 'bad'; offset: number; length: number; sha256: string; sample: string; reason: QuarantineReason };
type Item = { kind: 'event'; offset: number; rec: SpoolRecordV1 } | Bad | { kind: 'skip' };

const bad = (bytes: Buffer, offset: number, reason: QuarantineReason): Bad => ({
  kind: 'bad', offset, length: bytes.length, reason,
  sha256: createHash('sha256').update(bytes).digest('hex'), sample: bytes.subarray(0, SAMPLE_BYTES).toString('utf8'),
});

function classify(bytes: Buffer, offset: number, maxLineBytes: number): Item {
  if (bytes.length > maxLineBytes) return bad(bytes, offset, 'too-long');
  const d = decodeFrame<Record<string, unknown>>(bytes.toString('utf8'));
  if (!d.ok) return d.reason === 'empty' ? { kind: 'skip' } : bad(bytes, offset, d.reason);
  const c = checkSpoolRecord(d.value);
  return c.ok ? { kind: 'event', offset, rec: c.record } : bad(bytes, offset, c.reason);
}

export function ingestSpool(db: DatabaseSync, file: string, opts: IngestOptions = {}): IngestStats {
  const batchLines = opts.batchLines ?? 1000;
  const maxLineBytes = opts.maxLineBytes ?? 1024 * 1024;
  const readBytes = Math.max(opts.readBytes ?? 4 * 1024 * 1024, maxLineBytes + 1);
  const now = opts.now ?? Date.now;
  const source = spoolSource(file);
  const stats: IngestStats = { lines: 0, inserted: 0, duplicates: 0, quarantined: 0, offset: 0, size: 0, reset: false };

  let fd: number;
  try { fd = openSync(file, 'r'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return stats;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    stats.size = st.size;
    const row = db.prepare('SELECT inode, offset FROM ingest_offsets WHERE source = ?').get(source) as { inode: number | null; offset: number } | undefined;
    let offset = row?.offset ?? 0;
    if (row && (row.inode !== st.ino || st.size < row.offset)) { offset = 0; stats.reset = true; }   // replaced file: re-read, dedupe covers it
    const inode = st.ino;

    const insEvent = db.prepare(`INSERT OR IGNORE INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const upSession = db.prepare(`INSERT INTO sessions (app, session_id, worktree, cwd, transcript_path, state, first_seen_at, last_activity_at, ended_at, updated_at)
      VALUES (:app, :sid, :wt, :cwd, :tp, :state, :at, :at, :ended, :now)
      ON CONFLICT (app, session_id) DO UPDATE SET
        worktree = CASE WHEN excluded.last_activity_at >= sessions.last_activity_at THEN coalesce(excluded.worktree, sessions.worktree) ELSE sessions.worktree END,
        cwd = CASE WHEN excluded.last_activity_at >= sessions.last_activity_at THEN coalesce(excluded.cwd, sessions.cwd) ELSE sessions.cwd END,
        transcript_path = coalesce(excluded.transcript_path, sessions.transcript_path),
        state = CASE WHEN excluded.last_activity_at >= sessions.last_activity_at THEN excluded.state ELSE sessions.state END,
        ended_at = CASE WHEN excluded.last_activity_at >= sessions.last_activity_at THEN excluded.ended_at ELSE sessions.ended_at END,
        first_seen_at = min(sessions.first_seen_at, excluded.first_seen_at),
        last_activity_at = max(sessions.last_activity_at, excluded.last_activity_at),
        updated_at = excluded.updated_at`);
    const insBad = db.prepare(`INSERT OR IGNORE INTO quarantine (source, inode, offset, length, reason, sha256, sample, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const setOffset = db.prepare(`INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (source) DO UPDATE SET inode = excluded.inode, offset = excluded.offset, updated_at = excluded.updated_at`);

    const commit = (items: Item[], newOffset: number) => {
      tx(db, () => {
        const t = now();
        for (const it of items) {
          if (it.kind === 'event') {
            const r = it.rec;
            const res = insEvent.run(r.id, r.at, r.app, r.session.sessionId, r.event, r.worktree, r.tool, JSON.stringify(r), source, it.offset, t);
            if (res.changes === 0) { stats.duplicates++; continue; }
            stats.inserted++;
            const ended = r.event === 'SessionEnd';
            upSession.run({ app: r.app, sid: r.session.sessionId, wt: r.worktree, cwd: r.cwd === '' ? null : r.cwd, tp: r.session.transcriptPath,
              state: ended ? 'ended' : 'active', at: r.at, ended: ended ? r.at : null, now: t });
          } else if (it.kind === 'bad') {
            const res = insBad.run(source, inode, it.offset, it.length, it.reason, it.sha256, it.sample, t);
            if (res.changes > 0) stats.quarantined++;
          }
        }
        setOffset.run(source, inode, newOffset, t);
      });
      offset = newOffset;
    };

    if (stats.reset) commit([], 0);
    const buf = Buffer.allocUnsafe(readBytes);
    let pending: Item[] = [];
    let pendingEnd = offset;
    for (;;) {
      const n = readSync(fd, buf, 0, readBytes, pendingEnd);
      if (n === 0) break;
      const chunk = buf.subarray(0, n);
      let start = 0;
      let nl: number;
      while ((nl = chunk.indexOf(NL, start)) >= 0) {
        const it = classify(chunk.subarray(start, nl), pendingEnd + start, maxLineBytes);
        if (it.kind !== 'skip') { stats.lines++; pending.push(it); }
        start = nl + 1;
        if (pending.length >= batchLines) { commit(pending, pendingEnd + start); pending = []; }
      }
      if (start === 0 && n === readBytes) {
        // a line longer than readBytes (> maxLineBytes): stream to its newline, quarantine it whole as too-long.
        const h = createHash('sha256').update(chunk);
        const sample = Buffer.from(chunk.subarray(0, SAMPLE_BYTES)).toString('utf8');
        let scan = pendingEnd + n;
        let end = -1;
        for (;;) {
          const m = readSync(fd, buf, 0, readBytes, scan);
          if (m === 0) break;
          const i = buf.subarray(0, m).indexOf(NL);
          h.update(buf.subarray(0, i >= 0 ? i : m));
          if (i >= 0) { end = scan + i; break; }
          scan += m;
        }
        if (end < 0) break;                     // still being written: wait for its newline
        stats.lines++;
        pending.push({ kind: 'bad', offset: pendingEnd, length: end - pendingEnd, sha256: h.digest('hex'), sample, reason: 'too-long' });
        pendingEnd = end + 1;
        commit(pending, pendingEnd);
        pending = [];
        continue;
      }
      if (start === 0) break;                   // only a partial line remains
      pendingEnd += start;
      if (pending.length > 0) { commit(pending, pendingEnd); pending = []; }
    }
    if (pending.length > 0) commit(pending, pendingEnd);
    stats.offset = offset;
    return stats;
  } finally {
    closeSync(fd);
  }
}
```

- [ ] **Step 5: Run the ingester tests to verify they pass**

Run: `node --test packages/daemon/test/ingest.test.ts`
Expected: `ℹ pass 11`, `ℹ fail 0`, and a line `# 100k lines ingested in <n> ms` (≈ 2 s on the dev Mac).

- [ ] **Step 6: Write the failing daemon integration test** ("no event lost while the daemon is down")

**File: `packages/daemon/test/daemon-ingest.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { daemonPaths } from '../src/daemon-paths.ts';
import { rpcCall } from '../src/client.ts';
import { spawnDaemon, tempHome, waitFor, waitForPing } from './helpers.ts';
import { idOf, spoolLine } from './spool-fixtures.ts';

const eventIds = (dbFile: string): string[] => {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { return (db.prepare('SELECT id FROM events ORDER BY id').all() as { id: string }[]).map((r) => r.id); } finally { db.close(); }
};

test('no event lost while the daemon is down: spooled before start, while running, and between restarts', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  mkdirSync(p.spool, { recursive: true });
  appendFileSync(p.spoolFile, spoolLine({ seq: 1 }) + spoolLine({ seq: 2 }));        // daemon never started yet

  const a = spawnDaemon(home);
  await waitForPing(p.socket);
  const st = await rpcCall(p.socket, 'status') as { components: Record<string, Record<string, unknown>> };
  assert.equal(st.components.db.schemaVersion, 1);
  assert.equal(st.components.ingest.inserted, 2);

  appendFileSync(p.spoolFile, spoolLine({ seq: 3 }));                                  // while running (1 s poll)
  await waitFor(async () => ((await rpcCall(p.socket, 'status')) as typeof st).components.ingest.inserted === 3, 5000, 'live ingest');
  a.child.kill('SIGTERM');
  assert.equal(await a.exited, 0);

  appendFileSync(p.spoolFile, spoolLine({ seq: 4 }) + spoolLine({ seq: 2 }));        // while down, incl. a duplicate
  const b = spawnDaemon(home);
  await waitForPing(p.socket);
  b.child.kill('SIGTERM');
  assert.equal(await b.exited, 0);

  assert.deepEqual(eventIds(p.dbFile), [1, 2, 3, 4].map((seq) => idOf({ seq })).sort());
});
```

- [ ] **Step 7: Run it to verify it fails**

Run: `node --test packages/daemon/test/daemon-ingest.test.ts`
Expected: FAIL — `status` has no `components.db` (the daemon starts no components yet).

- [ ] **Step 8: Implement the ingest service and the component list, and start them from `main.ts`**

**File: `packages/daemon/src/ingest-service.ts`**

```ts
// packages/daemon/src/ingest-service.ts — runs ingestSpool on start and every intervalMs; never overlaps itself; pauses
// while the disk monitor forbids writes; reports write failures (e.g. SQLITE_FULL) so the monitor can enter read-only.
import type { DatabaseSync } from 'node:sqlite';
import type { DaemonComponent } from './daemon.ts';
import { ingestSpool } from './ingest.ts';
import type { IngestStats } from './ingest.ts';
import type { Logger } from './log.ts';

export interface IngestServiceOptions {
  db: DatabaseSync; file: string; log: Logger; intervalMs?: number;
  canWrite?: () => boolean; onWriteError?: (e: unknown) => void;
}

export function createIngestService(o: IngestServiceOptions): DaemonComponent & { runOnce(): IngestStats | null } {
  const totals = { inserted: 0, duplicates: 0, quarantined: 0, passes: 0, skippedReadOnly: 0, errors: 0 };
  let last: IngestStats | null = null;
  let lastAt: number | null = null;
  let timer: NodeJS.Timeout | null = null;
  const runOnce = (): IngestStats | null => {
    if (o.canWrite && !o.canWrite()) { totals.skippedReadOnly++; return null; }
    try {
      const s = ingestSpool(o.db, o.file);
      totals.passes++;
      totals.inserted += s.inserted; totals.duplicates += s.duplicates; totals.quarantined += s.quarantined;
      if (s.inserted + s.quarantined + s.duplicates > 0 || s.reset) {
        o.log.log('info', 'ingest', { inserted: s.inserted, duplicates: s.duplicates, quarantined: s.quarantined, offset: s.offset, reset: s.reset });
      }
      last = s;
      lastAt = Date.now();
      return s;
    } catch (e) {
      totals.errors++;
      o.log.log('error', 'ingest failed', { error: (e as Error).message });
      o.onWriteError?.(e);
      return null;
    }
  };
  return {
    name: 'ingest',
    runOnce,
    start() {
      runOnce();
      timer = setInterval(runOnce, o.intervalMs ?? 1000);
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    status() {
      return { ...totals, offset: last?.offset ?? 0, lagBytes: last ? last.size - last.offset : 0, lastPassAt: lastAt };
    },
  };
}
```

**File: `packages/daemon/src/services.ts`**

```ts
// packages/daemon/src/services.ts — the daemon's components, in start order: db → ingest (stopped in reverse).
// Task 3.4 adds the reconciler and Task 3.5 the disk monitor.
import { userVersion, openDb } from './db.ts';
import type { DaemonComponent, DaemonContext } from './daemon.ts';
import { createIngestService } from './ingest-service.ts';

export interface HubServiceOptions {
  ingestIntervalMs?: number;
}

export function hubComponents(o: HubServiceOptions = {}): (ctx: DaemonContext) => DaemonComponent[] {
  return (ctx) => {
    const db = openDb(ctx.paths.dbFile);
    const dbComponent: DaemonComponent = {
      name: 'db',
      start() {},
      stop() { db.close(); },
      status() { return { schemaVersion: userVersion(db), file: ctx.paths.dbFile }; },
    };
    const ingest = createIngestService({ db, file: ctx.paths.spoolFile, log: ctx.log, intervalMs: o.ingestIntervalMs });
    return [dbComponent, ingest];
  };
}
```

**File: `packages/daemon/src/main.ts`**

```ts
// packages/daemon/src/main.ts — `aihubd` entry point. Exit codes: 0 stopped by signal, 3 already running, 1 start failure.
import { hubHome } from '../../core/src/paths.ts';
import { startDaemon } from './daemon.ts';
import { AlreadyRunningError } from './lock.ts';
import { hubComponents } from './services.ts';

try {
  const d = await startDaemon({ home: hubHome(), components: hubComponents() });
  const shutdown = () => { void d.stop().then(() => process.exit(0)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdout.write(`aihubd ready ${d.paths.socket}\n`);
} catch (e) {
  if (e instanceof AlreadyRunningError) { process.stderr.write(`aihubd: ${e.message}\n`); process.exit(3); }
  process.stderr.write(`aihubd: start failed: ${(e as Error).message}\n`);
  process.exit(1);
}
```

- [ ] **Step 9: Run the daemon tests to verify they pass**

Run: `node --test packages/daemon/test/daemon-ingest.test.ts packages/daemon/test/daemon.test.ts`
Expected: `ℹ pass 5`, `ℹ fail 0`.

- [ ] **Step 10: Run the whole check**

Run: `npm run test:node`
Expected: exit 0 (330 + 12 = 342 Node tests).

- [ ] **Step 11: Commit**

```bash
git add packages/daemon/src/spool-record.ts packages/daemon/src/ingest.ts packages/daemon/src/ingest-service.ts packages/daemon/src/services.ts packages/daemon/src/main.ts packages/daemon/test/spool-fixtures.ts packages/daemon/test/ingest.test.ts packages/daemon/test/daemon-ingest.test.ts
git commit -m "feat(daemon): crash-safe spool ingester with CRC verify, quarantine, dedupe and transactional offsets

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3.4: Reconciler loop over the `Adapter` interface (in-memory stub adapter)

**Files:**
- Create: `packages/daemon/src/adapter.ts`, `packages/daemon/src/reconciler.ts`
- Modify: `packages/daemon/src/services.ts` (add the reconciler)
- Test: `packages/daemon/test/reconciler.test.ts`

**Interfaces:**
- Consumes: `openDb`, `tx` (3.2); `DaemonComponent` (3.1); `App` (core types).
- Produces (contract `m3-interfaces.md` §2):
  - `interface Adapter { app; storeRoot; formatFingerprint(): Promise<string>; listSessions(since): Promise<AdapterSession[]>;
    sessionMeta(sessionId): Promise<SessionMeta>; readRecords(sessionId, fromOffset, limit): Promise<RecordBatch> }`
    with `AdapterSession {sessionId, updatedAt}`, `SessionMeta {app, sessionId, cwd, transcriptPath, startedAt, endedAt}`,
    `AdapterRecord {recordId, offset, at, kind, text}`, `RecordBatch {records, nextOffset}`,
    `RecordKind = 'user'|'assistant'|'tool_use'|'tool_result'|'plan'|'meta'|'unknown'`.
  - `assertStoreRootAllowed(root, {home?, gateOpen?})` (throws `StoreRootRefusedError`), `realStoreRoots(home)`,
    `historyGateOpen()` (always `false` in M3; M5.7 replaces it).
  - `StubAdapter(app, storeRoot)` with `addSession`, `addRecord`, `endSession`, `calls`.
  - `createReconciler({db, adapters, log, now?, intervalMs?=30000, idleAfterMs?=300000, interruptAfterMs?=1800000,
    batchLimit?=500, maxBatchesPerSession?=20, lookbackMs?, canWrite?, onWriteError?, storeRootOpts?})` → component
    `reconciler` with `tick(): Promise<TickResult>` (`{sessions, records, idled, interrupted, skipped}`);
    `adapterSource(app, sessionId)` = `adapter:<app>:<sessionId>` (its `ingest_offsets` key).
  - Status: `components.reconciler = {ticks, records, errors, lastTickAt, adapters: App[], intervalMs}`.

The real-adapter "no hooks, ingested ≤ 60 s" check is Task 4.7, not here.

- [ ] **Step 1: Write the failing reconciler tests**

**File: `packages/daemon/test/reconciler.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { assertStoreRootAllowed, StoreRootRefusedError, StubAdapter } from '../src/adapter.ts';
import { openDb } from '../src/db.ts';
import { nullLogger } from '../src/log.ts';
import { adapterSource, createReconciler } from '../src/reconciler.ts';
import { tempHome } from './helpers.ts';

const MIN = 60_000;
function setup(now: { t: number }, opts: { batchLimit?: number } = {}) {
  const home = tempHome();
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const stub = new StubAdapter('claude', join(home, 'fake-store'));
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, now: () => now.t, ...opts });
  return { db, stub, rec };
}
const session = (db: DatabaseSync, id: string) => db.prepare('SELECT state, cwd, last_activity_at, ended_at FROM sessions WHERE session_id = ?').get(id) as Record<string, unknown> | undefined;
const offset = (db: DatabaseSync, id: string) => (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(adapterSource('claude', id)) as { offset: number } | undefined)?.offset;

test('new stub records are ingested on the next tick and the offset advances; nothing is re-read', async () => {
  const now = { t: 10 * MIN };
  const { db, stub, rec } = setup(now);
  stub.addSession('fake-a', { cwd: '/Users/fake/dev/lab-repo' });
  stub.addRecord('fake-a', { recordId: 'r1', at: 10 * MIN, kind: 'user', text: 'synthetic prompt' });
  assert.deepEqual(await rec.tick(), { sessions: 1, records: 1, idled: 0, interrupted: 0, skipped: false });
  assert.equal(offset(db, 'fake-a'), 1);
  stub.addRecord('fake-a', { recordId: 'r2', at: 10 * MIN + 1, kind: 'assistant', text: 'synthetic reply' });
  stub.addRecord('fake-a', { recordId: 'r3', at: 10 * MIN + 2, kind: 'tool_use', text: null });
  now.t += 30_000;
  assert.equal((await rec.tick()).records, 2);
  assert.equal(offset(db, 'fake-a'), 3);
  assert.ok(stub.calls.includes('read:fake-a:1'), 'second tick read from the stored offset');
  assert.equal((await rec.tick()).records, 0);
  assert.equal((db.prepare('SELECT count(*) AS n FROM records').get() as { n: number }).n, 3);
  assert.deepEqual({ ...session(db, 'fake-a') }, { state: 'active', cwd: '/Users/fake/dev/lab-repo', last_activity_at: 10 * MIN + 2, ended_at: null });
});

test('records are stored metadata-only: text is NULL and nothing reaches records_fts', async () => {
  const now = { t: MIN };
  const { db, stub, rec } = setup(now);
  stub.addSession('fake-b');
  stub.addRecord('fake-b', { recordId: 'r1', at: MIN, kind: 'user', text: 'LAB_CANARY_RECONCILER' });
  await rec.tick();
  assert.equal((db.prepare('SELECT text FROM records').get() as { text: string | null }).text, null);
  assert.equal((db.prepare("SELECT count(*) AS n FROM records_fts WHERE records_fts MATCH 'LAB_CANARY_RECONCILER'").get() as { n: number }).n, 0);
});

test('a backlog larger than one batch is read in several transactions in one tick', async () => {
  const now = { t: MIN };
  const { db, stub, rec } = setup(now, { batchLimit: 10 });
  stub.addSession('fake-c');
  for (let i = 0; i < 35; i++) stub.addRecord('fake-c', { recordId: `r${i}`, at: MIN, kind: 'user', text: null });
  assert.equal((await rec.tick()).records, 35);
  assert.equal(offset(db, 'fake-c'), 35);
});

test('idle after 5 min, interrupted after 30 min without activity; ended sessions are left alone; activity revives', async () => {
  const now = { t: 0 };
  const { db, stub, rec } = setup(now);
  stub.addSession('fake-quiet');
  stub.addRecord('fake-quiet', { recordId: 'r1', at: 0, kind: 'user', text: null });
  stub.addSession('fake-done');
  stub.addRecord('fake-done', { recordId: 'r1', at: 0, kind: 'user', text: null });
  stub.endSession('fake-done', 1000);
  await rec.tick();
  assert.equal(session(db, 'fake-done')!.state, 'ended');
  now.t = 6 * MIN;
  assert.equal((await rec.tick()).idled, 1);
  assert.equal(session(db, 'fake-quiet')!.state, 'idle');
  now.t = 31 * MIN;
  assert.equal((await rec.tick()).interrupted, 1);
  assert.equal(session(db, 'fake-quiet')!.state, 'interrupted');
  assert.equal(session(db, 'fake-done')!.state, 'ended');
  stub.addRecord('fake-quiet', { recordId: 'r2', at: 31 * MIN, kind: 'user', text: null });
  await rec.tick();
  assert.equal(session(db, 'fake-quiet')!.state, 'active');
});

test('concurrent tick calls do not overlap', async () => {
  const now = { t: MIN };
  const { stub, rec } = setup(now);
  stub.addSession('fake-d');
  stub.addRecord('fake-d', { recordId: 'r1', at: MIN, kind: 'user', text: null });
  const [a, b] = await Promise.all([rec.tick(), rec.tick()]);
  assert.equal(a.records, 1);
  assert.equal(b.skipped, true);
});

test('canWrite false: tick is skipped and writes nothing', async () => {
  const home = tempHome();
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const stub = new StubAdapter('codex', join(home, 'fake-store'));
  stub.addSession('fake-e');
  stub.addRecord('fake-e', { recordId: 'r1', at: 1, kind: 'user', text: null });
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, canWrite: () => false });
  assert.equal((await rec.tick()).skipped, true);
  assert.equal(stub.calls.length, 0);
});

test('store-root guard: real app store roots (and parents, and symlinks into them) are refused while the gate is closed', () => {
  const h = homedir();
  for (const root of [join(h, '.claude', 'projects'), join(h, '.codex', 'sessions'), join(h, '.cursor', 'projects'), h, join(h, '.codex')]) {
    assert.throws(() => assertStoreRootAllowed(root), StoreRootRefusedError, root);
  }
  const fakeHome = tempHome();
  mkdirSync(join(fakeHome, '.claude'));
  const link = join(tempHome(), 'innocent');
  symlinkSync(join(fakeHome, '.claude'), link);
  assert.throws(() => assertStoreRootAllowed(link, { home: fakeHome }), StoreRootRefusedError);
  assert.doesNotThrow(() => assertStoreRootAllowed(join(tempHome(), 'fixtures'), { home: fakeHome }));
  assert.doesNotThrow(() => assertStoreRootAllowed(join(fakeHome, '.claude'), { home: fakeHome, gateOpen: () => true }));
  assert.throws(() => createReconciler({ db: openDb(join(tempHome(), 'a.sqlite')), adapters: [new StubAdapter('claude', join(h, '.claude', 'projects'))], log: nullLogger }),
    StoreRootRefusedError, 'the reconciler refuses such an adapter at construction');
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/reconciler.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../src/adapter.ts`.

- [ ] **Step 3: Implement the adapter contract, store-root guard and stub**

**File: `packages/daemon/src/adapter.ts`**

```ts
// packages/daemon/src/adapter.ts — the read-only Adapter contract (master plan 4.1; contract m3-interfaces.md §2) and
// the store-root guard. M3 ships only an in-memory stub; M4 provides the Claude/Codex/Cursor adapters.
// While the 5.7 history gate is closed, a real app store root is refused before anything inside it is opened. M4 adds the
// lab-session exception (spec §7.5) inside its adapters; M3 never reads a real store at all.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { App } from '../../core/src/types.ts';

export interface AdapterSession { sessionId: string; updatedAt: number }
export interface SessionMeta {
  app: App; sessionId: string; cwd: string | null; transcriptPath: string | null;
  startedAt: number | null; endedAt: number | null;
}
export type RecordKind = 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'plan' | 'meta' | 'unknown';
export interface AdapterRecord { recordId: string; offset: number; at: number; kind: RecordKind; text: string | null }
export interface RecordBatch { records: AdapterRecord[]; nextOffset: number }

export interface Adapter {
  readonly app: App;
  readonly storeRoot: string;
  /** Stable string describing the store format version the adapter understands (drift detection, M4.5). */
  formatFingerprint(): Promise<string>;
  /** Sessions with activity at or after `since` (epoch ms). */
  listSessions(since: number): Promise<AdapterSession[]>;
  sessionMeta(sessionId: string): Promise<SessionMeta>;
  /** Records after `fromOffset` (an adapter-defined monotonic position; 0 = start), at most `limit`. */
  readRecords(sessionId: string, fromOffset: number, limit: number): Promise<RecordBatch>;
}

export class StoreRootRefusedError extends Error {}

/** Real app stores (spec §3). Computed from the home path only; nothing here is opened or stat'ed. */
export function realStoreRoots(home: string = homedir()): string[] {
  return [join(home, '.claude'), join(home, '.codex'), join(home, '.cursor'),
    join(home, 'Library', 'Application Support', 'Cursor')];
}

const inside = (p: string, root: string) => p === root || p.startsWith(root + sep);

/** M3: the 5.7 gate does not exist yet, so it is always closed. M5.7 replaces this with the gate-file check. */
export const historyGateOpen = (): boolean => false;

export function assertStoreRootAllowed(storeRoot: string, opts: { home?: string; gateOpen?: () => boolean } = {}): void {
  if ((opts.gateOpen ?? historyGateOpen)()) return;
  const roots = realStoreRoots(opts.home);
  const refuse = (hit: string) => {
    throw new StoreRootRefusedError(`store root ${storeRoot} overlaps a real app store (${hit}); refused while the history gate (5.7) is closed`);
  };
  const lexical = resolve(storeRoot);
  // Lexical check first, so a real store path is refused before any file-system call touches it.
  const lexHit = roots.find((r) => inside(lexical, r) || inside(r, lexical));
  if (lexHit) refuse(lexHit);
  // Then the candidate's realpath (a temp dir in tests): a symlink into a real store is refused too.
  let real: string;
  try { real = realpathSync.native(lexical); } catch { return; }
  const realHit = roots.find((r) => inside(real, r) || inside(r, real));
  if (realHit) refuse(realHit);
}

/** In-memory adapter for tests (synthetic data only). */
export class StubAdapter implements Adapter {
  readonly app: App;
  readonly storeRoot: string;
  sessions = new Map<string, { meta: SessionMeta; records: AdapterRecord[]; updatedAt: number }>();
  calls: string[] = [];
  constructor(app: App, storeRoot: string) { this.app = app; this.storeRoot = storeRoot; }

  addSession(sessionId: string, meta: Partial<SessionMeta> = {}, updatedAt = 0): void {
    this.sessions.set(sessionId, {
      meta: { app: this.app, sessionId, cwd: null, transcriptPath: null, startedAt: null, endedAt: null, ...meta },
      records: [], updatedAt,
    });
  }
  addRecord(sessionId: string, r: Omit<AdapterRecord, 'offset'>): void {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`no stub session ${sessionId}`);
    s.records.push({ ...r, offset: s.records.length + 1 });
    s.updatedAt = Math.max(s.updatedAt, r.at);
  }
  endSession(sessionId: string, at: number): void {
    const s = this.sessions.get(sessionId)!;
    s.meta.endedAt = at;
    s.updatedAt = Math.max(s.updatedAt, at);
  }
  async formatFingerprint() { return 'stub-v1'; }
  async listSessions(since: number) {
    this.calls.push(`list:${since}`);
    return [...this.sessions].filter(([, s]) => s.updatedAt >= since).map(([sessionId, s]) => ({ sessionId, updatedAt: s.updatedAt }));
  }
  async sessionMeta(sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`no stub session ${sessionId}`);
    return { ...s.meta };
  }
  async readRecords(sessionId: string, fromOffset: number, limit: number) {
    this.calls.push(`read:${sessionId}:${fromOffset}`);
    const all = this.sessions.get(sessionId)?.records ?? [];
    const records = all.filter((r) => r.offset > fromOffset).slice(0, limit);
    return { records, nextOffset: records.length > 0 ? records[records.length - 1].offset : fromOffset };
  }
}
```

- [ ] **Step 4: Implement the reconciler**

**File: `packages/daemon/src/reconciler.ts`**

```ts
// packages/daemon/src/reconciler.ts — master plan 3.4, spec §8 "missed event": on start and every 30 s, ask each
// adapter for sessions with new activity, read records after the stored offset, and store them with the offset in one
// transaction per batch; then mark quiet sessions idle / interrupted. Records are stored METADATA ONLY (text = NULL):
// content storage waits for M5 policy, taint and redaction (spec §7.2), so nothing here can store unredacted content.
import type { DatabaseSync } from 'node:sqlite';
import { assertStoreRootAllowed } from './adapter.ts';
import type { Adapter } from './adapter.ts';
import type { DaemonComponent } from './daemon.ts';
import { tx } from './db.ts';
import type { Logger } from './log.ts';

export interface ReconcilerOptions {
  db: DatabaseSync; adapters: Adapter[]; log: Logger;
  now?: () => number;
  intervalMs?: number;        // default 30 000
  idleAfterMs?: number;       // default 5 min without activity → idle
  interruptAfterMs?: number;  // default 30 min without activity and no end → interrupted (M9.2 refines per app)
  batchLimit?: number;        // records per readRecords call / transaction (default 500)
  maxBatchesPerSession?: number; // per tick (default 20); the rest waits for the next tick
  lookbackMs?: number;        // listSessions overlap between ticks (default 2 × interval)
  canWrite?: () => boolean;
  onWriteError?: (e: unknown) => void;
  storeRootOpts?: { home?: string; gateOpen?: () => boolean };
}
export interface TickResult { sessions: number; records: number; idled: number; interrupted: number; skipped: boolean }

export const adapterSource = (app: string, sessionId: string) => `adapter:${app}:${sessionId}`;

export function createReconciler(o: ReconcilerOptions): DaemonComponent & { tick(): Promise<TickResult> } {
  const now = o.now ?? Date.now;
  const intervalMs = o.intervalMs ?? 30_000;
  const idleAfter = o.idleAfterMs ?? 5 * 60_000;
  const interruptAfter = o.interruptAfterMs ?? 30 * 60_000;
  const limit = o.batchLimit ?? 500;
  const maxBatches = o.maxBatchesPerSession ?? 20;
  const lookback = o.lookbackMs ?? 2 * intervalMs;
  for (const a of o.adapters) assertStoreRootAllowed(a.storeRoot, o.storeRootOpts);   // refuse before any read

  const lastListAt = new Map<Adapter, number>();
  let running: Promise<TickResult> | null = null;
  let timer: NodeJS.Timeout | null = null;
  const totals = { ticks: 0, records: 0, errors: 0, lastTickAt: null as number | null };

  const getOffset = o.db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?');
  const setOffset = o.db.prepare(`INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES (?, NULL, ?, ?)
    ON CONFLICT (source) DO UPDATE SET offset = excluded.offset, updated_at = excluded.updated_at`);
  const insRecord = o.db.prepare(`INSERT OR IGNORE INTO records (app, session_id, record_id, source_offset, at, kind, text, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`);
  const upSession = o.db.prepare(`INSERT INTO sessions (app, session_id, cwd, transcript_path, state, first_seen_at, last_activity_at, ended_at, updated_at)
    VALUES (:app, :sid, :cwd, :tp, :state, :at, :at, :ended, :now)
    ON CONFLICT (app, session_id) DO UPDATE SET
      cwd = coalesce(sessions.cwd, excluded.cwd),
      transcript_path = coalesce(excluded.transcript_path, sessions.transcript_path),
      state = CASE WHEN excluded.ended_at IS NOT NULL THEN 'ended'
                   WHEN excluded.last_activity_at > sessions.last_activity_at THEN 'active' ELSE sessions.state END,
      ended_at = coalesce(excluded.ended_at, sessions.ended_at),
      first_seen_at = min(sessions.first_seen_at, excluded.first_seen_at),
      last_activity_at = max(sessions.last_activity_at, excluded.last_activity_at),
      updated_at = excluded.updated_at`);
  const markInterrupted = o.db.prepare(`UPDATE sessions SET state = 'interrupted', updated_at = ?
    WHERE state IN ('active','idle') AND last_activity_at < ?`);
  const markIdle = o.db.prepare(`UPDATE sessions SET state = 'idle', updated_at = ? WHERE state = 'active' AND last_activity_at < ?`);

  async function sweep(a: Adapter, r: TickResult): Promise<void> {
    const t0 = now();
    const since = Math.max(0, (lastListAt.get(a) ?? 0) - lookback);
    const sessions = await a.listSessions(lastListAt.has(a) ? since : 0);
    for (const s of sessions) {
      const meta = await a.sessionMeta(s.sessionId);
      const source = adapterSource(a.app, s.sessionId);
      let offset = (getOffset.get(source) as { offset: number } | undefined)?.offset ?? 0;
      r.sessions++;
      for (let i = 0; i < maxBatches; i++) {
        const batch = await a.readRecords(s.sessionId, offset, limit);
        const lastAt = batch.records.reduce((m, x) => Math.max(m, x.at), 0);
        const activity = Math.max(lastAt, meta.endedAt ?? 0, batch.records.length === 0 ? s.updatedAt : 0);
        tx(o.db, () => {
          const t = now();
          for (const rec of batch.records) insRecord.run(a.app, s.sessionId, rec.recordId, rec.offset, rec.at, rec.kind, t);
          upSession.run({ app: a.app, sid: s.sessionId, cwd: meta.cwd, tp: meta.transcriptPath, state: meta.endedAt !== null ? 'ended' : 'active',
            at: activity, ended: meta.endedAt, now: t });
          setOffset.run(source, batch.nextOffset, t);
        });
        r.records += batch.records.length;
        offset = batch.nextOffset;
        if (batch.records.length < limit) break;
      }
    }
    lastListAt.set(a, t0);
  }

  async function runTick(): Promise<TickResult> {
    const r: TickResult = { sessions: 0, records: 0, idled: 0, interrupted: 0, skipped: false };
    if (o.canWrite && !o.canWrite()) return { ...r, skipped: true };
    for (const a of o.adapters) {
      try { await sweep(a, r); } catch (e) {
        totals.errors++;
        o.log.log('error', 'reconcile failed', { app: a.app, error: (e as Error).message });
        o.onWriteError?.(e);
      }
    }
    const t = now();
    try {
      tx(o.db, () => {
        r.interrupted = Number(markInterrupted.run(t, t - interruptAfter).changes);
        r.idled = Number(markIdle.run(t, t - idleAfter).changes);
      });
    } catch (e) { totals.errors++; o.onWriteError?.(e); }
    totals.ticks++;
    totals.records += r.records;
    totals.lastTickAt = t;
    if (r.records + r.idled + r.interrupted > 0) o.log.log('info', 'reconcile', { sessions: r.sessions, records: r.records, idled: r.idled, interrupted: r.interrupted });
    return r;
  }

  const tick = (): Promise<TickResult> => {
    if (running) return running.then(() => ({ sessions: 0, records: 0, idled: 0, interrupted: 0, skipped: true }));
    running = runTick().finally(() => { running = null; });
    return running;
  };

  return {
    name: 'reconciler',
    tick,
    async start() {
      await tick();
      timer = setInterval(() => { void tick(); }, intervalMs);
    },
    async stop() { if (timer) clearInterval(timer); timer = null; if (running) await running; },
    status() { return { ...totals, adapters: o.adapters.map((a) => a.app), intervalMs }; },
  };
}
```

- [ ] **Step 5: Add the reconciler to the daemon's components** (replace `services.ts`)

**File: `packages/daemon/src/services.ts`**

```ts
// packages/daemon/src/services.ts — the daemon's components, in start order: db → ingest → reconciler
// (stopped in reverse). M3 registers no real adapters: M4 passes them in (Task 4.7).
import { userVersion, openDb } from './db.ts';
import type { Adapter } from './adapter.ts';
import type { DaemonComponent, DaemonContext } from './daemon.ts';
import { createIngestService } from './ingest-service.ts';
import { createReconciler } from './reconciler.ts';

export interface HubServiceOptions {
  adapters?: Adapter[];
  ingestIntervalMs?: number;
  reconcileIntervalMs?: number;
}

export function hubComponents(o: HubServiceOptions = {}): (ctx: DaemonContext) => DaemonComponent[] {
  return (ctx) => {
    const db = openDb(ctx.paths.dbFile);
    const dbComponent: DaemonComponent = {
      name: 'db',
      start() {},
      stop() { db.close(); },
      status() { return { schemaVersion: userVersion(db), file: ctx.paths.dbFile }; },
    };
    const ingest = createIngestService({ db, file: ctx.paths.spoolFile, log: ctx.log, intervalMs: o.ingestIntervalMs });
    const reconciler = createReconciler({ db, adapters: o.adapters ?? [], log: ctx.log, now: ctx.now, intervalMs: o.reconcileIntervalMs });
    return [dbComponent, ingest, reconciler];
  };
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/reconciler.test.ts packages/daemon/test/daemon-ingest.test.ts`
Expected: `ℹ pass 8`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole check**

Run: `npm run test:node`
Expected: exit 0 (342 + 7 = 349 Node tests).

- [ ] **Step 8: Commit**

```bash
git add packages/daemon/src/adapter.ts packages/daemon/src/reconciler.ts packages/daemon/src/services.ts packages/daemon/test/reconciler.test.ts
git commit -m "feat(daemon): reconciler loop over the Adapter interface with stub adapter and store-root guard

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3.5: Disk monitor and degraded modes (80 % thin / 95 % pinned-only / ENOSPC read-only)

**Files:**
- Create: `packages/daemon/src/disk.ts`
- Modify: `packages/daemon/src/services.ts` (disk monitor gates ingest and reconcile), `packages/daemon/test/daemon-ingest.test.ts` (status includes disk and reconciler)
- Test: `packages/daemon/test/disk.test.ts`

**Interfaces:**
- Consumes: `createIngestService` (3.3), `createReconciler` (3.4), `DaemonComponent` (3.1).
- Produces:
  - `type DiskMode = 'normal' | 'thin' | 'pinned-only' | 'read-only'`; `FreeSpace {totalBytes, freeBytes}`;
    `type FreeSpaceSource = () => FreeSpace`; `statfsSource(path)`; `DEFAULT_THRESHOLDS {thinPct: 80, pinnedPct: 95,
    minFreeBytes: 256 MiB, hysteresisPct: 2}`; `usedPct(f)`; `isDiskFullError(e)` (ENOSPC, SQLite errcode 13,
    "database or disk is full").
  - `nextMode(prev, freeSpace, enospc, thresholds?): DiskMode` (pure).
  - `createDiskMonitor({source, log, thresholds?, intervalMs?=10000, now?})` → component `disk` with `mode()`,
    `canWrite()`, `sample()`, `reportWriteError(e)`.
  - `hubComponents({adapters?, freeSpace?, ingestIntervalMs?, reconcileIntervalMs?, diskIntervalMs?})` — final order
    db → disk → ingest → reconciler.
  - Status: `components.disk = {mode, since, enospc, usedPct, freeBytes, totalBytes}`.

- [ ] **Step 1: Write the failing disk tests** (thresholds from an injected free-space source; hysteresis; ENOSPC; read-only pauses ingest without loss)

**File: `packages/daemon/test/disk.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createDiskMonitor, DEFAULT_THRESHOLDS, isDiskFullError, nextMode, statfsSource } from '../src/disk.ts';
import type { DiskMode, FreeSpace } from '../src/disk.ts';
import { createIngestService } from '../src/ingest-service.ts';
import { nullLogger } from '../src/log.ts';
import { tempHome } from './helpers.ts';
import { spoolLine } from './spool-fixtures.ts';

const GB = 1024 ** 3;
const at = (pct: number, total = 100 * GB): FreeSpace => ({ totalBytes: total, freeBytes: Math.round(total * (1 - pct / 100)) });

test('nextMode: thresholds 80 / 95 and min-free read-only on the way up', () => {
  const cases: [number, DiskMode][] = [[0, 'normal'], [79.9, 'normal'], [80, 'thin'], [94.9, 'thin'], [95, 'pinned-only'], [99, 'pinned-only'], [99.9, 'read-only']];
  for (const [pct, want] of cases) assert.equal(nextMode('normal', at(pct), false), want, `${pct}%`);
});

test('nextMode: hysteresis of 2 points on the way down; read-only exits at 2 × minFree', () => {
  assert.equal(nextMode('thin', at(78.5), false), 'thin');
  assert.equal(nextMode('thin', at(77.9), false), 'normal');
  assert.equal(nextMode('pinned-only', at(93.5), false), 'pinned-only');
  assert.equal(nextMode('pinned-only', at(92.9), false), 'thin');
  const min = DEFAULT_THRESHOLDS.minFreeBytes;
  assert.equal(nextMode('read-only', { totalBytes: 100 * GB, freeBytes: 1.5 * min }, false), 'read-only');
  assert.equal(nextMode('read-only', { totalBytes: 100 * GB, freeBytes: 50 * GB }, false), 'normal');
  assert.equal(nextMode('normal', at(10), true), 'read-only', 'an outstanding ENOSPC forces read-only');
});

test('isDiskFullError: ENOSPC, SQLITE_FULL errcode and message; other errors are not', () => {
  assert.equal(isDiskFullError(Object.assign(new Error('x'), { code: 'ENOSPC' })), true);
  assert.equal(isDiskFullError(Object.assign(new Error('x'), { errcode: 13 })), true);
  assert.equal(isDiskFullError(new Error('database or disk is full')), true);
  assert.equal(isDiskFullError(Object.assign(new Error('locked'), { errcode: 5 })), false);
  assert.equal(isDiskFullError(null), false);
});

test('monitor: modes enter and exit with an injected free-space source; changes are logged', () => {
  let f = at(50);
  const logs: string[] = [];
  const m = createDiskMonitor({ source: () => f, log: { log: (_l, msg, fields) => logs.push(`${msg}:${fields?.to}`) } });
  assert.equal(m.sample(), 'normal');
  f = at(85); assert.equal(m.sample(), 'thin');
  f = at(96); assert.equal(m.sample(), 'pinned-only');
  f = at(99.9); assert.equal(m.sample(), 'read-only');
  assert.equal(m.canWrite(), false);
  f = at(60); assert.equal(m.sample(), 'normal');
  assert.equal(m.canWrite(), true);
  assert.deepEqual(logs, ['disk mode:thin', 'disk mode:pinned-only', 'disk mode:read-only', 'disk mode:normal']);
});

test('monitor: a disk-full write error forces read-only until 2 × minFree is free again', () => {
  const min = DEFAULT_THRESHOLDS.minFreeBytes;
  let f: FreeSpace = { totalBytes: GB, freeBytes: 1.5 * min };   // 62.5 % used
  const m = createDiskMonitor({ source: () => f, log: nullLogger });
  m.sample();
  assert.equal(m.mode(), 'normal');
  m.reportWriteError(Object.assign(new Error('database or disk is full'), { errcode: 13 }));
  assert.equal(m.mode(), 'read-only');
  assert.equal(m.sample(), 'read-only', 'still under 2 × minFree');
  f = { totalBytes: GB, freeBytes: 3 * min };
  assert.equal(m.sample(), 'normal');
  m.reportWriteError(new Error('unrelated'));
  assert.equal(m.mode(), 'normal');
});

test('monitor: a failing free-space source keeps the previous mode', () => {
  let fail = false;
  const m = createDiskMonitor({ source: () => { if (fail) throw new Error('statfs failed'); return at(85); }, log: nullLogger });
  assert.equal(m.sample(), 'thin');
  fail = true;
  assert.equal(m.sample(), 'thin');
});

test('read-only pauses ingest without losing events; leaving read-only ingests the backlog', () => {
  const home = tempHome();
  mkdirSync(join(home, 'spool'));
  const file = join(home, 'spool', 'events.ndjson');
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  let f = at(99.95);
  const disk = createDiskMonitor({ source: () => f, log: nullLogger });
  disk.sample();
  const ing = createIngestService({ db, file, log: nullLogger, canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
  appendFileSync(file, spoolLine({ seq: 1 }) + spoolLine({ seq: 2 }));
  assert.equal(ing.runOnce(), null);
  assert.equal((db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n, 0);
  f = at(50);
  disk.sample();
  assert.equal(ing.runOnce()!.inserted, 2);
});

test('statfsSource returns plausible numbers for the temp volume (read-only call)', () => {
  const f = statfsSource(tempHome())();
  assert.ok(f.totalBytes > 0 && f.freeBytes >= 0 && f.freeBytes <= f.totalBytes);
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/disk.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../src/disk.ts`.

- [ ] **Step 3: Implement the disk monitor**

**File: `packages/daemon/src/disk.ts`**

```ts
// packages/daemon/src/disk.ts — disk monitor and degraded modes (master plan 3.5, spec §5 quotas, §8 disk full).
//   normal       used < 80 %
//   thin         used ≥ 80 %       (M6: thin retention early)
//   pinned-only  used ≥ 95 %       (M6: only pinned snapshots)
//   read-only    free < minFreeBytes, or a write failed with ENOSPC / SQLITE_FULL: no DB writes (ingest and reconcile
//                pause; the spool keeps the events, so nothing is lost); RPC reads keep working.
// Leaving a mode needs 2 percentage points of headroom (hysteresis), and read-only needs 2 × minFreeBytes free, so the
// mode does not flap. Nothing here ever deletes data to free space (spec §11).
import { statfsSync } from 'node:fs';
import type { DaemonComponent } from './daemon.ts';
import type { Logger } from './log.ts';

export type DiskMode = 'normal' | 'thin' | 'pinned-only' | 'read-only';
export interface FreeSpace { totalBytes: number; freeBytes: number }
export type FreeSpaceSource = () => FreeSpace;
export interface DiskThresholds { thinPct: number; pinnedPct: number; minFreeBytes: number; hysteresisPct: number }
export const DEFAULT_THRESHOLDS: Readonly<DiskThresholds> = Object.freeze({ thinPct: 80, pinnedPct: 95, minFreeBytes: 256 * 1024 * 1024, hysteresisPct: 2 });

export const statfsSource = (path: string): FreeSpaceSource => () => {
  const s = statfsSync(path);
  return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
};

export const usedPct = (f: FreeSpace): number => (f.totalBytes <= 0 ? 100 : ((f.totalBytes - f.freeBytes) / f.totalBytes) * 100);

export function isDiskFullError(e: unknown): boolean {
  const x = e as { code?: string; errcode?: number; message?: string } | null;
  if (!x) return false;
  return x.code === 'ENOSPC' || x.errcode === 13 || /database or disk is full/i.test(x.message ?? '');
}

/** Pure mode transition. `enospc` = a disk-full write error is still outstanding. */
export function nextMode(prev: DiskMode, f: FreeSpace, enospc: boolean, th: DiskThresholds = DEFAULT_THRESHOLDS): DiskMode {
  const used = usedPct(f);
  const h = th.hysteresisPct;
  const rank = { normal: 0, thin: 1, 'pinned-only': 2, 'read-only': 3 } as const;
  if (enospc || f.freeBytes < th.minFreeBytes || (prev === 'read-only' && f.freeBytes < 2 * th.minFreeBytes)) return 'read-only';
  if (used >= th.pinnedPct || (rank[prev] >= 2 && used >= th.pinnedPct - h)) return 'pinned-only';
  if (used >= th.thinPct || (rank[prev] >= 1 && used >= th.thinPct - h)) return 'thin';
  return 'normal';
}

export interface DiskMonitorOptions {
  source: FreeSpaceSource; log: Logger; thresholds?: DiskThresholds; intervalMs?: number; now?: () => number;
}
export type DiskMonitor = DaemonComponent & {
  mode(): DiskMode; canWrite(): boolean; sample(): DiskMode; reportWriteError(e: unknown): void;
};

export function createDiskMonitor(o: DiskMonitorOptions): DiskMonitor {
  const th = o.thresholds ?? DEFAULT_THRESHOLDS;
  const now = o.now ?? Date.now;
  let mode: DiskMode = 'normal';
  let enospc = false;
  let last: FreeSpace | null = null;
  let since = now();
  let timer: NodeJS.Timeout | null = null;
  const set = (m: DiskMode, why: string) => {
    if (m === mode) return;
    o.log.log(m === 'normal' ? 'info' : 'warn', 'disk mode', { from: mode, to: m, why, usedPct: last ? Math.round(usedPct(last) * 10) / 10 : null, freeBytes: last?.freeBytes ?? null });
    mode = m;
    since = now();
  };
  const sample = (): DiskMode => {
    try { last = o.source(); } catch (e) {
      o.log.log('error', 'disk sample failed', { error: (e as Error).message });
      return mode;
    }
    if (enospc && last.freeBytes >= 2 * th.minFreeBytes) enospc = false;
    set(nextMode(mode, last, enospc, th), 'sample');
    return mode;
  };
  return {
    name: 'disk',
    mode: () => mode,
    canWrite: () => mode !== 'read-only',
    sample,
    reportWriteError(e) {
      if (!isDiskFullError(e)) return;
      enospc = true;
      set('read-only', 'write-failed-disk-full');
    },
    start() { sample(); timer = setInterval(sample, o.intervalMs ?? 10_000); },
    stop() { if (timer) clearInterval(timer); timer = null; },
    status() {
      return { mode, since, enospc, usedPct: last ? Math.round(usedPct(last) * 10) / 10 : null, freeBytes: last?.freeBytes ?? null, totalBytes: last?.totalBytes ?? null };
    },
  };
}
```

- [ ] **Step 4: Wire it in front of ingest and reconcile** (replace `services.ts`)

**File: `packages/daemon/src/services.ts`**

```ts
// packages/daemon/src/services.ts — the daemon's components, in start order: db → disk → ingest → reconciler
// (stopped in reverse). M3 registers no real adapters: M4 passes them in (Task 4.7).
import { userVersion, openDb } from './db.ts';
import type { Adapter } from './adapter.ts';
import type { DaemonComponent, DaemonContext } from './daemon.ts';
import { createDiskMonitor, statfsSource } from './disk.ts';
import type { FreeSpaceSource } from './disk.ts';
import { createIngestService } from './ingest-service.ts';
import { createReconciler } from './reconciler.ts';

export interface HubServiceOptions {
  adapters?: Adapter[];
  freeSpace?: FreeSpaceSource;
  ingestIntervalMs?: number;
  reconcileIntervalMs?: number;
  diskIntervalMs?: number;
}

export function hubComponents(o: HubServiceOptions = {}): (ctx: DaemonContext) => DaemonComponent[] {
  return (ctx) => {
    const db = openDb(ctx.paths.dbFile);
    const dbComponent: DaemonComponent = {
      name: 'db',
      start() {},
      stop() { db.close(); },
      status() { return { schemaVersion: userVersion(db), file: ctx.paths.dbFile }; },
    };
    const disk = createDiskMonitor({ source: o.freeSpace ?? statfsSource(ctx.paths.home), log: ctx.log, intervalMs: o.diskIntervalMs, now: ctx.now });
    const ingest = createIngestService({ db, file: ctx.paths.spoolFile, log: ctx.log, intervalMs: o.ingestIntervalMs,
      canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
    const reconciler = createReconciler({ db, adapters: o.adapters ?? [], log: ctx.log, now: ctx.now, intervalMs: o.reconcileIntervalMs,
      canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
    return [dbComponent, disk, ingest, reconciler];
  };
}
```

- [ ] **Step 5: Extend the daemon integration test to check the disk and reconciler status** (replace the file)

**File: `packages/daemon/test/daemon-ingest.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { daemonPaths } from '../src/daemon-paths.ts';
import { rpcCall } from '../src/client.ts';
import { spawnDaemon, tempHome, waitFor, waitForPing } from './helpers.ts';
import { idOf, spoolLine } from './spool-fixtures.ts';

const eventIds = (dbFile: string): string[] => {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { return (db.prepare('SELECT id FROM events ORDER BY id').all() as { id: string }[]).map((r) => r.id); } finally { db.close(); }
};

test('no event lost while the daemon is down: spooled before start, while running, and between restarts', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  mkdirSync(p.spool, { recursive: true });
  appendFileSync(p.spoolFile, spoolLine({ seq: 1 }) + spoolLine({ seq: 2 }));        // daemon never started yet

  const a = spawnDaemon(home);
  await waitForPing(p.socket);
  const st = await rpcCall(p.socket, 'status') as { components: Record<string, Record<string, unknown>> };
  assert.equal(st.components.db.schemaVersion, 1);
  assert.equal(st.components.ingest.inserted, 2);
  assert.ok(['normal', 'thin', 'pinned-only', 'read-only'].includes(st.components.disk.mode as string));
  assert.deepEqual(st.components.reconciler.adapters, []);

  appendFileSync(p.spoolFile, spoolLine({ seq: 3 }));                                  // while running (1 s poll)
  await waitFor(async () => ((await rpcCall(p.socket, 'status')) as typeof st).components.ingest.inserted === 3, 5000, 'live ingest');
  a.child.kill('SIGTERM');
  assert.equal(await a.exited, 0);

  appendFileSync(p.spoolFile, spoolLine({ seq: 4 }) + spoolLine({ seq: 2 }));        // while down, incl. a duplicate
  const b = spawnDaemon(home);
  await waitForPing(p.socket);
  b.child.kill('SIGTERM');
  assert.equal(await b.exited, 0);

  assert.deepEqual(eventIds(p.dbFile), [1, 2, 3, 4].map((seq) => idOf({ seq })).sort());
});
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/disk.test.ts packages/daemon/test/daemon-ingest.test.ts`
Expected: `ℹ pass 9`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole check, then commit**

Run: `npm run test:node` — Expected: exit 0 (349 + 8 = 357 Node tests).

```bash
git add packages/daemon/src/disk.ts packages/daemon/src/services.ts packages/daemon/test/disk.test.ts packages/daemon/test/daemon-ingest.test.ts
git commit -m "feat(daemon): disk monitor with thin, pinned-only and read-only degraded modes

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 8: APPROVAL GATE — real full-disk run (do not run without Nilay's go)**

Not part of the automated suite. With Nilay's explicit approval only: create a 64 MB APFS disk image with
`hdiutil create -size 64m -fs APFS -volname aihub-full ~/Developer/aihub-lab/disk/aihub-full.dmg`, attach it, start
`aihubd` with `AIHUB_HOME=/Volumes/aihub-full/hub`, append synthetic spool lines while filling the volume with a
filler file to 95 % and then 100 %, and record from `status`: mode transitions, that ingest stops at read-only, that
the daemon does not crash, and that every spooled event is ingested after the filler is moved off the volume. Until
approved, the M3 report says: **"3.5 real full-disk run: not run, needs Nilay's approval (injected free-space source
and injected SQLITE_FULL tested instead)."**

---

### Task 3.6: Crash safety — kill -9 during writes ×200

**Files:**
- Create: `packages/daemon/test/crash-worker.ts`
- Test: `packages/daemon/test/crash.test.ts`

**Interfaces:**
- Consumes: `openDb`, `tx` (3.2); `ingestSpool`, `spoolSource` (3.3); `checkSpoolRecord` (3.3); `decodeFrame` (core);
  `spoolLine` (test fixtures).
- Produces: `crash.test.ts` — trials per workload from `AIHUB_CRASH_TRIALS` (default 5 in the normal suite; 200 for
  acceptance). Workloads: `ingest` and `ledger`. The master plan also names "snapshot": M3 has no snapshot writer, so
  M6 adds a `snapshot` workload to `crash-worker.ts` and re-runs ×200 (open item O4).

What each trial proves (not just "no duplicate rows", which the primary key makes trivially true):
1. `PRAGMA integrity_check` = `ok` and `PRAGMA foreign_key_check` empty after the kill.
2. **Ingest:** the set of stored event ids equals exactly the valid ids in the spool bytes before the committed offset,
   and the quarantine count equals the bad lines in that prefix — so no batch was half-committed and the offset never
   ran ahead of or behind the data.
3. **Ingest:** resuming finishes with every valid id exactly once (19 600 distinct of 20 000 lines: 200 corrupt, 200
   duplicates).
4. **Ledger:** every task row has all 5 item rows (one transaction per task); no orphan items.
5. The harness reports how many kills landed mid-write and fails if fewer than half did (so a too-early or too-late
   kill cannot make the test pass vacuously).

- [ ] **Step 1: Write the worker**

**File: `packages/daemon/test/crash-worker.ts`**

```ts
// packages/daemon/test/crash-worker.ts — child process for the kill -9 harness. Prints "ready" once the DB is open,
// then writes as fast as it can until killed (or done). Workloads: ingest (spool → DB in small batches) and ledger
// (one task + five items per transaction). M6 adds a snapshot-catalog workload.
import { join } from 'node:path';
import { openDb, tx } from '../src/db.ts';
import { ingestSpool } from '../src/ingest.ts';

const [home, workload] = process.argv.slice(2);
const db = openDb(join(home, 'db', 'aihub.sqlite'));
process.stdout.write('ready\n');

if (workload === 'ingest') {
  ingestSpool(db, join(home, 'spool', 'events.ndjson'), { batchLines: 50 });
} else if (workload === 'ledger') {
  const task = db.prepare("INSERT INTO tasks (id, repo, worktree, branch, ticket, state, created_at, updated_at) VALUES (?, '/fake/repo', 'fake-wt', 'lab', NULL, 'active', 0, 0)");
  const item = db.prepare("INSERT INTO items (id, task_id, kind, state, provenance, source_app, source_session, source_record, verified, text, created_at, updated_at) VALUES (?, ?, 'edit', 'uncertain', 'inferred', 'claude', 'fake-s', NULL, 0, NULL, 0, 0)");
  for (let i = 0; i < 100_000; i++) {
    tx(db, () => {
      task.run(`t${i}`);
      for (let k = 0; k < 5; k++) item.run(`t${i}-i${k}`, `t${i}`);
    });
  }
} else {
  process.stderr.write(`unknown workload ${workload}\n`);
  process.exit(2);
}
process.stdout.write('done\n');
```

- [ ] **Step 2: Write the harness**

**File: `packages/daemon/test/crash.test.ts`**

```ts
// packages/daemon/test/crash.test.ts — master plan 3.6: kill -9 during writes, then check the database.
// Default 5 trials per workload in the normal suite; the acceptance run is
//   AIHUB_CRASH_TRIALS=200 node --test packages/daemon/test/crash.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { decodeFrame } from '../../core/src/frame.ts';
import { openDb } from '../src/db.ts';
import { ingestSpool, spoolSource } from '../src/ingest.ts';
import { checkSpoolRecord } from '../src/spool-record.ts';
import { tempHome } from './helpers.ts';
import { spoolLine } from './spool-fixtures.ts';

const TRIALS = Number(process.env.AIHUB_CRASH_TRIALS ?? 5);
const WORKER = fileURLToPath(new URL('./crash-worker.ts', import.meta.url));

// One synthetic spool reused by every trial: 20 000 lines, 1 % corrupt, 1 % duplicates.
const SPOOL = (() => {
  const parts: string[] = [];
  for (let i = 0; i < 20_000; i++) {
    if (i % 100 === 37) parts.push('{"v":1,"half":\n');
    else if (i % 100 === 38) parts.push(spoolLine({ seq: i - 5, sessionId: `fake-session-${(i - 5) % 20}` }));   // duplicate
    else parts.push(spoolLine({ seq: i, sessionId: `fake-session-${i % 20}` }));
  }
  return Buffer.from(parts.join(''));
})();

/** Valid event ids and bad-line count in spool bytes [0, end). */
function expectedPrefix(end: number): { ids: Set<string>; bad: number } {
  const ids = new Set<string>();
  let bad = 0;
  for (const line of SPOOL.subarray(0, end).toString('utf8').split('\n')) {
    if (line === '') continue;
    const d = decodeFrame<Record<string, unknown>>(line);
    const c = d.ok ? checkSpoolRecord(d.value) : null;
    if (c?.ok) ids.add(c.record.id); else bad++;
  }
  return { ids, bad };
}

function runAndKill(home: string, workload: string, killAfterMs: number): Promise<{ finished: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, home, workload], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (b) => {
      out += b;
      if (out.startsWith('ready\n') && !(child as { timer?: NodeJS.Timeout }).timer) {
        (child as { timer?: NodeJS.Timeout }).timer = setTimeout(() => child.kill('SIGKILL'), killAfterMs);
      }
    });
    child.on('error', reject);
    child.on('exit', () => {
      clearTimeout((child as { timer?: NodeJS.Timeout }).timer);
      resolve({ finished: out.includes('done\n') });
    });
  });
}

const check = (db: DatabaseSync) => {
  assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
};

test(`kill -9 during spool ingest ×${TRIALS}: DB consistent, events == exactly the committed prefix, resume completes with no duplicates`, async () => {
  const all = expectedPrefix(SPOOL.length);
  let midWork = 0;
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const home = tempHome();
    mkdirSync(join(home, 'spool'));
    const spoolFile = join(home, 'spool', 'events.ndjson');
    writeFileSync(spoolFile, SPOOL);
    const { finished } = await runAndKill(home, 'ingest', Math.floor(Math.random() * 300));

    const db = openDb(join(home, 'db', 'aihub.sqlite'));
    check(db);
    const off = (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(spoolSource(spoolFile)) as { offset: number } | undefined)?.offset ?? 0;
    if (!finished && off > 0 && off < SPOOL.length) midWork++;
    const want = expectedPrefix(off);
    const got = new Set((db.prepare('SELECT id FROM events').all() as { id: string }[]).map((r) => r.id));
    assert.deepEqual(got, want.ids, `trial ${trial}: events must equal the committed prefix (offset ${off})`);
    assert.equal((db.prepare('SELECT count(*) AS n FROM quarantine').get() as { n: number }).n, want.bad, `trial ${trial}: quarantine count`);

    ingestSpool(db, spoolFile);
    const final = (db.prepare('SELECT id FROM events').all() as { id: string }[]).map((r) => r.id);
    assert.equal(final.length, all.ids.size, `trial ${trial}: no lost and no duplicate events after resume`);
    assert.deepEqual(new Set(final), all.ids);
    check(db);
    db.close();
  }
  console.log(`# ingest: ${TRIALS} trials, ${midWork} killed mid-ingest, ${Date.now() - t0} ms`);
  if (TRIALS >= 5) assert.ok(midWork >= Math.ceil(TRIALS / 2), `only ${midWork}/${TRIALS} kills landed mid-ingest; the harness is not exercising crashes`);
});

test(`kill -9 during ledger writes ×${TRIALS}: DB consistent, every task has all 5 items or none exist`, async () => {
  let midWork = 0;
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const home = tempHome();
    const { finished } = await runAndKill(home, 'ledger', 20 + Math.floor(Math.random() * 200));
    const db = new DatabaseSync(join(home, 'db', 'aihub.sqlite'));
    check(db);
    const tasks = (db.prepare('SELECT count(*) AS n FROM tasks').get() as { n: number }).n;
    const partial = (db.prepare('SELECT count(*) AS n FROM tasks t WHERE (SELECT count(*) FROM items i WHERE i.task_id = t.id) != 5').get() as { n: number }).n;
    assert.equal(partial, 0, `trial ${trial}: a task with a partial item set`);
    assert.equal((db.prepare('SELECT count(*) AS n FROM items').get() as { n: number }).n, tasks * 5);
    if (!finished && tasks > 0) midWork++;
    db.close();
  }
  console.log(`# ledger: ${TRIALS} trials, ${midWork} killed mid-write, ${Date.now() - t0} ms`);
  if (TRIALS >= 5) assert.ok(midWork >= Math.ceil(TRIALS / 2), `only ${midWork}/${TRIALS} kills landed mid-write`);
});

test('the harness spool really contains corrupt lines and duplicates', () => {
  const all = expectedPrefix(SPOOL.length);
  assert.equal(all.bad, 200);
  assert.equal(all.ids.size, 20_000 - 400);
  assert.ok(readFileSync(WORKER, 'utf8').includes("process.stdout.write('ready\\n')"));
});
```

- [ ] **Step 3: Run the quick version** (it passes immediately because 3.2/3.3 already commit atomically. To see it
catch a bug — verified in scratch — temporarily move `setOffset.run(...)` in `ingest.ts` out of the `tx(...)` callback
into a separate `tx(db, () => { setOffset.run(source, inode, newOffset, now()); })` after it, run, watch the ingest
test fail, then revert with Edit and re-run)

Run: `node --test packages/daemon/test/crash.test.ts`
Expected: `ℹ pass 3`, `ℹ fail 0`, lines `# ingest: 5 trials, 5 killed mid-ingest, …` and `# ledger: 5 trials, …`.

- [ ] **Step 4: Run the acceptance version in the background** (runtime estimate: ≈ 0.4 s per ingest trial and
≈ 0.7–0.9 s per ledger trial on the dev Mac → ≈ 4–5 min for 200 + 200)

Run: `AIHUB_CRASH_TRIALS=200 node --test packages/daemon/test/crash.test.ts > /tmp/aihub-crash-200.log 2>&1` (in the
background; then read the log)
Expected: `ℹ pass 3`, `ℹ fail 0`, `# ingest: 200 trials, ≥ 100 killed mid-ingest, …`, `# ledger: 200 trials, ≥ 100 killed mid-write, …`.

- [ ] **Step 5: Run the whole check, then commit**

Run: `npm run test:node` — Expected: exit 0 (357 + 3 = 360 Node tests; adds ≈ 6 s for the 5-trial version).

```bash
git add packages/daemon/test/crash-worker.ts packages/daemon/test/crash.test.ts
git commit -m "test(daemon): kill -9 crash harness for ingest and ledger writes

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3.7: launchd plist and approval-gated `aihub daemon install/uninstall`

**Files:**
- Create: `packages/daemon/src/launchd.ts`, `packages/cli/src/main.ts`
- Test: `packages/daemon/test/launchd.test.ts`, `packages/cli/test/daemon-cli.test.ts`

**Interfaces:**
- Consumes: `ulid()` (core ids), `hubHome()` (core paths).
- Produces:
  - `LAUNCHD_LABEL = 'local.aihub.aihubd'`; `renderPlist({nodePath, mainPath, hubHome, label?}): string`.
  - `installAgent(o: AgentOptions): AgentResult`, `uninstallAgent(o)`; `AgentOptions {userHome, hubHome,
    launchAgentsDir?, approve, uid, exec, nodePath, mainPath}`; `AgentResult {done, plistPath, actions, message}`;
    `type Exec = (cmd, args) => {status, stderr}`.
  - Gate: without `approve` → dry run (nothing written or run). `launchctl bootstrap gui/<uid> <plist>` /
    `launchctl bootout gui/<uid>/local.aihub.aihubd` run only when the target dir is `<userHome>/Library/LaunchAgents`
    **and** `approve`. Uninstall moves the plist to `<hub>/backups/launchd/local.aihub.aihubd.<ulid>.plist`.
  - CLI: `node packages/cli/src/main.ts daemon install|uninstall [--approve] [--launch-agents-dir DIR]`; exit 0 done,
    2 dry run, 1 refused/failed, 64 usage.

- [ ] **Step 1: Write the failing launchd tests** (temp LaunchAgents dir; fake user home for the "real domain" path with
a recording `exec`; `plutil -lint`)

**File: `packages/daemon/test/launchd.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { installAgent, LAUNCHD_LABEL, renderPlist, uninstallAgent } from '../src/launchd.ts';
import type { AgentOptions } from '../src/launchd.ts';
import { tempHome } from './helpers.ts';

function opts(over: Partial<AgentOptions> = {}) {
  const calls: string[][] = [];
  const o: AgentOptions = {
    userHome: tempHome(), hubHome: tempHome(), approve: false, uid: 501,
    exec: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stderr: '' }; },
    nodePath: '/usr/local/bin/node', mainPath: '/Users/fake/aihub/packages/daemon/src/main.ts', ...over,
  };
  return { o, calls };
}

test('renderPlist: label, program, AIHUB_HOME, logs; XML-escaped; plutil -lint accepts it', () => {
  const xml = renderPlist({ nodePath: '/n', mainPath: '/a & b/<main>.ts', hubHome: '/h' });
  assert.match(xml, /<key>Label<\/key><string>local\.aihub\.aihubd<\/string>/);
  assert.match(xml, /<string>\/a &amp; b\/&lt;main&gt;\.ts<\/string>/);
  assert.match(xml, /<key>AIHUB_HOME<\/key><string>\/h<\/string>/);
  assert.match(xml, /<string>\/h\/logs\/launchd\.err\.log<\/string>/);
  const f = join(tempHome(), 'x.plist');
  writeFileSync(f, xml);
  if (existsSync('/usr/bin/plutil')) {
    const r = spawnSync('/usr/bin/plutil', ['-lint', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
});

test('install into a temp LaunchAgents dir: dry run writes nothing; --approve writes 0644 plist; launchctl never runs', () => {
  const dir = join(tempHome(), 'LaunchAgents');
  const { o, calls } = opts({ launchAgentsDir: dir });
  const dry = installAgent(o);
  assert.equal(dry.done, false);
  assert.deepEqual(dry.actions, [`write ${join(dir, `${LAUNCHD_LABEL}.plist`)}`]);
  assert.equal(existsSync(dir), false);
  const r = installAgent({ ...o, approve: true });
  assert.equal(r.done, true);
  assert.equal(statSync(r.plistPath).mode & 0o777, 0o644);
  assert.equal(readFileSync(r.plistPath, 'utf8'), renderPlist({ nodePath: o.nodePath, mainPath: o.mainPath, hubHome: o.hubHome }));
  assert.equal(installAgent({ ...o, approve: true }).done, true, 'identical re-install is a no-op');
  assert.deepEqual(calls, []);
});

test('install refuses to overwrite a different existing plist', () => {
  const dir = join(tempHome(), 'LaunchAgents');
  mkdirSync(dir);
  writeFileSync(join(dir, `${LAUNCHD_LABEL}.plist`), 'someone else');
  const { o } = opts({ launchAgentsDir: dir, approve: true });
  const r = installAgent(o);
  assert.equal(r.done, false);
  assert.match(r.message, /refused/);
  assert.equal(readFileSync(r.plistPath, 'utf8'), 'someone else');
});

test('the (fake) real LaunchAgents domain: launchctl only with approve, with the exact arguments', () => {
  const { o, calls } = opts();
  const dry = installAgent(o);
  assert.equal(dry.done, false);
  assert.ok(dry.actions.includes(`launchctl bootstrap gui/501 ${join(o.userHome, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)}`));
  assert.deepEqual(calls, []);
  assert.equal(installAgent({ ...o, approve: true }).done, true);
  assert.deepEqual(calls, [['launchctl', 'bootstrap', 'gui/501', join(o.userHome, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)]]);
  assert.equal(uninstallAgent(o).done, false, 'uninstall dry run');
  assert.equal(uninstallAgent({ ...o, approve: true }).done, true);
  assert.deepEqual(calls[1], ['launchctl', 'bootout', `gui/501/${LAUNCHD_LABEL}`]);
});

test('a failing launchctl bootstrap is reported, not hidden', () => {
  const { o } = opts({ approve: true, exec: () => ({ status: 5, stderr: 'Bootstrap failed: 5: Input/output error\n' }) });
  const r = installAgent(o);
  assert.equal(r.done, false);
  assert.match(r.message, /bootstrap failed \(5\)/);
});

test('uninstall moves the plist into the hub backups (never deletes); nothing installed → nothing to do', () => {
  const dir = join(tempHome(), 'LaunchAgents');
  const { o, calls } = opts({ launchAgentsDir: dir });
  assert.equal(uninstallAgent({ ...o, approve: true }).message, 'not installed: nothing to do');
  const ins = installAgent({ ...o, approve: true });
  const content = readFileSync(ins.plistPath, 'utf8');
  assert.equal(uninstallAgent(o).done, false);
  assert.equal(existsSync(ins.plistPath), true, 'dry run leaves it');
  assert.equal(uninstallAgent({ ...o, approve: true }).done, true);
  assert.equal(existsSync(ins.plistPath), false);
  const backups = readdirSync(join(o.hubHome, 'backups', 'launchd'));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(o.hubHome, 'backups', 'launchd', backups[0]), 'utf8'), content);
  assert.deepEqual(calls, []);
});
```

- [ ] **Step 2: Write the failing CLI tests** (fake `HOME`, temp `AIHUB_HOME`; `--approve` only together with
`--launch-agents-dir <temp>`)

**File: `packages/cli/test/daemon-cli.test.ts`**

```ts
// CLI tests run with a fake HOME and a temp AIHUB_HOME, and never pass --approve without --launch-agents-dir, so the
// real ~/Library/LaunchAgents and launchctl are never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aihub-cli-')));
const run = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('aihub daemon install without --approve is a dry run (exit 2) and names the launchctl step it would run', () => {
  const fakeHome = tmp();
  const r = run(['daemon', 'install'], { HOME: fakeHome, AIHUB_HOME: tmp() });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /dry run/);
  assert.match(r.stdout, /would: launchctl bootstrap gui\/\d+ /);
  assert.equal(existsSync(join(fakeHome, 'Library')), false);
});

test('aihub daemon install --approve --launch-agents-dir <temp> writes only there; uninstall moves it to backups', () => {
  const dir = join(tmp(), 'LaunchAgents');
  const env = { HOME: tmp(), AIHUB_HOME: tmp() };
  const i = run(['daemon', 'install', '--approve', '--launch-agents-dir', dir], env);
  assert.equal(i.status, 0, i.stderr);
  assert.match(i.stdout, /not loaded: not the real LaunchAgents dir/);
  assert.ok(existsSync(join(dir, 'local.aihub.aihubd.plist')));
  const u = run(['daemon', 'uninstall', '--approve', '--launch-agents-dir', dir], env);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(existsSync(join(dir, 'local.aihub.aihubd.plist')), false);
  assert.ok(existsSync(join(env.AIHUB_HOME, 'backups', 'launchd')));
});

test('bad usage exits 64', () => {
  assert.equal(run(['daemon', 'start'], { HOME: tmp(), AIHUB_HOME: tmp() }).status, 64);
  assert.equal(run(['daemon', 'install', '--bogus'], { HOME: tmp(), AIHUB_HOME: tmp() }).status, 64);
});
```

- [ ] **Step 3: Run them to verify they fail**

Run: `node --test packages/daemon/test/launchd.test.ts packages/cli/test/daemon-cli.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../src/launchd.ts`; the CLI tests fail on the missing `main.ts`.

- [ ] **Step 4: Implement the plist and install logic**

**File: `packages/daemon/src/launchd.ts`**

```ts
// packages/daemon/src/launchd.ts — launchd agent for aihubd (master plan 3.7) and the approval-gated install/uninstall
// logic behind `aihub daemon install|uninstall`. Without `approve` nothing is written and nothing is run: the caller gets
// the plan (dry run). launchctl is run ONLY when the target directory is the user's real ~/Library/LaunchAgents AND
// `approve` is set; tests pass a fake user home and a recording `exec`, so they never reach launchd.
// Uninstall never deletes: the plist is moved into <hub home>/backups/launchd/.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ulid } from '../../core/src/ids.ts';

export const LAUNCHD_LABEL = 'local.aihub.aihubd';

export interface PlistInput { nodePath: string; mainPath: string; hubHome: string; label?: string }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderPlist(p: PlistInput): string {
  const logs = join(p.hubHome, 'logs');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(p.label ?? LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(p.nodePath)}</string>
    <string>${esc(p.mainPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AIHUB_HOME</key><string>${esc(p.hubHome)}</string>
  </dict>
  <key>WorkingDirectory</key><string>${esc(p.hubHome)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${esc(join(logs, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(join(logs, 'launchd.err.log'))}</string>
</dict>
</plist>
`;
}

export type Exec = (cmd: string, args: string[]) => { status: number | null; stderr: string };

export interface AgentOptions {
  userHome: string;            // the real user's home in production; a fake one in tests
  hubHome: string;
  launchAgentsDir?: string;    // default <userHome>/Library/LaunchAgents
  approve: boolean;
  uid: number;
  exec: Exec;
  nodePath: string;
  mainPath: string;
}
export interface AgentResult { done: boolean; plistPath: string; actions: string[]; message: string }

const target = (o: AgentOptions) => {
  const real = join(o.userHome, 'Library', 'LaunchAgents');
  const dir = o.launchAgentsDir ?? real;
  return { dir, plistPath: join(dir, `${LAUNCHD_LABEL}.plist`), realDomain: resolve(dir) === resolve(real) };
};

export function installAgent(o: AgentOptions): AgentResult {
  const { dir, plistPath, realDomain } = target(o);
  const plist = renderPlist({ nodePath: o.nodePath, mainPath: o.mainPath, hubHome: o.hubHome });
  const actions = [`write ${plistPath}`];
  if (realDomain) actions.push(`launchctl bootstrap gui/${o.uid} ${plistPath}`);
  if (!o.approve) return { done: false, plistPath, actions, message: 'dry run: nothing written; re-run with --approve after review' };
  if (existsSync(plistPath)) {
    if (readFileSync(plistPath, 'utf8') !== plist) {
      return { done: false, plistPath, actions, message: `refused: ${plistPath} exists with different content; run uninstall first` };
    }
  } else {
    mkdirSync(dir, { recursive: true });
    writeFileSync(plistPath, plist, { mode: 0o644 });
  }
  if (realDomain) {
    const r = o.exec('launchctl', ['bootstrap', `gui/${o.uid}`, plistPath]);
    if (r.status !== 0) return { done: false, plistPath, actions, message: `launchctl bootstrap failed (${r.status}): ${r.stderr.trim()}` };
  }
  return { done: true, plistPath, actions, message: realDomain ? 'installed and loaded' : 'plist written (not loaded: not the real LaunchAgents dir)' };
}

export function uninstallAgent(o: AgentOptions): AgentResult {
  const { plistPath, realDomain } = target(o);
  const backupDir = join(o.hubHome, 'backups', 'launchd');
  const backup = join(backupDir, `${LAUNCHD_LABEL}.${ulid()}.plist`);
  const actions: string[] = [];
  if (realDomain) actions.push(`launchctl bootout gui/${o.uid}/${LAUNCHD_LABEL}`);
  actions.push(`move ${plistPath} -> ${backup}`);
  if (!existsSync(plistPath)) return { done: true, plistPath, actions: [], message: 'not installed: nothing to do' };
  if (!o.approve) return { done: false, plistPath, actions, message: 'dry run: nothing changed; re-run with --approve after review' };
  if (realDomain) o.exec('launchctl', ['bootout', `gui/${o.uid}/${LAUNCHD_LABEL}`]);   // "not loaded" is fine: the move still happens
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  renameSync(plistPath, backup);
  return { done: true, plistPath, actions, message: `uninstalled; plist kept at ${backup}` };
}
```

- [ ] **Step 5: Implement the CLI**

**File: `packages/cli/src/main.ts`**

```ts
// packages/cli/src/main.ts — `aihub` CLI. M3 adds only `aihub daemon install|uninstall [--approve] [--launch-agents-dir DIR]`.
// Exit codes: 0 done, 2 dry run (approval required), 1 refused/failed, 64 usage.
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { hubHome } from '../../core/src/paths.ts';
import { installAgent, uninstallAgent } from '../../daemon/src/launchd.ts';
import type { Exec } from '../../daemon/src/launchd.ts';

const USAGE = 'usage: aihub daemon install|uninstall [--approve] [--launch-agents-dir DIR]\n';
const args = process.argv.slice(2);
const exec: Exec = (cmd, a) => {
  const r = spawnSync(cmd, a, { encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr ?? '' };
};

function main(): number {
  if (args[0] !== 'daemon' || (args[1] !== 'install' && args[1] !== 'uninstall')) { process.stderr.write(USAGE); return 64; }
  let approve = false;
  let launchAgentsDir: string | undefined;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--approve') approve = true;
    else if (args[i] === '--launch-agents-dir' && args[i + 1]) launchAgentsDir = args[++i];
    else { process.stderr.write(USAGE); return 64; }
  }
  const opts = {
    userHome: homedir(), hubHome: hubHome(), launchAgentsDir, approve, uid: process.getuid!(), exec,
    nodePath: process.execPath, mainPath: fileURLToPath(new URL('../../daemon/src/main.ts', import.meta.url)),
  };
  const r = args[1] === 'install' ? installAgent(opts) : uninstallAgent(opts);
  process.stdout.write(`${r.message}\n${r.actions.map((a) => `  ${r.done ? 'did' : 'would'}: ${a}`).join('\n')}${r.actions.length ? '\n' : ''}`);
  if (r.done) return 0;
  return r.message.startsWith('dry run') ? 2 : 1;
}

process.exit(main());
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/launchd.test.ts packages/cli/test/daemon-cli.test.ts`
Expected: `ℹ pass 9`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole check**

Run: `npm test` (Node + Swift)
Expected: exit 0 (360 + 9 = 369 Node tests; Swift test passes; typecheck reported as skipped).

- [ ] **Step 8: Commit**

```bash
git add packages/daemon/src/launchd.ts packages/cli/src/main.ts packages/daemon/test/launchd.test.ts packages/cli/test/daemon-cli.test.ts
git commit -m "feat(cli): approval-gated aihub daemon install/uninstall with launchd plist

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 9: STOP — real launchd install (Nilay only)**

Do **not** run `node packages/cli/src/main.ts daemon install --approve` without `--launch-agents-dir`, and do not run
any `launchctl` command against `gui/<uid>`. Show Nilay the dry-run output
(`node packages/cli/src/main.ts daemon install`, exit 2, which writes nothing) and wait for his explicit go. The real
install also needs a decision on where the daemon runs from (open question Q3): the plist points at the repo checkout's
`packages/daemon/src/main.ts` and the current `node`, which breaks if either moves.

---

## M3 acceptance (master plan)

- [ ] `npm test` green (expected 369 Node tests + Swift; numbers above assume M1's 313 and no M2 merge yet — after M2
  merges, add M2's count).
- [ ] **200/200 crash trials consistent** for ingest and for ledger: `AIHUB_CRASH_TRIALS=200 node --test packages/daemon/test/crash.test.ts`
  (≈ 4–5 min, background). The snapshot workload is M6's (O4).
- [ ] **No event lost while the daemon is down**: `daemon-ingest.test.ts` (spooled before first start, while running,
  between restarts, with a duplicate) green.
- [ ] **Degraded modes enter/exit correctly**: `disk.test.ts` green (injected source). Real full-disk run: "not run,
  needs Nilay's approval" unless he approved Task 3.5 Step 8.
- [ ] Start twice → second exits 3; socket 0600 in a 0700 dir; migrate from empty and from the v1 fixture; WAL on.
- [ ] Reconciler: stub records ingested on the next tick, offsets advance, idle/interrupted marking; real store roots refused.
- [ ] launchd: plist lints; install/uninstall only into a temp LaunchAgents dir; real install not done (STOP).
- [ ] Write `docs/m3-report.md` (what was built, test counts, crash numbers and runtime, not-run items, open items) and
  commit it: `git add docs/m3-report.md && git commit -m "docs: M3 report" ` (message ends with the Co-Authored-By line).

## Unresolved technical risks

| # | Risk | Mitigation / status |
|---|---|---|
| R1 | Spool growth: M3 never truncates or rotates `events.ndjson` (no-deletion rule, and the hook appends by path). Over months it grows unbounded | Needs a rotation protocol agreed with M2 (daemon renames the file, hook re-creates by path, daemon drains the renamed file after a grace period, archive or delete only with approval). Open item O2 |
| R2 | A hook that dies mid-`write(2)` without the trailing `\n` leaves a partial line that is joined to the next hook's line → both quarantined (one real event lost). M2 writes a lone `\n` after a short write, but a SIGKILL inside `write(2)` cannot | Regular-file `O_APPEND` writes of < 64 KiB are not split in practice on APFS; the loss is counted in `quarantine`, never silent. Measured nowhere yet |
| R3 | `synchronous=FULL` costs fsyncs: ledger trials show ≈ 0.7–0.9 s per trial and the 100 k-line ingest ≈ 2 s; fine for M3 volumes but the M15 soak may show I/O load | Switch to `NORMAL` (safe for process crashes) if the soak shows a problem; documented in D5 |
| R4 | The log file `logs/aihubd.log` has no rotation (no deletion allowed) | Open item O3: size-capped rename to `aihubd.<ulid>.log`, archive policy needs Nilay |
| R5 | One DB connection is shared by ingest (timer) and reconciler (async ticks). Safe because every transaction is synchronous inside `tx()` and Node is single-threaded; a future `await` inside a `tx()` callback would break it | Code comment + review rule: no `await` inside `tx()`. Later milestones that need parallel readers open a second, read-only connection (WAL allows it; tested in 3.2) |
| R6 | `statfsSync` reports the volume, not AIHub's own usage; the snapshot quotas of spec §5 (5 GB/repo, 20 GB total) are M6's and are not modelled here | M6 adds quota accounting and feeds the same `DiskMode` |
| R7 | Socket path limit (104 bytes). The default home gives ≈ 64 bytes; a long `AIHUB_HOME` fails fast with a clear error | Tested; acceptable |
| R8 | The launchd plist runs `node` + the repo's `main.ts` from the checkout; moving either breaks the agent | Q3 for Nilay (installed copy vs checkout) before the real install |

## Self-review

**Spec / master-plan coverage:** 3.1 → Task 3.1 (start twice → exit 3; 0600 socket; structured logs; PID file + lock).
3.2 → Task 3.2 (all ten listed tables + FTS5, migrate from empty and from the v1 fixture, WAL). 3.3 → Task 3.3 (truncated
tail, duplicates ×3, out-of-order timestamps, 100 k lines, plus every quarantine class and replaced-file handling).
3.4 → Task 3.4 (stub adapter: next tick ingests, offsets advance, idle/interrupted; real-store refusal). 3.5 → Task 3.5
(injected source; real disk image gated). 3.6 → Task 3.6 (ingest + ledger ×200; snapshot deferred to M6 — stated, not
hidden). 3.7 → Task 3.7 (plist lint, temp LaunchAgents, approval gate). Acceptance "no event lost while daemon down" →
`daemon-ingest.test.ts`. Spec §8 rows "partial spool line", "duplicate event", "daemon crash mid-write", "disk full"
(daemon side) are covered; "missed event" is covered only with the stub (real adapters: 4.7).

**Contradictions checked:**
- Master plan 4.1 writes `sessionMeta()`; this plan uses `sessionMeta(sessionId)` and adds `limit` to `readRecords` (D14).
  Flagged for the interfaces session and Nilay.
- The master plan's 3.2 table list has no quarantine table; the plan adds `quarantine` (D6), consistent with spec §8.
- Spec §8 says disk full → "snapshots pause (pinned first), indexing pauses, DB read-only". M3 has no snapshots and
  indexing happens inside DB writes, so M3 implements "DB read-only" (ingest + reconcile stop); `thin`/`pinned-only`
  are reported for M6 to act on.
- M2 contract §1 says `cursor` never appears in M2 spool lines; the ingester still accepts `app: "cursor"` (valid
  `App`) so a later Cursor hook needs no daemon change. Not a contradiction, a tolerance.
- `daemon-paths.ts` defines `spoolFile = spool/events.ndjson`, matching M2 contract §1; M2's `paths.ts` change (A1) may
  add the same path to core — O1 reconciles them after both merge.

**Task dependencies:** 3.1 → 3.2 → 3.3 → 3.4 → 3.5 → 3.6 (needs 3.2/3.3) → 3.7 (needs only 3.1's paths and core
`ulid`; could run in parallel with 3.4–3.6 in a separate worktree, since it touches no shared file). `services.ts` is
replaced whole in 3.3, 3.4 and 3.5 and `daemon-ingest.test.ts` in 3.3 and 3.5 — run those tasks in order. Every task's
tests were run in isolation at that task's state (see "Verified in scratch").

**Tests that could mislead (and what was done):**
- "No duplicate events" after kill -9 is guaranteed by the primary key alone; the harness instead compares the stored
  set with the committed spool prefix and checks the resumed total (Task 3.6, points 2–3).
- A crash harness whose kill lands before the first write or after the last proves nothing; it now reports and enforces
  "≥ half killed mid-write" (20/20 in the scratch run).
- The disk tests never fill a disk; they prove the state machine and the ingest gate only. The report must say so.
- The launchd "real domain" test uses a fake user home and a recording `exec`; it proves the gate logic and the exact
  `launchctl` arguments, not that launchd accepts the plist (only `plutil -lint` checks syntax).
- The store-root test asserts refusal for real paths without touching them (lexical check first); it cannot prove an
  M4 adapter honours the guard — M4.1's contract suite must call it.
- Five racing starts proved one winner on this Mac in each scratch run; it is a sample, not a proof — the lock's
  correctness rests on SQLite's fcntl locking (D1).

**Placeholder scan:** no TBD/TODO; every code step has complete code; the only "replace the file" steps show the whole
new file.

## Verified in scratch vs not

Scratch copy: the repo at `main` 100ad7b copied (without `.git`) to the session scratchpad; the plan's code extracted
from this document task by task and run there.

| Item | Verified? |
|---|---|
| `node:sqlite` present in Node 26.7.0 (no flag, no warning), SQLite 3.53.4, FTS5 | yes |
| Each task's tests at that task's state, code extracted from this document (3.1: 9, 3.2: 8, 3.3: 12, 3.4: 8 incl. daemon-ingest, 3.5: 9, 3.6: 3, 3.7: 9 — all pass, 0 fail) | yes |
| Full Node suite after all tasks (`sh scripts/check.sh --node-only`): 50 files, **369 tests, 369 pass** | yes |
| Crash harness at 20 trials per workload: ingest 20/20 killed mid-ingest, ledger 20/20 mid-write, all consistent | yes |
| Crash harness at **200 trials per workload**: ingest 200/200 consistent (197 killed mid-ingest, 85 s), ledger 200/200 consistent (200 mid-write, 131 s); total 3 min 36 s | yes (scratch, background) |
| Harness catches a real bug: with the offset committed in a separate transaction, the 5-trial ingest test fails | yes |
| `plutil -lint` on the rendered plist | yes |
| Swift tests | not re-run (M3 changes no Swift code) |
| Typecheck | not run (no TypeScript compiler installed) |
| Real full-disk run on a disk image | **not run — needs Nilay's approval** |
| Real `~/Library/LaunchAgents` install / any `launchctl` | **not run — STOP, Nilay only** |
| Behaviour with M2's real Swift hook writing the spool | not run (M2 not implemented); tested against the M2 contract shape with synthetic lines |

## Open items

- **O1** After M2 merges: take `spoolFile` from `packages/core/src/paths.ts` and drop the duplicate in `daemon-paths.ts`;
  add a test vector check that the daemon reads exactly M2's `testdata/vectors/hubevent.json` line.
- **O2** Spool rotation protocol with M2 (R1).
- **O3** Log rotation and retention (R4).
- **O4** M6 adds a `snapshot` workload to the crash harness and re-runs ×200.
- **O5** M2 contract is draft v1: re-check `spool-record.ts` against its final version before implementing.

## Questions for Nilay

- **Q1** OK to use an exclusive SQLite lock as the single-instance lock (D1) instead of a pid-file protocol?
- **Q2** OK to add the `quarantine` table (D6) and to keep a ≤ 4 KiB sample of each bad spool line there?
- **Q3** For the real launchd install: run the daemon from the repo checkout (as planned) or from an installed copy
  (e.g. `~/Library/Application Support/AIHub/app/`)? The second survives repo moves but needs an install step.
- **Q4** Degraded thresholds are volume-wide (D11). Should `read-only`'s 256 MiB floor be larger on your disk?
- **Q5** `synchronous=FULL` (D5) vs `NORMAL`: keep FULL unless the soak shows load?
