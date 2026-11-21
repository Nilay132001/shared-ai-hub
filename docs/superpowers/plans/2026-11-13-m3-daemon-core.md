# M3 — Daemon core — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Status: APPROVED FOR IMPLEMENTATION (Nilay, 2026-11-13)**, with the rulings recorded in "Approval amendments
> (2026-11-13)" at the end of this plan. Two steps stay STOPs: the real launchd install (Task 3.7 Step 9) and the
> disk-image run (Task 3.5 Step 8).
>
> **Revision: fix round 1 (2026-11-13)** after the independent review (`reviews/m3-plan-review.md`: 0 Critical,
> 7 Important, 15 Minor). All Important findings are fixed in this version; the "Fix round 1" section at the end maps
> each finding to where it is handled.

**Goal:** The `aihubd` daemon core: a single-instance process with a unix-socket RPC (`ping`, `status`), structured logs,
the SQLite schema v1 with migrations and FTS5, a crash-safe spool ingester, a reconciler loop over the `Adapter`
interface (stub adapter only), disk-pressure degraded modes, a kill -9 crash harness, and an approval-gated launchd
agent install — all tested on synthetic data in temp hub homes.

**Architecture:** `packages/daemon` (zero dependencies, Node built-ins only). `daemon.ts` owns the lifecycle: take the
single-instance lock (an exclusive SQLite lock on `run/aihubd.lock`, released by the kernel on any exit, so no stale
lock exists), bind the RPC socket at once (so `ping`/`status` answer during startup and backlogs), then start the
components in order (db → disk → ingest → reconciler); ingest runs in capped passes that yield to the event loop and
the first reconcile tick is not awaited. Every DB write path commits its data and its source offset in one
transaction, so a crash at any instant keeps a whole batch or none of it, and re-reading after a crash is harmless
because event ids are unique (`events.id UNIQUE`; `events` is append-only with an AUTOINCREMENT `seq` cursor).
Logging never throws (a full disk drops log lines, it never crashes the daemon).
Nothing in M3 deletes a file: stale sockets are replaced by `rename(2)`, and uninstall moves the plist into the hub's
`backups/`.

**Tech Stack:** Node 26.7 (type stripping, `node:test`, `node:sqlite` with SQLite 3.53.4 and FTS5, `node:net` unix
sockets, `fs.statfsSync`, **`node:ffi`** — built in but experimental, run with `--experimental-ffi
--disable-warning=ExperimentalWarning` — for unix-socket peer credentials), macOS `plutil` (lint only, read-only), launchd
(only at an approval STOP).

**Spec:** `docs/superpowers/specs/2026-11-11-shared-ai-hub-design.md` (§4 architecture, §5 data and storage and quotas,
§7.2 what is stored, §7.5 history gate, §8 failure handling, §11 guarantees) and the master plan M3 section
(`docs/superpowers/plans/2026-11-11-shared-ai-hub-master-plan.md`). Spool format: M2 contract
`m2-formats.md` §1 (draft v2, 2026-11-13 — §1 unchanged since v1; in the coordinator's shared notes `contracts/`).
Published M3 contract: `contracts/m3-interfaces.md` (draft v2, same folder).

## Global Constraints

- All work inside `~/Developer/shared-ai-hub` (or its worktree). Never write to `~/.claude*`, `~/.codex*`, `~/.cursor*`,
  the real hub home `~/Library/Application Support/AIHub`, `~/Library/LaunchAgents`, or any other repository. Tests use
  temp dirs only (`mkdtempSync(tmpdir())`); temp dirs are left in place, as in M1.
- **Temp cleanup (Nilay 2026-11-13):** "allowed only for clearly identified, disposable lab paths after validation and
  a preview. Never bypass a security guard that denies deletion." No step in this plan deletes anything; if cleanup of
  test temp dirs is wanted later, it lists the exact paths (each must be a `mkdtemp` dir created by these tests),
  shows them, and stops if any guard denies it.
- **Existing app and Companion configs stay unchanged.** M3 reads and writes no Claude, Codex, Cursor or ClaudeGPT
  Companion configuration.
- Synthetic data only: no real AI conversation history is read, parsed or indexed (master plan "History security"; the
  5.7 gate is closed). Adapters pointing at a real app store root are refused in code (Task 3.4).
- Zero new dependencies; no `npm install`; no system-setting changes. No TypeScript compiler is installed → typecheck
  skipped (M2 Part A3 proposes one, gated on Nilay).
- **The daemon stays free of third-party code** (review v6): `--experimental-ffi` lets every module in the process call
  native code, which is acceptable only while the daemon has no third-party dependencies.
- TypeScript style: explicit `.ts` import extensions, `import type` for types, no enums, namespaces or parameter
  properties (Node type stripping). Cross-package imports are relative paths (`../../core/src/…`).
- **launchd (Nilay 2026-11-13: "Do not install the real background daemon or modify launchd yet"):** no `launchctl`
  against the real user domain and no write to the real `~/Library/LaunchAgents` (Task 3.7 Step 9 is a STOP). Tests use
  a temp LaunchAgents dir and a fake user home only.
- **Disk image (Nilay 2026-11-13: "Do not create or mount test disk images without separate approval"):** Task 3.5
  Step 8 is a STOP; until separately approved the real disk-image run is reported as "not run".
- **No deletions.** Hub code in M3 never unlinks or truncates: the stale socket is replaced with `rename(2)`, the stale
  lock does not exist (kernel lock), the spool is never truncated or rotated, uninstall moves the plist to `backups/`.
- The daemon never logs or stores raw command text, prompts, tool output or secrets. The spool already excludes them
  (M2 decision 5) and the ingester stores only an allow-listed projection of the contract keys (D15); records from
  adapters are stored **metadata-only** (`text = NULL`) until M5 (spec §7.2).
- **Typecheck when available:** if M2 Part A3 has landed (`node_modules/.bin/tsc` exists), run
  `node_modules/.bin/tsc --noEmit -p tsconfig.json` before every commit and fix type errors in M3 code first.
- File writes during implementation use the Write/Edit tools. If a guard, hook or permission blocks a command: stop and
  report the exact command and message; never reword, relocate or work around it.
- Every commit: Conventional Commits, explicit paths staged, message ends with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. One commit per task minimum.
- Spec §11: no task claims more than is guaranteed. 3.5's guarantee is "never deletes pinned data to free space; DB
  writes stop at read-only" — measured with an injected free-space source and a real `SQLITE_FULL`
  (`PRAGMA max_page_count`), not a full disk.
- Test-count expectations below are written as "M1 baseline + N new" (M1 baseline = 313 Node tests). If M2 merges
  first, the baseline is M1 + M2's count.

## Decisions (made in this plan; Nilay may overrule)

| # | Decision | Why |
|---|---|---|
| D1 | **Decided 2026-11-13 (recommendation adopted).** Single-instance lock = exclusive SQLite lock (`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE`) on `run/aihubd.lock`; pid file informational | Node has no `flock`; an fcntl lock is released by the kernel on kill -9, so there is no stale-lock takeover race and nothing to delete. Verified: 5 simultaneous starts → exactly one survives; kill -9 → next start succeeds |
| D2 | Socket `run/aihubd.sock` in a 0700 dir, bound under a temp name, `chmod 0600`, then `rename(2)` onto the fixed path; bound **right after the lock, before any component starts** | A stale socket from a crash is replaced atomically, never unlinked; no world-accessible window; `ping`/`status` answer while the DB opens and a backlog drains (`status` shows `{"state":"starting"}` per component not yet started) |
| D3 | RPC = newline-delimited JSON `{"v":1,"id","method","params"}` → `{"v":1,"id","result"}` / `{"v":1,"id","error":{code,message}}`, 1 MiB request cap (one `too-large` error, then the connection closes) | Simple, testable with `nc -U`; M10's MCP server and the CLI reuse `client.ts`. Later methods may add error codes (interfaces Q27) |
| D4 | Schema version = `PRAGMA user_version`; each migration in its own `BEGIN IMMEDIATE` transaction; DB newer than the code → refuse to open; migration 1 frozen by a golden SQL file | Downgrades never silently corrupt; a changed v1 fails the build |
| D5 | **Decided 2026-11-13 (recommendation adopted).** `journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000`, all tables `STRICT` | FULL makes a committed batch survive power loss (NORMAL only survives process crashes) — not testable with kill -9 (page cache survives), stated in 3.6; STRICT catches type bugs |
| D6 | **Decided 2026-11-13 (recommendation adopted).** Extra table `quarantine` (not in the master-plan list) holding offset, length, reason, sha256 and a ≤ 4 KiB sample of each bad spool line | Spec §8: partial lines are "quarantined, counted"; the spool carries no secrets (M2 decision 5), so a sample is safe and helps debugging |
| D7 | Spool offsets are byte offsets keyed by `spool:<file name>` plus the inode; a new inode or a file shorter than the offset → re-read from 0 (dedupe makes it safe) | The hook only appends; replacement is the only other case |
| D8 | Session state from the spool: `SessionEnd` → `ended`, any other event → `active`, applied only when the event is not older than the session's latest activity; reviving an ended session clears `ended_at` (spool and reconciler) | Out-of-order lines must not revive or end a session wrongly; M9.2 refines interruption per app |
| D9 | Reconciler stores adapter records metadata-only (`text = NULL`, nothing in `records_fts`) | No content may be stored before M5 policy/taint/redaction (spec §7.2) |
| D10 | **Two-layer history gate.** (a) `Adapter.mode`: `'normal'` (default) adapters whose root overlaps `~/.claude`, `~/.codex`, `~/.cursor` or `~/Library/Application Support/Cursor` (for both `$HOME` and the account home; inside, equal, parent, or symlink into) are refused at reconciler construction while the 5.7 gate is closed; `'lab-only'` adapters may sit on a real root. (b) For a `'lab-only'` adapter the reconciler opens a session's records only if `sessionMeta().cwd` is a lab cwd (`isLabCwd`: lexically inside `~/Developer/aihub-lab` **and** canonical path inside the lab's canonical path), else the session is skipped unopened and counted (`notLab`); M4 adapters re-check inside `readRecords`. Root checks are case-folded and lexical first (a real store path is recognised before any file-system call); the canonical step resolves the nearest existing ancestor and **fails closed** on any error other than "missing" | Spec §7.5 lab-session exception (master plan 4.1, M6/M7/M9 lab runs) works through the M3 reconciler without M4 rewriting the guard (review I1, interfaces Q25); a `realpath` error can no longer open a real store (I3); APFS case-insensitivity handled (Minor 1); odd `$HOME` handled (Minor 2) |
| D11 | **Degraded mode = worse of quota pressure and volume pressure.** Quota pressure (spec §5: thin ≥ 80 %, pinned-only ≥ 95 % of the snapshot quota) comes from M6 through `quotaUsage()` — 0 in M3. Volume pressure uses **absolute free bytes** on the hub home's volume: thin < 10 GiB, pinned-only < 2 GiB, read-only < 256 MiB or a write failing with ENOSPC/SQLITE_FULL. Hysteresis: quota 2 points, volume 10 %, read-only exits at 2 × 256 MiB | A normal, fairly full dev disk is not degraded (review I2: percent-of-volume would pin a 1 TB disk at 85 % used in `thin` forever). **Defaults approved 2026-11-13** ("use the proposed configurable disk thresholds initially"); configurable via `config/daemon.json` `diskThresholds`, overridden by `AIHUB_DISK_THRESHOLDS` (D20) |
| D12 | launchd label `local.aihub.aihubd`; `KeepAlive {SuccessfulExit:false}`, `RunAtLoad`, `ThrottleInterval 10`, `ProcessType Background`, `Umask 077`, `AIHUB_HOME` and `AIHUB_LAUNCHD=1` set explicitly; under launchd "already running" exits 0 | `local.` avoids implying a domain we do not own; restart on crash, not after a clean stop, and not every 10 s because another instance holds the lock (Minor 4). Repeated failures are bounded by the restart guard (D18) |
| D13 | The daemon's own paths (`run/`, socket, lock, pid, log, spool file, backups) live in `packages/daemon/src/daemon-paths.ts`, not in `packages/core/src/paths.ts` | M2 Part A1 edits `paths.ts`; keeping M3 out of it avoids a merge conflict. After M2 merges, `spoolFile` should come from core (open item O1) |
| D14 | `Adapter.sessionMeta(sessionId)` takes the session id (the master plan writes `sessionMeta()`), and `readRecords` takes a `limit` | Adopted by the interfaces draft (its Q28, closed) |
| D15 | The ingester stores an **allow-listed projection** of the 16 contract keys (inside `session` only `app/sessionId/transcriptPath`, inside `hook` only `pid/durMs`); unknown keys are counted (`unknownKeys` in `status`), never stored | M2 decision 5 is enforced, not trusted: a content-bearing key added later (or by a bug) never reaches the DB (Minor 3) |
| D16 | Logging never throws: a failed append is dropped and counted (`logDropped` in `status`); timer callbacks catch everything | On a real full disk the daemon degrades instead of crash-looping under launchd (review I4) |
| D18 | **Bounded restart policy (Nilay 2026-11-13, overrides the earlier Q7 recommendation).** launchd `ThrottleInterval 10` plus a daemon-side restart guard (`restart-guard.ts`, `run/restarts.json`): every start past the lock records an attempt, a clean stop marks it clean; after **5 unclean exits within 10 min, or 20 within 24 h** (crash, kill -9, start failure; the long horizon bounds slow loops) the next start logs **one** line (`restart guard tripped`), sets `tripped` in the file, and exits successfully (0 under launchd, 4 when run by hand) so `KeepAlive {SuccessfulExit:false}` stops respawning. It stays tripped until `aihubd --reset-restart-guard`. Failures the guard **cannot record** — the lock or `run/restarts.json` cannot be written (full disk, EROFS, damaged run dir) — raise `UncountedStartError` and exit 0 under launchd (5 by hand) after one stderr line; a configuration error (bad `AIHUB_HOME`, socket path too long) also exits 0 under launchd. Crashes print one stderr line (`installCrashHandler`), not a stack trace. `status.restartGuard` shows `{uncleanInWindow, limit, windowMs, uncleanInLongWindow, longLimit, longWindowMs}` | "Prevent repeated daemon crashes from creating endless restart loops or excessive logs." Tested end to end with real kill -9 crashes |
| D19 | **Log size cap (Nilay 2026-11-13).** `logs/aihubd.log` is capped at 10 MiB: one "log size cap reached" line, then every later line is dropped and counted (`logDropped`, `logCapped` in `status`). No rotation, nothing deleted; rotation is decided before M15. `launchd.out.log`/`launchd.err.log` receive one line per start or crash (crash handler: one line, no stack trace), so the restart guard bounds them too | Same ruling; a drop counter instead of rotation keeps the no-deletion rule |
| D20 | **Configurable disk thresholds (Nilay 2026-11-13).** `config/daemon.json` = `{"v": 1, "diskThresholds": {…}}` (any subset of the `DiskThresholds` keys; strict: unknown keys or non-positive values refuse the start), overridden as a whole by `AIHUB_DISK_THRESHOLDS`; defaults as D11 | "Use the proposed configurable disk thresholds initially." |
| D21 | **Installed-copy architecture (Nilay 2026-11-13: "Keep the installed-copy architecture for the daemon").** `aihub daemon install` copies `packages/{core,daemon}/src` (`.ts` only, no tests, no vendored Companion tree) into `<hub home>/app/<16-hex content hash>/` (staging dir + rename) and the plist runs `<app>/packages/daemon/src/main.ts` with the `node` that ran the install. Same sources → same directory (idempotent); new sources → a new directory (the old one is kept, never deleted) | Moving, editing or cleaning up the repo checkout or a worktree never changes or breaks the running daemon |
| D22 | **Component RPC registration (m3-interfaces v4, for M6+).** `DaemonComponent.rpc?: Record<string, RpcHandler>`; every method is named `<component name>.<verb>` (component names `^[a-z][a-z0-9-]*$`, verbs `^[a-z][a-zA-Z0-9-]*$`); registered as soon as the factory returns, answering `unavailable` until that component's `start()` has finished; a bad name, a duplicate method or a duplicate component name is a start failure (counted by the restart guard). `ping` and `status` stay reserved (a namespaced name contains a dot, so it can never shadow them) | Requested by the M6 planner (snapshot methods); agreed with the coordinator 2026-11-13 |
| D23 | **`events` is append-only with a stable cursor.** v1 `events` = `seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, …`; triggers `events_no_update` / `events_no_delete` abort every UPDATE and DELETE, and `PRAGMA recursive_triggers = ON` (set by `openDb`) makes an `INSERT OR REPLACE` conflict fire the DELETE trigger too. Dedupe stays `INSERT OR IGNORE` on the unique `id`. Consumers read `WHERE seq > ? ORDER BY seq` and keep their cursor in `ingest_offsets` (M6: key `snapshots:events`) | An implicit rowid may be renumbered by VACUUM and a deleted maximum rowid can be reused; AUTOINCREMENT never reuses or renumbers. Changing v1 now (M3 not implemented yet) is cheaper than a migration after M6 starts (coordinator 2026-11-13) |
| D24 | **Migration-append rule.** A released migration is never edited; a later milestone appends `{version: previous + 1, sql}` (the next free number when it is implemented, recorded in its contract), adds `test/fixtures/schema-v<N>.sql` as its golden and a migrate-up test from the previous golden. A test enforces versions 1, 2, 3, … without gaps, each with a golden file | Several milestones (M4, M5, M6) may add migrations; numbering is decided at implementation time, not in plans |
| D25 | **RPC caller identity (m3-interfaces v6; M10 security re-review finding 2).** Every handler is called as `handler(params, ctx)`. `ctx` = `{peer, connectionId}`, built once per connection at accept and frozen. `peer` = `{uid, gid, groups, pid, pidversion, auditToken, identity}` comes from the kernel (v7, review G2): `getsockopt(SOL_LOCAL, LOCAL_PEERTOKEN)` returns the `audit_token_t` the kernel **snapshotted at connect** (euid `val[1]`, egid `val[2]`, pid `val[5]`, pidversion `val[7]`); `LOCAL_PEERCRED` (uid and groups; `gid` = `groups[0]`) and `LOCAL_PEERPID` must agree with it (uid = token euid, pid = token pid), else `null`. `identity = "<pid>@v<pidversion>"`: pidversion is the kernel's per-process generation, so a process that reuses the pid has a different identity — no accept-time lookup, no race. Every getsockopt result length is checked (review G3). The raw `auditToken` is exposed for M10 (code-signing checks by audit token). The request is never read for any of this: only `v`, `id`, `method` and `params` are read. Built-in `whoami` returns the caller's own `ctx`. **`peer: null` means unauthenticated** (v7, review G1): component methods reject it with `unauthenticated`; only the read-only built-ins answer it. A startup self-test (`requirePeerIdentity`, set by `main.ts`) calls `whoami` on the daemon's own socket and requires its own pid and uid back, else the start is refused (`IdentityUnavailableError`, a configuration error: exit 1 by hand, 0 under launchd). Connections that later arrive without an identity are counted in `status.peerCredentials = {reader, selfTest, anonymousConnections}` and logged once. Node has no API for these calls, so they go through the built-in `node:ffi` (no new dependency), which needs `--experimental-ffi`. **Fail closed:** `aihubd` refuses to start without it (exit 1 by hand, 0 under launchd, one stderr line). The plist and every spawn in the tests pass `DAEMON_NODE_FLAGS` | Without caller identity no later milestone (M10 policy, per-app provider rules) can trust who is asking. Alternatives considered: `lsof` (slow, racy) and a compiled Swift helper per connection given the socket fd (stable APIs, but a spawn per connection and a build step in M3). The experimental-API risk is R11 / Q9. Review (v6): "Keep `node:ffi` for M3, conditional on G1" — G1 is done |
| D17 | Ingest runs in passes of ≤ 2000 lines, continuing on the next event-loop turn (`setImmediate`) while a backlog remains; the first pass and the first reconcile tick are not awaited by `start()` | A large backlog (downtime, inode reset, unrotated spool) never blocks `ping`/`status` past the client's 2 s timeout (review I7). Measured: first ping 157–181 ms after spawn, max status latency 140 ms during a 100 k-line backlog |

## Dependencies

None new. Runtime: Node built-ins only (`node:sqlite`, `node:net`, `node:fs`, `node:os`, `node:crypto`, `node:zlib`,
`node:child_process`, `node:ffi`). `node:ffi` (v6) is built into Node 26.7.0 but experimental: it needs
`--experimental-ffi`, and `--disable-warning=ExperimentalWarning` keeps its warning off stderr (checked 2026-11-13). Its
definition format is `{ arguments: [...], return: '...' }`. `node:sqlite` is available in Node 26.7.0 without a flag and without a warning; SQLite version
3.53.4; FTS5 compiled in (checked 2026-11-13: `new DatabaseSync(':memory:').exec('create virtual table t using fts5(a)')`).
System tool used read-only in one test: `/usr/bin/plutil -lint` (skipped if absent).

## Approval gates (Nilay's explicit go needed at that moment)

| Gate | Where | Until approved |
|---|---|---|
| Implement M3 at all | whole plan | plan only |
| Real APFS disk-image run for 3.5 — **STOP: Nilay 2026-11-13, "do not create or mount test disk images without separate approval"** (`hdiutil create`, attach, fill, run `aihubd` with `AIHUB_HOME` on it and the `AIHUB_DISK_THRESHOLDS` test override) | Task 3.5 Step 8 | "not run, needs Nilay's approval" in the M3 report |
| **STOP (Nilay 2026-11-13: "do not install the real background daemon or modify launchd yet").** `aihub daemon install --approve` into the real `~/Library/LaunchAgents` (writes the plist and runs `launchctl bootstrap gui/<uid>`) and any `uninstall --approve` there (`launchctl bootout`) | Task 3.7 Step 9 | **STOP** — not run; tests use temp dirs and a fake home only |
| Merging the M3 branch to `main` | after independent review | not merged |

## File Structure

```
packages/daemon/src/
  daemon-paths.ts     # run dir, socket (≤ 103 bytes), lock, pid, log, spool file, backups — under the hub home
  log.ts              # structured NDJSON logger (sync append, 0600, never throws, 10 MiB cap + drop counter)
  lock.ts             # single-instance lock (exclusive SQLite lock) + pid file
  peercred.ts         # unix-socket peer credentials via node:ffi (LOCAL_PEERCRED, LOCAL_PEERPID, proc start time)
  rpc.ts              # NDJSON RPC protocol, per-connection ctx, request handling, 0600 socket listener (rename into place)
  client.ts           # rpcCall(socket, method, params, timeout)
  restart-guard.ts    # bounded restart policy: attempts in run/restarts.json, trip after 5 unclean exits / 10 min
  daemon.ts           # lifecycle: lock → restart guard → socket → components; ping/status; stop in reverse
  main.ts             # `aihubd` entry point (exit 0 / 1 / 3)
  schema.ts           # MIGRATIONS (v1 SQL), SCHEMA_VERSION
  db.ts               # openDb (WAL, FULL, FK, busy timeout), migrate, tx (safe rollback), schemaSql
  spool-record.ts     # M2 spool record v1 validation + allow-listed projection
  ingest.ts           # ingestSpool: CRC verify, quarantine, dedupe, transactional offsets, capped passes
  ingest-service.ts   # periodic ingest component (drains backlogs in yielding passes)
  canonical.ts        # canonicalPath (nearest existing ancestor, fail closed), case-folded isInside
  adapter.ts          # Adapter interface (+ mode), store-root guard, isLabCwd, StubAdapter
  reconciler.ts       # reconciler component (30 s + on start), lab-only session check, idle/interrupted marking
  disk.ts             # free-space source, quota+volume nextMode, disk monitor, configurable thresholds
  services.ts         # hubComponents(): db → disk → ingest → reconciler
  launchd.ts          # plist render, installed copy under <hub>/app, approval-gated install/uninstall logic
packages/daemon/test/
  helpers.ts  spool-fixtures.ts  crash-worker.ts  fixtures/schema-v1.sql
  rpc.test.ts daemon.test.ts log.test.ts restart-guard.test.ts peercred.test.ts db.test.ts ingest.test.ts daemon-ingest.test.ts reconciler.test.ts
  disk.test.ts crash.test.ts launchd.test.ts
packages/cli/src/main.ts            # `aihub daemon install|uninstall [--approve] [--launch-agents-dir DIR]`
packages/cli/test/daemon-cli.test.ts
```

No existing file is modified. `scripts/check.sh` already discovers every `*.test.ts` under `packages/`.

---

### Task 3.1: `aihubd` process, unix-socket RPC, structured logs, single-instance lock, restart guard

**Files:**
- Create: `packages/daemon/src/daemon-paths.ts`, `log.ts`, `lock.ts`, `peercred.ts`, `rpc.ts`, `client.ts`, `restart-guard.ts`, `daemon.ts`, `main.ts`
- Test: `packages/daemon/test/helpers.ts`, `rpc.test.ts`, `daemon.test.ts`, `log.test.ts` (first version; Task 3.3 adds one test), `restart-guard.test.ts`, `peercred.test.ts`

**Interfaces:**
- Consumes: `hubHome(env)`, `hubPaths(home)`, `HubPaths` from `packages/core/src/paths.ts`.
- Produces:
  - `daemonPaths(home: string): DaemonPaths` — `HubPaths` plus `run`, `socket` (`<home>/run/aihubd.sock`), `lockFile`,
    `pidFile`, `restartsFile` (`<home>/run/restarts.json`), `logFile` (`<home>/logs/aihubd.log`), `spoolFile`
    (`<home>/spool/events.ndjson`), `backups`, `app` (`<home>/app`), `configFile` (`<home>/config/daemon.json`); throws
    if the socket path exceeds `MAX_SOCKET_PATH_BYTES = 103`.
  - `createLogger(file, now?, maxBytes = DEFAULT_LOG_MAX_BYTES /* 10 MiB */): Logger` with `log(level, msg, fields?)`
    (never throws), `dropped(): number`, `capped(): boolean`; `nullLogger`.
  - `guardStart(file, now, pid, policy?, reset?): GuardDecision` (`{allowed, uncleanInWindow, uncleanInLongWindow,
    newlyTripped?}`), `markCleanStop(file, pid)`, `readRestartState(file)`, `DEFAULT_RESTART_POLICY = {limit: 5,
    windowMs: 600000, longLimit: 20, longWindowMs: 86400000}`, `CrashLoopError`, `UncountedStartError`,
    `installCrashHandler(write?, exit?)`.
  - `acquireLock(lockFile, pidFile, runDir): DaemonLock` (throws `AlreadyRunningError`).
  - `PeerCred {uid, gid, groups, pid, pidversion, auditToken, identity}` (identity `"<pid>@v<pidversion>"` from the
    connect-time audit token), `readSockopt(getsockopt, fd, option, size)` (length-checked), `type PeerReader = (fd) => PeerCred | null`,
    `loadPeerReader(): PeerReader | null` (null without `--experimental-ffi` or off macOS), `DAEMON_NODE_FLAGS`
    (`['--experimental-ffi', '--disable-warning=ExperimentalWarning']`).
  - `RpcContext {peer: Readonly<PeerCred> | null, connectionId}` (frozen), `type RpcHandler = (params, ctx) => unknown`,
    `NO_PEER_CONTEXT`, `contextFor(socket, reader)`; `handleLine(line, handlers, ctx?): Promise<string>`,
    `listenRpc(socketPath, runDir, handlers, reader?): Promise<Server>`, `RpcError(code, message)`, `RPC_VERSION = 1`,
    `MAX_REQUEST_BYTES`.
  - `rpcCall(socketPath, method, params?, timeoutMs?): Promise<unknown>` (rejects with `RpcCallError{code}`; codes
    include `timeout`, `bad-reply`, errno names).
  - `startDaemon({home, now?, components?, restartPolicy?, resetRestartGuard?, logMaxBytes?, peerReader?}): Promise<DaemonHandle>`
    (built-in methods `ping`, `status`, `whoami`; `status.peerCredentials = {reader, selfTest, anonymousConnections}`;
    option `requirePeerIdentity` runs the startup self-test; `IdentityUnavailableError`; component methods reject
    `peer: null` with the new error code `unauthenticated`)
    (throws `AlreadyRunningError` or `CrashLoopError`); `DaemonComponent {name, start, stop, status, rpc?}`;
    `registerComponentRpc(components, handlers, isStarted)` (D22);
    `DaemonContext {paths, log, now}`; `DAEMON_VERSION`. `status` = `{version, pid, state: starting|running|stopping,
    startedAt, uptimeMs, home, logDropped, logCapped, restartGuard: {uncleanInWindow, limit, windowMs}, components}`.
  - `aihubd [--reset-restart-guard]` = `node packages/daemon/src/main.ts`; exit 0 after SIGTERM/SIGINT, 3 if already
    running, 4 if the restart guard is tripped, 5 if a start failure could not be recorded by the guard, 1 on other
    start failures and crashes; under launchd (`AIHUB_LAUNCHD=1`) already-running, guard-tripped, uncounted start
    failures and configuration errors exit 0, each after one stderr line.
  - Test helpers: `tempHome()`, `spawnDaemon(home, env?, args?)`, `waitForPing(socket)`, `waitFor(cond)`, `MAIN`.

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
import { connect, createServer } from 'node:net';
import { handleLine, listenRpc, MAX_REQUEST_BYTES, RpcError } from '../src/rpc.ts';
import { rpcCall, RpcCallError } from '../src/client.ts';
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

test('a too-large request (1 MiB + 10, 2 MiB, 8 MiB in one write) gets exactly one too-large reply, no EPIPE; later bytes are ignored', async () => {
  const run = join(tempHome(), 'run');
  const sock = join(run, 'aihubd.sock');
  const server = await listenRpc(sock, run, handlers);
  try {
    for (const size of [MAX_REQUEST_BYTES + 10, 2 * 1024 * 1024, 8 * 1024 * 1024]) {
      const { out, err } = await new Promise<{ out: string; err: string | null }>((resolve) => {
        const c = connect(sock);
        let out = '';
        let err: string | null = null;
        c.setEncoding('utf8');
        c.on('data', (d: string) => { out += d; });
        c.on('error', (e: NodeJS.ErrnoException) => { err = e.code ?? e.message; });
        c.on('close', () => resolve({ out, err }));
        c.write('x'.repeat(size) + '\n{"v":1,"id":2,"method":"echo"}\n', () => c.end());
      });
      assert.equal(err, null, `${size} bytes: client saw ${err}`);
      const lines = out.trim().split('\n');
      assert.equal(lines.length, 1, `${size} bytes: exactly one reply`);
      assert.equal(JSON.parse(lines[0]).error.code, 'too-large', `${size} bytes`);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('client: a reply that is not JSON rejects with bad-reply instead of throwing', async () => {
  const sock = join(tempHome(), 'bad.sock');
  const server = createServer((c) => c.on('data', () => c.end('not json\n')));
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    await assert.rejects(rpcCall(sock, 'ping'), (e: unknown) => e instanceof RpcCallError && e.code === 'bad-reply');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
```

- [ ] **Step 3: Write the failing daemon tests** (start twice → second exits 3; socket 0600; kill -9 recovery; five
racing starts; restart guard trips after 5 real kill -9 crashes with one log line and recovers with
`--reset-restart-guard`; configuration error exits 0 under launchd; component RPC `<name>.<verb>` methods are
`unavailable` before start and served after; bad names fail registration and count as an unclean start; a `run`
path that is a file, and an unwritable `restarts.json`, each exit 0 under launchd on six consecutive starts with one
stderr line each — the start failures the guard cannot record)

**File: `packages/daemon/test/daemon.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { daemonPaths, MAX_SOCKET_PATH_BYTES } from '../src/daemon-paths.ts';
import { registerComponentRpc, startDaemon } from '../src/daemon.ts';
import type { DaemonComponent } from '../src/daemon.ts';
import { RpcCallError } from '../src/client.ts';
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

test('restart guard: 5 kill -9 crashes in the window → next start under launchd exits 0 with ONE log line and stays down; reset recovers; clean stops never count', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  for (let i = 0; i < 3; i++) {                            // clean stops do not count
    const d = spawnDaemon(home);
    await waitForPing(p.socket);
    d.child.kill('SIGTERM');
    assert.equal(await d.exited, 0);
  }
  for (let i = 0; i < 5; i++) {                            // five crashes
    const d = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
    await waitForPing(p.socket);
    d.child.kill('SIGKILL');
    await d.exited;
  }
  const tripped = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
  assert.equal(await tripped.exited, 0, 'exits successfully so launchd KeepAlive {SuccessfulExit:false} stops respawning');
  assert.match(tripped.stderr(), /restart guard tripped/);
  const again = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
  assert.equal(await again.exited, 0);
  const manual = spawnDaemon(home);
  assert.equal(await manual.exited, 4, 'a manual start reports the tripped guard with exit 4');
  const logLines = readFileSync(p.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logLines.filter((l) => /restart guard tripped/.test(l.msg)).length, 1, 'exactly one log line however often it is started');
  assert.ok(JSON.parse(readFileSync(p.restartsFile, 'utf8')).tripped, 'status flag in run/restarts.json');

  const fixed = spawnDaemon(home, {}, ['--reset-restart-guard']);
  try {
    await waitForPing(p.socket);
    const st = await rpcCall(p.socket, 'status') as { restartGuard: Record<string, number> };
    assert.deepEqual(st.restartGuard, { uncleanInWindow: 0, limit: 5, windowMs: 600_000, uncleanInLongWindow: 0, longLimit: 20, longWindowMs: 86_400_000 });
  } finally {
    fixed.child.kill('SIGTERM');
  }
  assert.equal(await fixed.exited, 0);
});

test('a configuration error under launchd exits 0 (no respawn loop); without launchd it exits 1', async () => {
  const longHome = '/' + 'x'.repeat(120);
  const a = spawnDaemon(longHome, { AIHUB_LAUNCHD: '1' });
  assert.equal(await a.exited, 0);
  assert.match(a.stderr(), /configuration error/);
  const b = spawnDaemon(longHome);
  assert.equal(await b.exited, 1);
});

const fake = (name: string, rpc: DaemonComponent['rpc'], start: () => Promise<void> = async () => {}): DaemonComponent =>
  ({ name, start, stop() {}, status: () => ({}), rpc });

test('component RPC: `<name>.<verb>` methods are served after start, `unavailable` before, `unknown-method` otherwise', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const home = tempHome();
  const p = daemonPaths(home);
  const fakePeer = { uid: 501, gid: 20, groups: [20], pid: 1234, pidversion: 1, auditToken: [0, 501, 20, 501, 20, 1234, 0, 1], identity: '1234@v1' };
  const starting = startDaemon({ home, peerReader: () => fakePeer, components: () => [fake('demo', { 'demo.echo': (x) => ({ echo: x }) }, () => gate)] });
  await waitForPing(p.socket);
  await assert.rejects(rpcCall(p.socket, 'demo.echo', { a: 1 }), (e: unknown) => e instanceof RpcCallError && e.code === 'unavailable');
  await assert.rejects(rpcCall(p.socket, 'demo.nope'), (e: unknown) => e instanceof RpcCallError && e.code === 'unknown-method');
  release();
  const d = await starting;
  try {
    assert.deepEqual(await rpcCall(p.socket, 'demo.echo', { a: 1 }), { echo: { a: 1 } });
    assert.equal(((await rpcCall(p.socket, 'ping')) as { pong: boolean }).pong, true, 'reserved methods still work');
  } finally {
    await d.stop();
  }
});

test('component RPC names are validated: missing or wrong namespace, bad verb, duplicate method or component → registration fails', () => {
  const reg = (cs: DaemonComponent[]) => registerComponentRpc(cs, { ping: () => 1, status: () => 2 }, () => true);
  const h = () => 1;
  assert.throws(() => reg([fake('demo', { echo: h })]), /must be named demo\.<verb>/);
  assert.throws(() => reg([fake('demo', { 'other.echo': h })]), /must be named demo\.<verb>/);
  assert.throws(() => reg([fake('demo', { 'demo.': h })]), /must be named/);
  assert.throws(() => reg([fake('demo', { 'demo.a.b': h })]), /must be named/);
  assert.throws(() => reg([fake('Demo', {})]), /component name/);
  assert.throws(() => reg([fake('demo', {}), fake('demo', {})]), /duplicate component name/);
  assert.throws(() => registerComponentRpc([fake('demo', { 'demo.x': h })], { 'demo.x': h }, () => true), /already registered/);
  assert.doesNotThrow(() => reg([fake('snapshots', { 'snapshots.create': h, 'snapshots.list': h }), fake('disk', {})]));
});

test('a bad component RPC name is a start failure (counted by the restart guard), not a silent skip', async () => {
  const home = tempHome();
  await assert.rejects(startDaemon({ home, components: () => [fake('demo', { echo: () => 1 })] }), /must be named demo\.<verb>/);
  const st = JSON.parse(readFileSync(daemonPaths(home).restartsFile, 'utf8')) as { attempts: { clean: boolean }[] };
  assert.deepEqual(st.attempts.map((a) => a.clean), [false]);
});

test('A1: a start failure the guard cannot record (run dir is a file) exits 0 under launchd every time, one stderr line each; exit 5 by hand', async () => {
  const home = tempHome();
  writeFileSync(join(home, 'run'), 'not a directory');            // acquireLock cannot create run/
  const codes: (number | null)[] = [];
  for (let i = 0; i < 6; i++) {
    const d = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
    codes.push(await d.exited);
    assert.equal(d.stderr().trim().split('\n').length, 1, d.stderr());
    assert.match(d.stderr(), /could not be counted/);
  }
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0], 'launchd never respawns it');
  const manual = spawnDaemon(home);
  assert.equal(await manual.exited, 5);
});

test('A1: an unwritable restarts.json (the guard cannot record the attempt) exits 0 under launchd every time; exit 5 by hand', async () => {
  const home = tempHome();
  mkdirSync(join(home, 'run', 'restarts.json'), { recursive: true });   // rename onto a directory fails (EISDIR)
  const codes: (number | null)[] = [];
  for (let i = 0; i < 6; i++) {
    const d = spawnDaemon(home, { AIHUB_LAUNCHD: '1' });
    codes.push(await d.exited);
    assert.equal(d.stderr().trim().split('\n').length, 1, d.stderr());
  }
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
  const manual = spawnDaemon(home);
  assert.equal(await manual.exited, 5);
  const p = daemonPaths(home);
  const log = readFileSync(p.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.every((l) => /restart guard state cannot be written/.test(l.msg)), 'only the one explanatory line per attempt, no stack traces');
});
```

- [ ] **Step 4: Write the failing logger tests (incl. the size cap), restart-guard tests and caller-identity tests**
(the identity tests use real connections: a handler sees this test process's and two child processes' uid, pid and
audit-token identity `pid@v<pidversion>`, and the two children never share an identity; `ctx`/`peer` in a request, at
the top level or in `params`, change nothing; a handler cannot change the frozen `ctx`; `aihubd` without the flags
refuses to start; G1: a reader that identifies nobody or the wrong process fails the self-test and the start (counted);
identity lost at runtime shows in `status`, is logged once, and component calls get `unauthenticated`; G3: truncated
getsockopt results are rejected)

**File: `packages/daemon/test/log.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '../src/log.ts';
import { tempHome } from './helpers.ts';

test('logger writes one JSON object per line with level, msg, pid and fields', () => {
  const file = join(tempHome(), 'logs', 'aihubd.log');
  const log = createLogger(file, () => 0);
  log.log('info', 'hello', { n: 1 });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { at: '1970-01-01T00:00:00.000Z', level: 'info', msg: 'hello', pid: process.pid, n: 1 });
  assert.equal(log.dropped(), 0);
});

test('an unwritable log never throws: the line is dropped and counted (stand-in for ENOSPC)', () => {
  const dir = join(tempHome(), 'logs', 'aihubd.log');
  mkdirSync(dir, { recursive: true });               // the log path is a directory → EISDIR on every append
  const log = createLogger(dir);
  assert.doesNotThrow(() => log.log('error', 'disk mode', { to: 'read-only' }));
  assert.equal(log.dropped(), 1);
});

test('size cap: past maxBytes one "cap reached" line is written, then lines are dropped and counted; a new logger on a full file stays capped', () => {
  const file = join(tempHome(), 'logs', 'aihubd.log');
  const log = createLogger(file, () => 0, 2000);
  for (let i = 0; i < 200; i++) log.log('info', 'ingest', { inserted: i });
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => /cap reached/.test(l.msg)).length, 1);
  assert.ok(statSync(file).size <= 2000 + 200, `file is ${statSync(file).size} bytes`);
  assert.equal(log.capped(), true);
  assert.equal(log.dropped() + lines.length - 1, 200, 'every line is either written or counted');
  const again = createLogger(file, () => 0, 2000);
  again.log('info', 'started', {});
  assert.equal(again.capped(), true);
  assert.equal(again.dropped(), 1);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, lines.length, 'nothing more written');
});
```

**File: `packages/daemon/test/restart-guard.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { guardStart, markCleanStop, readRestartState } from '../src/restart-guard.ts';
import { tempHome } from './helpers.ts';

const policy = { limit: 3, windowMs: 1000, longLimit: 1000, longWindowMs: 1000 };
const file = () => join(tempHome(), 'restarts.json');

test('clean stops never count; unclean attempts inside the window trip the guard at the limit', () => {
  const f = file();
  for (let i = 0; i < 10; i++) {
    assert.equal(guardStart(f, 100 + i, 1000 + i, policy).allowed, true);
    markCleanStop(f, 1000 + i);
  }
  assert.deepEqual([1, 2, 3].map((i) => guardStart(f, 200 + i, 2000 + i, policy).allowed), [true, true, true]);   // 3 crashes
  const d = guardStart(f, 300, 3000, policy);
  assert.deepEqual(d, { allowed: false, uncleanInWindow: 3, uncleanInLongWindow: 3, newlyTripped: true });
  assert.equal(readRestartState(f).tripped?.unclean, 3);
});

test('a tripped guard stays tripped (no new trip, no new attempt) until reset, even after the window', () => {
  const f = file();
  for (let i = 0; i < 3; i++) guardStart(f, i, i + 1, policy);
  assert.equal(guardStart(f, 10, 99, policy).allowed, false);
  const later = guardStart(f, 10_000, 100, policy);
  assert.deepEqual(later, { allowed: false, uncleanInWindow: 0, uncleanInLongWindow: 0, newlyTripped: false });
  const before = readFileSync(f, 'utf8');
  guardStart(f, 10_001, 101, policy);
  assert.equal(readFileSync(f, 'utf8'), before, 'refusals while tripped write nothing');
  assert.equal(guardStart(f, 10_002, 102, policy, true).allowed, true, 'reset clears the history');
  assert.equal(readRestartState(f).tripped, null);
});

test('unclean attempts older than the window do not count', () => {
  const f = file();
  guardStart(f, 0, 1, policy);
  guardStart(f, 1, 2, policy);
  guardStart(f, 2, 3, policy);
  assert.equal(guardStart(f, 5000, 4, policy).allowed, true);
});

test('a corrupt state file is treated as empty (it must not block the daemon forever)', () => {
  const f = file();
  writeFileSync(f, '{not json');
  assert.equal(guardStart(f, 1, 1, policy).allowed, true);
  assert.equal(readRestartState(f).attempts.length, 1);
});

test('markCleanStop marks only the latest attempt of that pid and never throws', () => {
  const f = file();
  guardStart(f, 1, 7, policy);
  guardStart(f, 2, 7, policy);
  markCleanStop(f, 7);
  assert.deepEqual(readRestartState(f).attempts.map((a) => a.clean), [false, true]);
  assert.doesNotThrow(() => markCleanStop(join(tempHome(), 'missing-dir', 'x.json'), 1));
});

test('slow crash loops are bounded too: unclean exits spaced beyond the short window trip the long horizon', () => {
  const f = file();
  const slow = { limit: 5, windowMs: 1000, longLimit: 4, longWindowMs: 100_000 };
  const allowed = [0, 1, 2, 3].map((i) => guardStart(f, i * 3000, 10 + i, slow).allowed);   // one crash every 3 s, short window 1 s
  assert.deepEqual(allowed, [true, true, true, true]);
  const d = guardStart(f, 12_000, 99, slow);
  assert.deepEqual(d, { allowed: false, uncleanInWindow: 0, uncleanInLongWindow: 4, newlyTripped: true });
});

test('the attempts list stays bounded (clean restarts cannot grow the file without limit)', () => {
  const f = file();
  for (let i = 0; i < 500; i++) { guardStart(f, i, 10_000 + i); markCleanStop(f, 10_000 + i); }
  assert.ok(readRestartState(f).attempts.length <= 201);
});

test('installCrashHandler: an uncaught exception or rejection writes ONE stderr line (no stack trace) and exits 1', () => {
  const mod = fileURLToPath(new URL('../src/restart-guard.ts', import.meta.url));
  for (const body of ["setTimeout(() => { throw new Error('boom\\nsecond line'); }, 0);", "Promise.reject(new Error('nope'));"]) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { installCrashHandler } from ${JSON.stringify(mod)}; installCrashHandler(); ${body}`], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    const lines = r.stderr.trim().split('\n');
    assert.equal(lines.length, 1, r.stderr);
    assert.match(lines[0], /^aihubd: crashed \((uncaught exception|unhandled rejection)\): (boom|nope)$/);
  }
});
```

**File: `packages/daemon/test/peercred.test.ts`**

```ts
// v6: every RPC handler gets `ctx` with the caller's kernel-reported credentials; a request cannot supply or change it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { rpcCall } from '../src/client.ts';
import { daemonPaths } from '../src/daemon-paths.ts';
import { IdentityUnavailableError, startDaemon } from '../src/daemon.ts';
import type { DaemonComponent } from '../src/daemon.ts';
import { DAEMON_NODE_FLAGS, loadPeerReader, readSockopt } from '../src/peercred.ts';
import type { PeerCred } from '../src/peercred.ts';
import { handleLine } from '../src/rpc.ts';
import type { RpcContext } from '../src/rpc.ts';
import { readFileSync } from 'node:fs';
import { MAIN, spawnDaemon, tempHome, waitForPing } from './helpers.ts';

type Who = { peer: PeerCred | null; connectionId: number };
const CLIENT = fileURLToPath(new URL('../src/client.ts', import.meta.url));

/** Send several raw request lines on ONE connection; resolve with the parsed replies. */
function rawCalls(socket: string, lines: string[]): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const c = connect(socket);
    let buf = '';
    c.setEncoding('utf8');
    c.on('connect', () => c.write(lines.map((l) => l + '\n').join('')));
    c.on('data', (d: string) => {
      buf += d;
      const got = buf.split('\n').filter((l) => l !== '');
      if (got.length === lines.length) { c.end(); resolve(got.map((l) => JSON.parse(l))); }
    });
    c.on('error', reject);
  });
}

test('handleLine passes the server-built ctx; request fields named ctx/peer are ignored', async () => {
  const ctx: RpcContext = Object.freeze({ peer: null, connectionId: 7 });
  const seen: RpcContext[] = [];
  const handlers = { echo: (_p: Record<string, unknown>, c: RpcContext) => { seen.push(c); return { ok: true }; } };
  await handleLine(JSON.stringify({ v: 1, id: 1, method: 'echo', ctx: { peer: { uid: 0 } }, peer: { uid: 0 }, params: { ctx: { peer: { uid: 0 } } } }), handlers, ctx);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], ctx, 'the very same frozen object, not a merge with request data');
});

test('loadPeerReader is available exactly when node runs with --experimental-ffi (fail closed otherwise)', () => {
  const hasFfi = process.getBuiltinModule('node:ffi') !== undefined;
  assert.equal(loadPeerReader() !== null, hasFfi && process.platform === 'darwin');
  const withFlags = spawnSync(process.execPath, [...DAEMON_NODE_FLAGS, '--input-type=module', '-e',
    `import { loadPeerReader } from ${JSON.stringify(fileURLToPath(new URL('../src/peercred.ts', import.meta.url)))}; console.log(loadPeerReader() !== null);`], { encoding: 'utf8' });
  assert.equal(withFlags.stdout.trim(), String(process.platform === 'darwin'), withFlags.stderr);
  assert.equal(withFlags.stderr, '', 'no ExperimentalWarning on stderr with the daemon flags');
});

test('aihubd started without the flags refuses to start: exit 1 by hand, exit 0 under launchd (no respawn)', async () => {
  for (const [env, code] of [[{}, 1], [{ AIHUB_LAUNCHD: '1' }, 0]] as const) {
    const r = spawnSync(process.execPath, [MAIN], { env: { ...process.env, AIHUB_HOME: tempHome(), ...env }, encoding: 'utf8' });
    assert.equal(r.status, code);
    assert.match(r.stderr, /peer credentials unavailable; run node with --experimental-ffi/);
    assert.equal(r.stderr.trim().split('\n').length, 1);
  }
});

test('real connection: whoami reports this test process (uid, gid, pid) with the connect-time audit-token identity pid@v<pidversion>', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const d = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    const a = await rpcCall(p.socket, 'whoami') as Who;
    const b = await rpcCall(p.socket, 'whoami') as Who;
    assert.ok(a.peer, 'peer credentials present');
    assert.equal(a.peer!.uid, process.getuid!());
    assert.equal(a.peer!.gid, process.getgid!());
    assert.equal(a.peer!.pid, process.pid);
    assert.ok(a.peer!.pidversion > 0);
    assert.equal(a.peer!.identity, `${process.pid}@v${a.peer!.pidversion}`);
    assert.equal(a.peer!.auditToken.length, 8);
    assert.equal(a.peer!.auditToken[5], process.pid, 'audit token pid');
    assert.equal(a.peer!.auditToken[1], process.getuid!(), 'audit token euid');
    assert.equal(a.peer!.auditToken[7], a.peer!.pidversion);
    assert.equal(b.peer!.identity, a.peer!.identity, 'same process → same identity');
    assert.notEqual(b.connectionId, a.connectionId, 'each connection gets its own id');
    const st = await rpcCall(p.socket, 'status') as { peerCredentials: unknown };
    assert.deepEqual(st.peerCredentials, { reader: true, selfTest: 'ok', anonymousConnections: 0 }, 'self-test passed at start; the self-test connection is not counted');
  } finally {
    d.child.kill('SIGTERM');
  }
  assert.equal(await d.exited, 0);
});

test('real connection from other processes: ctx names each process; two processes never share an identity', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const d = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    const ask = async () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e',
        `import { rpcCall } from ${JSON.stringify(CLIENT)}; const w = await rpcCall(${JSON.stringify(p.socket)}, 'whoami'); console.log(JSON.stringify({ me: process.pid, w }));`],
        { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout!.on('data', (x) => { out += x; });
      await new Promise((r) => child.on('exit', r));
      return JSON.parse(out) as { me: number; w: Who };
    };
    const one = await ask();
    const two = await ask();
    for (const { me, w } of [one, two]) {
      assert.equal(w.peer!.pid, me);
      assert.notEqual(w.peer!.pid, process.pid);
      assert.equal(w.peer!.uid, process.getuid!());
      assert.equal(w.peer!.identity, `${me}@v${w.peer!.pidversion}`);
    }
    assert.notEqual(one.w.peer!.identity, two.w.peer!.identity);
  } finally {
    d.child.kill('SIGTERM');
  }
  assert.equal(await d.exited, 0);
});

test('a client cannot supply or override ctx: ctx/peer in the request (top level or params) change nothing', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  const d = spawnDaemon(home);
  try {
    await waitForPing(p.socket);
    const fake = { uid: 0, gid: 0, groups: [0], pid: 1, startSec: 0, startUsec: 0, identity: '1@0.0' };
    const replies = await rawCalls(p.socket, [
      JSON.stringify({ v: 1, id: 1, method: 'whoami' }),
      JSON.stringify({ v: 1, id: 2, method: 'whoami', ctx: { peer: fake, connectionId: 999 }, peer: fake }),
      JSON.stringify({ v: 1, id: 3, method: 'whoami', params: { ctx: { peer: fake }, peer: fake } }),
    ]);
    const [plain, top, inParams] = replies.map((r) => (r as { result: Who }).result);
    assert.equal(plain.peer!.pid, process.pid);
    assert.deepEqual(top, plain, 'top-level ctx/peer ignored');
    assert.deepEqual(inParams, plain, 'ctx/peer inside params ignored');
    assert.notEqual(plain.connectionId, 999);
  } finally {
    d.child.kill('SIGTERM');
  }
  assert.equal(await d.exited, 0);
});

test('component handlers get the same ctx, frozen: a handler cannot rewrite the caller identity for later calls', async () => {
  const fakePeer: PeerCred = { uid: 4242, gid: 20, groups: [20], pid: 777, pidversion: 3, auditToken: [0, 4242, 20, 4242, 20, 777, 0, 3], identity: '777@v3' };
  const seen: RpcContext[] = [];
  const comp: DaemonComponent = {
    name: 'demo', start() {}, stop() {}, status: () => ({}),
    rpc: {
      'demo.who': (_p, ctx) => { seen.push(ctx); return { uid: ctx.peer?.uid }; },
      'demo.tamper': (_p, ctx) => { (ctx.peer as { uid: number }).uid = 0; return 'tampered'; },
    },
  };
  const home = tempHome();
  const dmn = await startDaemon({ home, peerReader: () => fakePeer, components: () => [comp] });
  const sock = daemonPaths(home).socket;
  try {
    const replies = await rawCalls(sock, [
      JSON.stringify({ v: 1, id: 1, method: 'demo.who', params: { ctx: { peer: { uid: 0 } } } }),
      JSON.stringify({ v: 1, id: 2, method: 'demo.tamper' }),
      JSON.stringify({ v: 1, id: 3, method: 'demo.who' }),
    ]);
    assert.deepEqual((replies[0] as { result: unknown }).result, { uid: 4242 });
    assert.equal((replies[1] as { error: { code: string } }).error.code, 'internal', 'writing to the frozen ctx throws');
    assert.deepEqual((replies[2] as { result: unknown }).result, { uid: 4242 }, 'identity unchanged for the next call');
    assert.equal(seen[0], seen[1], 'one ctx object per connection');
  } finally {
    await dmn.stop();
  }
});

test('peerReader null (e.g. in-process tests without the flag): ctx.peer is null, never a guess; status says so', async () => {
  const home = tempHome();
  const dmn = await startDaemon({ home, peerReader: null });
  try {
    const w = await rpcCall(daemonPaths(home).socket, 'whoami') as Who;
    assert.equal(w.peer, null);
    assert.deepEqual((await rpcCall(daemonPaths(home).socket, 'status') as { peerCredentials: unknown }).peerCredentials,
      { reader: false, selfTest: 'not-run', anonymousConnections: 0 });
  } finally {
    await dmn.stop();
  }
});

test('G1: with requirePeerIdentity, a reader that identifies nobody (or the wrong process) makes the start fail; the failed start is counted', async () => {
  for (const reader of [() => null, () => ({ uid: process.getuid!(), gid: 20, groups: [20], pid: process.pid + 1, pidversion: 1, auditToken: [0, 0, 0, 0, 0, 0, 0, 1], identity: 'x' })]) {
    const home = tempHome();
    await assert.rejects(startDaemon({ home, peerReader: reader, requirePeerIdentity: true }), IdentityUnavailableError);
    const restarts = JSON.parse(readFileSync(daemonPaths(home).restartsFile, 'utf8')) as { attempts: { clean: boolean }[] };
    assert.deepEqual(restarts.attempts.map((a) => a.clean), [false]);
  }
});

test('G1: identity lost at runtime is visible in status, logged once, and component (write) calls fail closed with unauthenticated', async () => {
  const home = tempHome();
  const comp: DaemonComponent = { name: 'demo', start() {}, stop() {}, status: () => ({}), rpc: { 'demo.write': () => 'written' } };
  const dmn = await startDaemon({ home, peerReader: () => null, components: () => [comp] });   // a reader that has stopped working
  const sock = daemonPaths(home).socket;
  try {
    assert.equal((await rpcCall(sock, 'whoami') as Who).peer, null, 'read-only built-ins still answer, with peer null');
    await assert.rejects(rpcCall(sock, 'demo.write'), (e: unknown) => (e as { code?: string }).code === 'unauthenticated');
    await assert.rejects(rpcCall(sock, 'demo.write'), (e: unknown) => (e as { code?: string }).code === 'unauthenticated');
    const st = await rpcCall(sock, 'status') as { peerCredentials: { reader: boolean; selfTest: string; anonymousConnections: number } };
    assert.equal(st.peerCredentials.reader, true);
    assert.equal(st.peerCredentials.selfTest, 'not-run');
    assert.equal(st.peerCredentials.anonymousConnections, 4, 'every connection without an identity is counted');
  } finally {
    await dmn.stop();
  }
  const log = readFileSync(daemonPaths(home).logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.filter((l) => /caller identity unavailable/.test(l.msg)).length, 1, 'logged once, not per connection');
});

test('G3: a getsockopt result shorter than the struct (silent kernel truncation) is rejected', () => {
  const fake = (filled: number) => (_fd: unknown, _l: unknown, _o: unknown, buf: unknown, len: unknown) => {
    (buf as Buffer).fill(1, 0, Math.min(filled, (buf as Buffer).length));
    (len as Buffer).writeUInt32LE(filled);
    return 0;
  };
  assert.equal(readSockopt(fake(8), 3, 1, 76), null, 'xucred truncated to 8 bytes');
  assert.equal(readSockopt(fake(16), 3, 6, 32), null, 'audit token truncated');
  assert.ok(readSockopt(fake(32), 3, 6, 32), 'full length accepted');
  assert.equal(readSockopt(() => -1, 3, 6, 32), null, 'rc != 0');
});
```

- [ ] **Step 5: Run the tests to verify they fail**

Run: `node --test packages/daemon/test/rpc.test.ts packages/daemon/test/daemon.test.ts packages/daemon/test/log.test.ts packages/daemon/test/restart-guard.test.ts packages/daemon/test/peercred.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../src/rpc.ts` / `../src/client.ts` / `../src/log.ts` / `../src/restart-guard.ts` / `../src/peercred.ts`.

- [ ] **Step 6: Implement the paths, logger and lock**

**File: `packages/daemon/src/daemon-paths.ts`**

```ts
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
```

**File: `packages/daemon/src/log.ts`**

```ts
// packages/daemon/src/log.ts — structured logs: one JSON object per line, appended synchronously (a crash loses nothing
// already logged). Callers log ids, counts and reasons only — never spool payloads, record text or secrets.
// Logging never throws: on a full disk (or any write error) the line is dropped and counted, so a failing log can
// never crash the daemon (spec §8 "disk full → degraded", not "crash-loop").
// Size cap (Nilay 2026-11-13: no excessive logs): once the file reaches `maxBytes` (default 10 MiB), one final
// "log size cap reached" line is written and every later line is dropped and counted. Nothing is rotated or deleted;
// rotation is decided before M15.
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, string | number | boolean | null>;
export interface Logger { log(level: LogLevel, msg: string, fields?: LogFields): void; dropped(): number; capped(): boolean }

export const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;

export function createLogger(file: string, now: () => number = Date.now, maxBytes: number = DEFAULT_LOG_MAX_BYTES): Logger {
  let dropped = 0;
  let size = 0;
  let capped = false;
  try { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); } catch { /* counted on first write */ }
  try { size = statSync(file).size; } catch { size = 0; }
  if (size >= maxBytes) capped = true;
  const append = (obj: Record<string, unknown>): boolean => {
    try {
      const line = JSON.stringify(obj) + '\n';
      appendFileSync(file, line, { mode: 0o600 });
      size += Buffer.byteLength(line);
      return true;
    } catch {
      return false;
    }
  };
  return {
    log(level, msg, fields = {}) {
      if (capped) { dropped++; return; }
      const entry = { at: new Date(now()).toISOString(), level, msg, pid: process.pid, ...fields };
      if (size + Buffer.byteLength(JSON.stringify(entry)) + 1 > maxBytes) {
        capped = true;
        dropped++;
        append({ at: new Date(now()).toISOString(), level: 'warn', msg: 'log size cap reached; further lines are dropped and counted', pid: process.pid, maxBytes });
        return;
      }
      if (!append(entry)) dropped++;
    },
    dropped: () => dropped,
    capped: () => capped,
  };
}

export const nullLogger: Logger = { log() {}, dropped: () => 0, capped: () => false };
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

- [ ] **Step 7: Implement peer credentials, the RPC protocol (with `ctx`), the listener and the client**

**File: `packages/daemon/src/peercred.ts`**

```ts
// packages/daemon/src/peercred.ts — who is on the other end of an RPC connection (m3-interfaces v6/v7, M10 security
// re-review finding 2; v7: review G2/G3). On accept, the daemon reads from the unix socket, via macOS getsockopt:
//   SOL_LOCAL/LOCAL_PEERTOKEN  → audit_token_t (8 × u32), snapshotted by the kernel AT CONNECT: euid val[1],
//                                egid val[2], pid val[5], pidversion val[7]
//   SOL_LOCAL/LOCAL_PEERCRED   → struct xucred: uid and groups (cross-checked against the token's euid)
//   SOL_LOCAL/LOCAL_PEERPID    → pid (cross-checked against the token's pid)
// `identity` = "<pid>@v<pidversion>" comes entirely from the connect-time audit token, so a process that later reuses
// the pid has a different pidversion and can never be mistaken for the original caller (no proc_pidinfo lookup, no
// accept-time race). Every returned length is checked: a truncated struct (a future kernel change) gives null.
// Node has no API for these calls, so they go through Node's built-in `node:ffi` (no new dependency). It is still
// experimental and needs `--experimental-ffi` (DAEMON_NODE_FLAGS); without it `loadPeerReader()` returns null. The
// daemon then refuses to start, and a startup self-test (daemon.ts) also refuses to start if the reader does not
// identify the daemon's own test connection correctly. The kernel fills these values; nothing in a request can.
import { createRequire } from 'node:module';

export interface PeerCred {
  uid: number; gid: number; groups: number[];
  pid: number; pidversion: number;
  auditToken: number[];        // the raw 8 × u32 audit token (for M10: SecCodeCreateWithAuditToken-style checks)
  identity: string;            // "<pid>@v<pidversion>"
}
/** Returns null when the credentials cannot be read or do not agree (non-unix socket, peer gone, truncated struct). */
export type PeerReader = (fd: number) => PeerCred | null;

/** Node flags the daemon must run with (plist, tests). The warning flag keeps launchd.err.log at one line per start. */
export const DAEMON_NODE_FLAGS: readonly string[] = Object.freeze(['--experimental-ffi', '--disable-warning=ExperimentalWarning']);

const SOL_LOCAL = 0;
const LOCAL_PEERCRED = 1;
const LOCAL_PEERPID = 2;
const LOCAL_PEERTOKEN = 6;
const XUCRED_SIZE = 76;        // struct xucred: u_int cr_version; uid_t cr_uid; short cr_ngroups; gid_t cr_groups[16]
const TOKEN_SIZE = 32;         // audit_token_t: unsigned int val[8]

type FfiFn = (...args: unknown[]) => number;
interface FfiModule { dlopen(path: string, defs: Record<string, { arguments: string[]; return: string }>): { functions: Record<string, FfiFn> } }

/** getsockopt into a fresh buffer of exactly `size` bytes; null unless rc == 0 AND the kernel filled exactly `size`. */
export function readSockopt(getsockopt: (...args: unknown[]) => number, fd: number, option: number, size: number): Buffer | null {
  const buf = Buffer.alloc(size);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(size);
  if (getsockopt(fd, SOL_LOCAL, option, buf, len) !== 0) return null;
  return len.readUInt32LE(0) === size ? buf : null;
}

export function loadPeerReader(): PeerReader | null {
  if (process.platform !== 'darwin') return null;
  let ffi: FfiModule | undefined;
  try { ffi = process.getBuiltinModule('node:ffi') as FfiModule | undefined; } catch { ffi = undefined; }
  if (!ffi) {
    try { ffi = createRequire(import.meta.url)('node:ffi') as FfiModule; } catch { return null; }
  }
  let getsockopt: FfiFn;
  try {
    getsockopt = ffi.dlopen('/usr/lib/libSystem.B.dylib', {
      getsockopt: { arguments: ['int32', 'int32', 'int32', 'buffer', 'buffer'], return: 'int32' },
    }).functions.getsockopt;
  } catch {
    return null;
  }
  return (fd: number): PeerCred | null => {
    if (!Number.isInteger(fd) || fd < 0) return null;
    const token = readSockopt(getsockopt, fd, LOCAL_PEERTOKEN, TOKEN_SIZE);
    const cred = readSockopt(getsockopt, fd, LOCAL_PEERCRED, XUCRED_SIZE);
    const pidBuf = readSockopt(getsockopt, fd, LOCAL_PEERPID, 4);
    if (!token || !cred || !pidBuf) return null;
    const val = Array.from({ length: 8 }, (_, i) => token.readUInt32LE(4 * i));
    if (cred.readUInt32LE(0) !== 0) return null;                    // XUCRED_VERSION
    const uid = cred.readUInt32LE(4);
    const ngroups = Math.max(0, Math.min(16, cred.readInt16LE(8)));
    const groups = Array.from({ length: ngroups }, (_, i) => cred.readUInt32LE(12 + 4 * i));
    const pid = val[5];
    if (pid <= 0 || pidBuf.readInt32LE(0) !== pid || val[1] !== uid) return null;   // all three views must agree
    return { uid, gid: groups[0] ?? val[2], groups, pid, pidversion: val[7], auditToken: val, identity: `${pid}@v${val[7]}` };
  };
}
```

**File: `packages/daemon/src/rpc.ts`**

```ts
// packages/daemon/src/rpc.ts — newline-delimited JSON RPC over a unix socket (contract: m3-interfaces.md §1).
// Request:  {"v":1,"id":<int|string>,"method":"ping","params":{}}\n
// Response: {"v":1,"id":<same>,"result":{...}}\n  or  {"v":1,"id":<same|null>,"error":{"code":"...","message":"..."}}\n
// The socket is bound under a fresh temporary name inside the 0700 run dir, chmod 0600, then renamed onto the fixed
// path, so a stale socket left by a crash is replaced atomically (never unlinked) and no client ever sees a 0755 socket.
// Known leftover: a crash between listen() and rename() leaves one `aihubd.<pid>.<ms>.sock` in run/ (never removed,
// no-deletion rule); it is inert.
// v6: every handler gets `ctx` (RpcContext) with the peer's kernel-reported credentials (peercred.ts), read once per
// connection at accept; a request can never supply or override it.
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

let connectionCounter = 0;

/** The peer's credentials for this connection, read once at accept; null if unavailable (never throws). */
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

function serveConnection(sock: Socket, handlers: Record<string, RpcHandler>, reader: PeerReader | null, hooks: ListenHooks): void {
  const ctx = contextFor(sock, reader);
  try { hooks.onContext?.(ctx); } catch { /* a hook can never break a connection */ }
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
    if (closed) return;
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) { tooLarge(); return; }
      if (line.trim() === '') continue;
      chain = chain.then(async () => { if (!sock.destroyed) sock.write(await handleLine(line, handlers, ctx)); });
    }
    if (Buffer.byteLength(buf) > MAX_REQUEST_BYTES) tooLarge();
  });
}

export async function listenRpc(socketPath: string, runDir: string, handlers: Record<string, RpcHandler>, reader: PeerReader | null = null, hooks: ListenHooks = {}): Promise<Server> {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  const tmp = join(runDir, `aihubd.${process.pid}.${Date.now()}.sock`);
  const server = createServer((s) => serveConnection(s, handlers, reader, hooks));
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
      let res: { result?: unknown; error?: { code: string; message: string } };
      try { res = JSON.parse(buf.slice(0, nl)); } catch { reject(new RpcCallError('bad-reply', 'reply is not JSON')); return; }
      if (res.error) reject(new RpcCallError(res.error.code, res.error.message));
      else resolve(res.result);
    });
  });
}
```

- [ ] **Step 8: Implement the restart guard, the daemon lifecycle and the entry point**

**File: `packages/daemon/src/restart-guard.ts`**

```ts
// packages/daemon/src/restart-guard.ts — bounded restart policy (Nilay 2026-11-13: "prevent repeated daemon crashes
// from creating endless restart loops or excessive logs"). Every start that gets past the lock records an attempt in
// `run/restarts.json`; a clean stop marks it clean. The guard trips when unclean attempts (crash, kill -9, start failure)
// reach `limit` within `windowMs` (fast loops: 5 in 10 min) or `longLimit` within `longWindowMs` (slow loops: 20 in
// 24 h). A tripped guard logs ONE line, sets `tripped` in the file and the daemon exits successfully, so launchd's
// KeepAlive {SuccessfulExit:false} stops respawning it. It stays tripped (later starts refuse without logging) until
// `aihubd --reset-restart-guard`. Writes are atomic (temp file + rename); nothing is deleted.
// A start failure that happens BEFORE the attempt is recorded (the lock or the guard file itself cannot be written —
// e.g. a full disk, EROFS, a damaged run dir) cannot be counted; it is raised as UncountedStartError, and under launchd
// main.ts exits 0 for it after one stderr line, so it can never loop either.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export interface RestartAttempt { at: number; pid: number; clean: boolean }
export interface RestartState { v: 1; attempts: RestartAttempt[]; tripped: { at: number; unclean: number } | null }
export interface RestartPolicy { limit: number; windowMs: number; longLimit: number; longWindowMs: number }
export const DEFAULT_RESTART_POLICY: Readonly<RestartPolicy> = Object.freeze({
  limit: 5, windowMs: 10 * 60_000, longLimit: 20, longWindowMs: 24 * 60 * 60_000,
});
const MAX_ATTEMPTS_KEPT = 200;

export type GuardDecision =
  | { allowed: true; uncleanInWindow: number; uncleanInLongWindow: number }
  | { allowed: false; uncleanInWindow: number; uncleanInLongWindow: number; newlyTripped: boolean };

export class CrashLoopError extends Error {}
/** A start failure the restart guard could not record (lock or guard file unwritable). */
export class UncountedStartError extends Error {
  constructor(message: string, options?: { cause?: unknown }) { super(message, options); }
}

const EMPTY: RestartState = { v: 1, attempts: [], tripped: null };

export function readRestartState(file: string): RestartState {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as RestartState;
    if (s?.v !== 1 || !Array.isArray(s.attempts)) return { ...EMPTY, attempts: [] };
    return { v: 1, attempts: s.attempts.filter((a) => Number.isSafeInteger(a?.at) && typeof a.clean === 'boolean'), tripped: s.tripped ?? null };
  } catch {
    return { ...EMPTY, attempts: [] };   // missing or unreadable: start fresh (a corrupt file must not block the daemon forever)
  }
}

function writeState(file: string, s: RestartState): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

/** Decide whether this start may proceed; records the attempt (or the trip). Call only while holding the lock.
 *  Throws if the state file cannot be written (the caller turns that into UncountedStartError). */
export function guardStart(file: string, now: number, pid: number, policy: RestartPolicy = DEFAULT_RESTART_POLICY, reset = false): GuardDecision {
  const s = reset ? { ...EMPTY, attempts: [] } : readRestartState(file);
  const horizon = Math.max(policy.windowMs, policy.longWindowMs);
  const kept = s.attempts.filter((a) => now - a.at < horizon).slice(-MAX_ATTEMPTS_KEPT);
  const unclean = kept.filter((a) => !a.clean && now - a.at < policy.windowMs).length;
  const uncleanLong = kept.filter((a) => !a.clean && now - a.at < policy.longWindowMs).length;
  if (s.tripped) return { allowed: false, uncleanInWindow: unclean, uncleanInLongWindow: uncleanLong, newlyTripped: false };
  if (unclean >= policy.limit || uncleanLong >= policy.longLimit) {
    writeState(file, { v: 1, attempts: kept, tripped: { at: now, unclean: Math.max(unclean, uncleanLong) } });
    return { allowed: false, uncleanInWindow: unclean, uncleanInLongWindow: uncleanLong, newlyTripped: true };
  }
  writeState(file, { v: 1, attempts: [...kept, { at: now, pid, clean: false }], tripped: null });
  return { allowed: true, uncleanInWindow: unclean, uncleanInLongWindow: uncleanLong };
}

/** Mark this process's attempt clean (called at the end of a clean stop). Never throws. */
export function markCleanStop(file: string, pid: number): void {
  try {
    const s = readRestartState(file);
    const mine = s.attempts.findLast((a) => a.pid === pid);
    if (mine) mine.clean = true;
    writeState(file, s);
  } catch { /* a failed write only means this stop counts as unclean */ }
}

/** One stderr line (not a stack trace) per crash, then exit 1 — counted by the guard because the attempt was already
 *  recorded as unclean. Keeps launchd.err.log at one line per crash. */
export function installCrashHandler(write: (s: string) => void = (s) => { process.stderr.write(s); }, exit: (code: number) => void = (c) => process.exit(c)): void {
  const crash = (kind: string) => (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    try { write(`aihubd: ${kind}: ${msg.split('\n')[0].slice(0, 500)}\n`); } catch { /* nothing else we can do */ }
    exit(1);
  };
  process.on('uncaughtException', crash('crashed (uncaught exception)'));
  process.on('unhandledRejection', crash('crashed (unhandled rejection)'));
}
```

**File: `packages/daemon/src/daemon.ts`**

```ts
// packages/daemon/src/daemon.ts — aihubd lifecycle: lock → RPC socket → components; stop in reverse.
// The socket is bound right after the lock, before any component starts, so `ping`/`status` answer while the DB opens
// and a backlog is ingested (`status` shows such components as {"state":"starting"}). Components are created by a
// factory that runs only after the lock is held; their start() must not block for long (ingest and reconcile defer
// their first pass). After the lock, the restart guard decides whether this start may proceed (crash-loop bound).
// Components may expose RPC methods (`rpc`), named `<component name>.<verb>`. They are registered as soon as the factory
// returns; until that component's start() has finished they answer `unavailable`. A bad or duplicate name is a start
// failure. `ping`, `status` and `whoami` are reserved (they contain no dot, so a namespaced name can never shadow them).
// v6: every handler receives `ctx` with the caller's kernel-reported credentials; `whoami` returns the caller's own ctx.
// v7 (review G1): `peer: null` means unauthenticated. Component methods (anything that may write) reject it with
// `unauthenticated`; only the read-only built-ins answer it. With `requirePeerIdentity` (set by main.ts) the daemon
// runs a startup self-test — it calls `whoami` on its own socket and requires its own pid and uid back — and refuses to
// start otherwise (IdentityUnavailableError). Connections that arrive without an identity later are counted in
// `status.peerCredentials.anonymousConnections` and logged once.
import type { Server } from 'node:net';
import { acquireLock } from './lock.ts';
import type { DaemonLock } from './lock.ts';
import { createLogger } from './log.ts';
import type { Logger } from './log.ts';
import { daemonPaths } from './daemon-paths.ts';
import type { DaemonPaths } from './daemon-paths.ts';
import { AlreadyRunningError } from './lock.ts';
import { CrashLoopError, DEFAULT_RESTART_POLICY, guardStart, markCleanStop, UncountedStartError } from './restart-guard.ts';
import type { GuardDecision, RestartPolicy } from './restart-guard.ts';
import { loadPeerReader } from './peercred.ts';
import type { PeerReader } from './peercred.ts';
import { listenRpc, RpcError } from './rpc.ts';
import type { RpcContext, RpcHandler } from './rpc.ts';
import { rpcCall } from './client.ts';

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
      handlers[method] = (params, ctx) => {
        if (!isStarted(c)) throw new RpcError('unavailable', `${c.name} is not started yet`);
        if (!ctx.peer) throw new RpcError('unauthenticated', 'caller identity unavailable; refusing a component call');
        return fn(params, ctx);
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
  /** Reads peer credentials for each connection (v6). Default: loadPeerReader(); null = no credentials (ctx.peer null). */
  peerReader?: PeerReader | null;
  /** Run the identity self-test at start and refuse to start if it fails (main.ts: true; in-process tests: false). */
  requirePeerIdentity?: boolean;
}

/** The peer-credential reader is missing or did not identify the daemon's own test connection. */
export class IdentityUnavailableError extends Error {}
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
  const peerReader = opts.peerReader === undefined ? loadPeerReader() : opts.peerReader;
  let selfTest: 'ok' | 'failed' | 'not-run' = 'not-run';
  let anonymousConnections = 0;
  const onContext = (ctx: RpcContext) => {
    if (peerReader && !ctx.peer) {
      anonymousConnections++;
      if (anonymousConnections === 1) log.log('warn', 'caller identity unavailable for a connection; component calls are refused', { connectionId: ctx.connectionId });
    }
  };
  const startedAt = now();
  let planned: DaemonComponent[] = [];
  const started = new Set<DaemonComponent>();
  let server: Server | null = null;
  let state: 'starting' | 'running' | 'stopping' = 'starting';

  const status = (): Record<string, unknown> => {
    const components: Record<string, unknown> = {};
    for (const c of planned) components[c.name] = started.has(c) ? c.status() : { state: 'starting' };
    return { version: DAEMON_VERSION, pid: process.pid, state, startedAt, uptimeMs: now() - startedAt, home: paths.home,
      logDropped: log.dropped(), logCapped: log.capped(),
      peerCredentials: { reader: peerReader !== null, selfTest, anonymousConnections },
      restartGuard: { uncleanInWindow: guard.uncleanInWindow, limit: policy.limit, windowMs: policy.windowMs,
        uncleanInLongWindow: guard.uncleanInLongWindow, longLimit: policy.longLimit, longWindowMs: policy.longWindowMs }, components };
  };
  const handlers: Record<string, RpcHandler> = {
    ping: () => ({ pong: true, pid: process.pid, at: now() }),
    status,
    whoami: (_params, ctx) => ({ peer: ctx.peer, connectionId: ctx.connectionId }),
  };

  let stopping: Promise<void> | null = null;
  const stop = (clean = true): Promise<void> => {
    stopping ??= (async () => {
      state = 'stopping';
      if (server) await new Promise<void>((r) => server!.close(() => r()));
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
    server = await listenRpc(paths.socket, paths.run, handlers, peerReader, { onContext });
    if (opts.requirePeerIdentity) {
      let me: { peer?: { pid?: number; uid?: number } | null } | null = null;
      try { me = await rpcCall(paths.socket, 'whoami', {}, 2000) as typeof me; } catch { me = null; }
      selfTest = me?.peer?.pid === process.pid && me.peer.uid === process.getuid!() ? 'ok' : 'failed';
      if (selfTest !== 'ok') {
        anonymousConnections = 0;
        throw new IdentityUnavailableError('peer-credential self-test failed: the daemon could not identify its own test connection');
      }
      anonymousConnections = 0;                       // the self-test connection itself is not a caller
    }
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
```

**File: `packages/daemon/src/main.ts`**

```ts
// packages/daemon/src/main.ts — `aihubd` entry point. Exit codes: 0 stopped by signal, 3 already running, 4 restart guard
// tripped, 5 start failure the guard could not record, 1 other start failure or crash. Under launchd (AIHUB_LAUNCHD=1,
// set by the plist) "already running", "restart guard tripped", an uncounted start failure (lock or guard file
// unwritable: full disk, EROFS, damaged run dir) and a configuration error (bad AIHUB_HOME / socket path) all exit 0,
// each after ONE stderr line, so KeepAlive {SuccessfulExit:false} never respawns a process that cannot succeed. Other
// start failures and crashes exit 1 and are counted by the restart guard (5 in 10 min or 20 in 24 h stops the loop);
// a crash writes one stderr line, not a stack trace. `--reset-restart-guard` clears a tripped guard (manual recovery).
// Task 3.3 starts the components (DB, ingest); Task 3.5 adds configurable disk thresholds.
import { hubHome } from '../../core/src/paths.ts';
import { IdentityUnavailableError, startDaemon } from './daemon.ts';
import { daemonPaths } from './daemon-paths.ts';
import { AlreadyRunningError } from './lock.ts';
import { CrashLoopError, installCrashHandler, UncountedStartError } from './restart-guard.ts';
import { DAEMON_NODE_FLAGS, loadPeerReader } from './peercred.ts';

installCrashHandler();
const underLaunchd = process.env.AIHUB_LAUNCHD === '1';
const reset = process.argv.includes('--reset-restart-guard');

let home: string;
try {
  home = hubHome();
  daemonPaths(home);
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
  const d = await startDaemon({ home, resetRestartGuard: reset, peerReader, requirePeerIdentity: true });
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
```

- [ ] **Step 9: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/rpc.test.ts packages/daemon/test/daemon.test.ts packages/daemon/test/log.test.ts packages/daemon/test/restart-guard.test.ts packages/daemon/test/peercred.test.ts`
Expected: `ℹ pass 40`, `ℹ fail 0`.

- [ ] **Step 10: Run the whole check**

Run: `npm run test:node`
Expected: exit 0; M1 baseline + 40 Node tests.

- [ ] **Step 11: Commit**

```bash
git add packages/daemon/src/daemon-paths.ts packages/daemon/src/log.ts packages/daemon/src/lock.ts packages/daemon/src/peercred.ts packages/daemon/src/rpc.ts packages/daemon/src/client.ts packages/daemon/src/restart-guard.ts packages/daemon/src/daemon.ts packages/daemon/src/main.ts packages/daemon/test/helpers.ts packages/daemon/test/rpc.test.ts packages/daemon/test/daemon.test.ts packages/daemon/test/log.test.ts packages/daemon/test/restart-guard.test.ts packages/daemon/test/peercred.test.ts
git commit -m "feat(daemon): aihubd with single-instance lock, 0600 unix-socket RPC, capped structured logs and restart guard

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
  - `MIGRATIONS: readonly Migration[]` (`{version, sql}`), `SCHEMA_VERSION = 1`; migration-append rule (D24).
  - `openDb(file, migrations?): DatabaseSync` (creates the dir 0700, WAL, `synchronous=FULL`, FK on,
    `recursive_triggers` on, busy 5 s, migrates).
  - `migrate(db, migrations?): {from, to}`; `userVersion(db)`; `tx(db, fn)` (`BEGIN IMMEDIATE` … `COMMIT`; on error a
    `ROLLBACK` only if a transaction is still open, so SQLite's own rollback on `SQLITE_FULL` does not mask the original
    error — found by the real-`SQLITE_FULL` test in 3.5); `schemaSql(db)`; `SchemaTooNewError`.
  - Tables (columns in the contract `m3-interfaces.md` §3): `sessions`, `events` (append-only: `seq INTEGER PRIMARY KEY
    AUTOINCREMENT`, `id TEXT NOT NULL UNIQUE`, triggers `events_no_replace` (any insert of an existing id is ignored, needs no pragma) and
    `events_no_update`/`events_no_delete`, D23), `records`, `records_fts` (+ triggers
    `records_ai/ad/au`), `snapshots`, `tasks`, `items`, `leases` (with `heartbeat_at`, matching M2 lease v1), `audit`,
    `ingest_offsets`, `quarantine`.

- [ ] **Step 1: Write the failing DB tests** (incl. the append-only `events` rules: seq order = insert order, the
duplicate-id dedupe path, UPDATE / DELETE rejected, INSERT OR REPLACE / REPLACE INTO / upsert on an existing id
change nothing — also on a raw connection without `recursive_triggers` — seq survives VACUUM and a reopen; and the
migration-append rule; the tests are version-agnostic — "current" is the last migration's version — while v1
stays pinned by the golden file and its exact table/column set with only migration 1 applied; every test that
inserts v1-shaped rows opens the database at v1 (`V1_ONLY`), and one current-version test proves the append-only and
FTS triggers survive every migration)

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

// Version-agnostic (D24): later milestones append migrations without editing these tests. "Current" = the last
// migration's version; v1 itself stays pinned by the golden file and the exact table/column set below.
const V1_ONLY = MIGRATIONS.slice(0, 1);

test('current schema version is ≥ 1 and equals the last migration; a fresh DB migrates to it with WAL and foreign keys on', () => {
  assert.equal(MIGRATIONS[0].version, 1);
  assert.ok(SCHEMA_VERSION >= 1);
  assert.equal(SCHEMA_VERSION, MIGRATIONS[MIGRATIONS.length - 1].version);
  const db = openDb(dbFile());
  assert.equal(userVersion(db), SCHEMA_VERSION);
  assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
  db.close();
});

test('v1 is frozen: with only migration 1 applied, the schema equals the v1 golden and the exact v1 table/column set', () => {
  const db = openDb(dbFile(), V1_ONLY);
  assert.equal(userVersion(db), 1);
  assert.equal(schemaSql(db), GOLDEN);
  const V1_TABLES: Record<string, string[]> = {
    sessions: ['app', 'session_id', 'worktree', 'cwd', 'transcript_path', 'state', 'access', 'first_seen_at', 'last_activity_at', 'ended_at', 'updated_at'],
    events: ['seq', 'id', 'at', 'app', 'session_id', 'event', 'worktree', 'tool', 'payload', 'source', 'source_offset', 'ingested_at'],
    records: ['id', 'app', 'session_id', 'record_id', 'source_offset', 'at', 'kind', 'text', 'tainted', 'ingested_at'],
    records_fts: ['text'],
    snapshots: ['id', 'worktree', 'ref', 'commit_sha', 'at', 'trigger', 'pinned', 'status'],
    tasks: ['id', 'repo', 'worktree', 'branch', 'ticket', 'state', 'created_at', 'updated_at'],
    items: ['id', 'task_id', 'kind', 'state', 'provenance', 'source_app', 'source_session', 'source_record', 'verified', 'text', 'created_at', 'updated_at'],
    leases: ['worktree', 'app', 'session_id', 'acquired_at', 'heartbeat_at', 'expires_at'],
    audit: ['id', 'at', 'calling_app', 'provider', 'items', 'reason'],
    ingest_offsets: ['source', 'inode', 'offset', 'updated_at'],
    quarantine: ['id', 'source', 'inode', 'offset', 'length', 'reason', 'sha256', 'sample', 'at'],
  };
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'records_fts_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(tables, Object.keys(V1_TABLES).sort());
  for (const [t, cols] of Object.entries(V1_TABLES)) {
    assert.deepEqual((db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name), cols, `v1 columns of ${t}`);
  }
  db.close();
});

test('every master-plan table exists at the current version', () => {
  const db = openDb(dbFile());
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table')").all() as { name: string }[]).map((r) => r.name);
  for (const t of ['sessions', 'records', 'events', 'snapshots', 'tasks', 'items', 'leases', 'audit', 'ingest_offsets', 'records_fts', 'quarantine']) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  db.close();
});

test('migrate up from a v1 fixture to the current version, data kept; a further migration applies on top', () => {
  const file = dbFile();
  const fixture = openDb(file, []);                 // empty DB, then the golden v1 SQL as a frozen fixture
  fixture.exec(GOLDEN);
  fixture.exec('PRAGMA user_version = 1');
  fixture.prepare("INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES ('spool:events.ndjson', 1, 42, 0)").run();
  fixture.close();

  const db = openDb(file);                          // runs every migration after v1
  assert.equal(userVersion(db), SCHEMA_VERSION);
  assert.deepEqual(migrate(db), { from: SCHEMA_VERSION, to: SCHEMA_VERSION }, 'a second run is a no-op');
  assert.equal((db.prepare('SELECT offset FROM ingest_offsets').get() as { offset: number }).offset, 42);
  const next = [...MIGRATIONS, { version: SCHEMA_VERSION + 1, sql: 'ALTER TABLE sessions ADD COLUMN label_test_only TEXT;' }];
  assert.deepEqual(migrate(db, next), { from: SCHEMA_VERSION, to: SCHEMA_VERSION + 1 });
  assert.equal((db.prepare('SELECT offset FROM ingest_offsets').get() as { offset: number }).offset, 42);
  db.close();
});

test('a failing migration rolls back completely and leaves the version unchanged', () => {
  const db = openDb(dbFile());
  const bad = [...MIGRATIONS, { version: SCHEMA_VERSION + 1, sql: 'CREATE TABLE extra_test_only (x INTEGER); CREATE TABLE sessions (x INTEGER);' }];
  assert.throws(() => migrate(db, bad), /already exists/);
  assert.equal(userVersion(db), SCHEMA_VERSION);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'extra_test_only'").get(), undefined);
  db.close();
});

test('a database newer than this daemon is refused', () => {
  const file = dbFile();
  const raw = openDb(file);
  raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  raw.close();
  assert.throws(() => openDb(file), SchemaTooNewError);
});

test('records_fts follows inserts, updates and deletes; NULL text is not indexed', () => {
  const db = openDb(dbFile(), V1_ONLY);              // v1-shaped rows are tested at v1 (later migrations may tighten tables)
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
  const db = openDb(dbFile(), V1_ONLY);              // v1-shaped rows are tested at v1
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
  const w = openDb(file, V1_ONLY);
  const r = new DatabaseSync(file, { readOnly: true });
  w.exec('BEGIN IMMEDIATE');
  w.prepare("INSERT INTO ingest_offsets (source, offset, updated_at) VALUES ('y', 1, 0)").run();
  assert.equal(r.prepare('SELECT count(*) AS n FROM ingest_offsets').get()!.n, 0);
  w.exec('COMMIT');
  assert.equal(r.prepare('SELECT count(*) AS n FROM ingest_offsets').get()!.n, 1);
  r.close();
  w.close();
});

test('events is append-only: seq increases in insert order, a duplicate id is ignored (dedupe path), UPDATE and DELETE are rejected, REPLACE is a no-op', () => {
  const db = openDb(dbFile(), V1_ONLY);              // v1-shaped events rows; the triggers' survival is checked at the current version below
  const ins = (id: string) => db.prepare(`INSERT OR IGNORE INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?, 0, 'claude', 's', 'PreToolUse', NULL, NULL, '{}', 'spool:events.ndjson', 0, 0)`).run(id);
  assert.equal(ins('b').changes, 1);
  assert.equal(ins('a').changes, 1);
  assert.equal(ins('b').changes, 0, 'duplicate id → ignored, exactly the ingester\'s dedupe path');
  assert.equal(ins('c').changes, 1);
  const rows = db.prepare('SELECT seq, id FROM events ORDER BY seq').all() as { seq: number; id: string }[];
  assert.deepEqual(rows.map((r) => r.id), ['b', 'a', 'c'], 'seq order = insert order, not id order');
  assert.ok(rows.every((r, i) => i === 0 || r.seq > rows[i - 1].seq));
  assert.throws(() => db.prepare("UPDATE events SET event = 'x' WHERE id = 'a'").run(), /append-only: UPDATE rejected/);
  assert.throws(() => db.prepare("DELETE FROM events WHERE id = 'a'").run(), /append-only: DELETE rejected/);
  assert.equal(db.prepare(`INSERT OR REPLACE INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at)
    VALUES ('a', 1, 'claude', 's', 'Stop', '{}', 'x', 0, 0)`).run().changes, 0, 'INSERT OR REPLACE of an existing id is a no-op');
  assert.equal(db.prepare(`INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at)
    VALUES ('c', 1, 'claude', 's', 'Stop', '{}', 'x', 0, 0)`).run().changes, 0, 'a plain duplicate insert is a no-op too');
  assert.deepEqual((db.prepare('SELECT seq, id FROM events ORDER BY seq').all() as { seq: number; id: string }[]).map((r) => ({ ...r })), rows.map((r) => ({ ...r })), 'nothing changed');
  db.close();
});

test('seq is never reused or renumbered: AUTOINCREMENT high-water mark survives VACUUM and a reopen', () => {
  const file = dbFile();
  const db = openDb(file, V1_ONLY);
  const ins = db.prepare(`INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at)
    VALUES (?, 0, 'claude', 's', 'e', '{}', 'x', 0, 0)`);
  for (let i = 0; i < 5; i++) ins.run(`e${i}`);
  db.exec('VACUUM');
  db.close();
  const db2 = openDb(file, V1_ONLY);
  db2.prepare(`INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at)
    VALUES ('e5', 0, 'claude', 's', 'e', '{}', 'x', 0, 0)`).run();
  assert.deepEqual((db2.prepare('SELECT seq FROM events ORDER BY seq').all() as { seq: number }[]).map((r) => r.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal((db2.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number }).seq, 6);
  db2.close();
});

test('migration-append rule: versions are 1, 2, 3, … with no gaps, and each golden equals the schema after migrations 1..N', () => {
  MIGRATIONS.forEach((m, i) => assert.equal(m.version, i + 1, `migration ${i} has version ${m.version}`));
  for (let n = 1; n <= MIGRATIONS.length; n++) {
    const golden = readFileSync(new URL(`./fixtures/schema-v${n}.sql`, import.meta.url), 'utf8');
    const db = openDb(dbFile(), MIGRATIONS.slice(0, n));
    assert.equal(userVersion(db), n);
    assert.equal(schemaSql(db), golden, `test/fixtures/schema-v${n}.sql must equal the schema after migrations 1..${n}`);
    db.close();
  }
});

test('append-only holds on a RAW connection without recursive_triggers: REPLACE INTO / INSERT OR REPLACE / UPSERT change nothing', () => {
  const file = dbFile();
  const init = openDb(file, V1_ONLY);
  const ins = `INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at) VALUES (?, 0, 'claude', 's', 'e', '{"n":0}', 'x', 0, 0)`;
  init.prepare(ins).run('a');
  init.prepare(ins).run('b');
  init.close();
  const raw = new DatabaseSync(file);                       // no recursive_triggers, no openDb
  assert.equal((raw.prepare('PRAGMA recursive_triggers').get() as { recursive_triggers: number }).recursive_triggers, 0);
  const before = raw.prepare('SELECT seq, id, payload FROM events ORDER BY seq').all();
  for (const verb of ['INSERT OR REPLACE INTO', 'REPLACE INTO']) {
    assert.equal(raw.prepare(`${verb} events (id, at, app, session_id, event, payload, source, source_offset, ingested_at) VALUES ('a', 9, 'claude', 's', 'e', '{"n":9}', 'x', 0, 0)`).run().changes, 0, verb);
  }
  const upsert = (id: string) => raw.prepare(`INSERT INTO events (id, at, app, session_id, event, payload, source, source_offset, ingested_at) VALUES (?, 9, 'claude', 's', 'e', '{}', 'x', 0, 0)
    ON CONFLICT (id) DO UPDATE SET payload = '{"n":9}'`).run(id).changes;
  assert.equal(upsert('a'), 0, 'an upsert on an existing id is ignored before any update can run');
  assert.equal(upsert('fresh'), 1, 'a new id still inserts normally');
  assert.throws(() => raw.prepare("UPDATE OR REPLACE events SET payload = '{}' WHERE id = 'b'").run(), /append-only: UPDATE rejected/);
  assert.throws(() => raw.prepare("DELETE FROM events WHERE id = 'b'").run(), /append-only: DELETE rejected/);
  assert.deepEqual(raw.prepare("SELECT seq, id, payload FROM events WHERE id IN ('a', 'b') ORDER BY seq").all(), before);
  raw.close();
});

test('every migration keeps the append-only and FTS triggers: they exist unchanged at the current version', () => {
  const v1 = openDb(dbFile(), V1_ONLY);
  const cur = openDb(dbFile());
  const triggers = (db: DatabaseSync) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('events_no_replace', 'events_no_update', 'events_no_delete', 'records_ai', 'records_ad', 'records_au') ORDER BY name").all();
  assert.equal(triggers(v1).length, 6);
  assert.deepEqual(triggers(cur), triggers(v1), 'a later migration must not drop or rewrite these triggers');
  v1.close();
  cur.close();
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/db.test.ts`
Expected: FAIL — `ENOENT` for `fixtures/schema-v1.sql` / `ERR_MODULE_NOT_FOUND` for `../src/db.ts`.

- [ ] **Step 3: Write the schema**

**File: `packages/daemon/src/schema.ts`**

```ts
// packages/daemon/src/schema.ts — SQLite schema migrations (contract: m3-interfaces.md §3). The schema version is
// `PRAGMA user_version`.
// Migration-append rule (for M4+): a released migration is never edited; a later milestone appends
// `{ version: <previous + 1>, sql }` to MIGRATIONS (taking the next free number when it is implemented, and recording it
// in its contract), adds `test/fixtures/schema-v<N>.sql` as the golden for its version and a test that migrates up from
// the previous golden. The v1 golden (test/fixtures/schema-v1.sql) fails the build if migration 1 changes.
// `events` is APPEND-ONLY: `seq` (AUTOINCREMENT, never reused or renumbered, also not by VACUUM) is the cursor for
// consumers such as M6; triggers reject every UPDATE and DELETE, and `events_no_replace` turns ANY insert of an existing
// id into a no-op (also `INSERT OR REPLACE` / `REPLACE INTO` on a connection without `recursive_triggers`). Never
// insert `seq` explicitly or touch `sqlite_sequence`; only migrations may. A milestone that ever needs to delete events
// must append a migration that changes this rule, with Nilay's approval.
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
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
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
CREATE TRIGGER events_no_replace BEFORE INSERT ON events WHEN EXISTS (SELECT 1 FROM events WHERE id = NEW.id) BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only: UPDATE rejected');
END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only: DELETE rejected');
END;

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
  heartbeat_at INTEGER NOT NULL,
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
      rollbackQuietly(db);
      throw e;
    }
  }
  return { from, to: userVersion(db) };
}

export function openDb(file: string, migrations: readonly Migration[] = MIGRATIONS): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { timeout: 5000, enableForeignKeyConstraints: true });
  // recursive_triggers: rows removed by an `INSERT OR REPLACE` conflict also fire DELETE triggers, so the append-only
  // triggers on `events` cannot be bypassed that way.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA recursive_triggers = ON;');
  migrate(db, migrations);
  return db;
}

/** Roll back if a transaction is still open. SQLite rolls back by itself on some errors (e.g. SQLITE_FULL); an
 *  unconditional ROLLBACK would then throw "no transaction is active" and hide the original error. */
function rollbackQuietly(db: DatabaseSync): void {
  if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch { /* the original error is what matters */ } }
}

/** One write transaction. Never `await` inside `fn` (the connection is shared; see plan R5). */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    rollbackQuietly(db);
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
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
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
CREATE TRIGGER events_no_replace BEFORE INSERT ON events WHEN EXISTS (SELECT 1 FROM events WHERE id = NEW.id) BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only: UPDATE rejected');
END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only: DELETE rejected');
END;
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
  heartbeat_at INTEGER NOT NULL,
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
Expected: `ℹ pass 14`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole check**

Run: `npm run test:node`
Expected: exit 0; M1 baseline + 54.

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
- Modify: `packages/daemon/src/main.ts` (start the components), `packages/daemon/test/log.test.ts` (add the ingest-error test)
- Test: `packages/daemon/test/spool-fixtures.ts`, `ingest.test.ts`, `daemon-ingest.test.ts`

**Interfaces:**
- Consumes: `decodeFrame`, `encodeFrame` (`packages/core/src/frame.ts`); `eventId` (`ids.ts`); `isApp`, `App`
  (`types.ts`); `openDb`, `tx` (Task 3.2); `DaemonComponent`, `DaemonContext`, `startDaemon` (Task 3.1).
- Produces:
  - `checkSpoolRecord(obj): {ok:true, record: SpoolRecordV1, unknownKeys: string[]} | {ok:false, reason:'unknown-version'|'bad-schema', field}`;
    `record` is the allow-listed projection (D15); `SPOOL_KEYS`.
  - `ingestSpool(db, file, {batchLines?=1000, maxLineBytes?=1 MiB, readBytes?=4 MiB, maxLines?, now?, onCommit?}): IngestStats`
    (`{lines, inserted, duplicates, quarantined, offset, size, reset, more, unknownKeys}`); `spoolSource(file)` =
    `spool:<basename>`; quarantine reasons `truncated | bad-crc | bad-json | not-object | unknown-version | bad-schema | too-long`.
  - `createIngestService({db, file, log, intervalMs?=1000, maxLinesPerPass?=2000, canWrite?, onWriteError?})` →
    component `ingest` with `runOnce(): IngestStats | null` (never throws).
  - `hubComponents(opts?)` → component factory for `startDaemon` (this task: `db`, `ingest`).
  - Status: `components.db = {schemaVersion, file}`, `components.ingest = {inserted, duplicates, quarantined,
    unknownKeys, passes, skippedReadOnly, errors, offset, lagBytes, backlog, lastPassAt}`.

Spool format: M2 contract `m2-formats.md` §1 (draft v2; §1 unchanged since v1): `HubEvent` + `decision`, `reason`,
`paths`, `clone`, `flags`, `hook`. Required keys are type-checked; unknown extra keys are counted and not stored;
`v ≠ 1` is quarantined (`unknown-version`) with its sample, never dropped silently.

- [ ] **Step 1: Write the synthetic spool fixtures**

**File: `packages/daemon/test/spool-fixtures.ts`**

```ts
// packages/daemon/test/spool-fixtures.ts — synthetic spool lines in the M2 spool record v1 shape (fake data only).
// Task 3.6 adds a deterministic stub adapter for the crash harness.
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
every quarantine reason, replaced file, too-long line, allow-listed payload, capped passes)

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
  assert.deepEqual(ingestSpool(db, file), { lines: 0, inserted: 0, duplicates: 0, quarantined: 0, offset: 0, size: 0, reset: false, more: false, unknownKeys: 0 });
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
  const order = (db.prepare('SELECT id, source_offset FROM events ORDER BY seq').all() as { id: string; source_offset: number }[]);
  assert.deepEqual(order.map((r) => r.id), [idOf({ seq: 7 }), idOf({ seq: 8 })], 'seq follows spool order; the first copy wins');
  assert.equal(order[0].source_offset, 0);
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

test('unknown keys are counted and NOT stored: the payload is an allow-listed projection of the contract keys', () => {
  const { file, db } = setup();
  const rec = { ...spoolRecord({ seq: 1 }), command: 'LAB_CANARY_SHOULD_NOT_BE_STORED',
    session: { app: 'claude', sessionId: 'fake-session-1', transcriptPath: null, prompt: 'LAB_CANARY_NESTED' } };
  writeFileSync(file, encodeFrame(rec));
  const s = ingestSpool(db, file);
  assert.equal(s.inserted, 1);
  assert.equal(s.unknownKeys, 1);
  const payload = (db.prepare('SELECT payload FROM events').get() as { payload: string }).payload;
  assert.doesNotMatch(payload, /LAB_CANARY/);
  assert.deepEqual(JSON.parse(payload), spoolRecord({ seq: 1 }));
});

test('maxLines caps one pass at a commit boundary and reports more; the next pass continues exactly there', () => {
  const { file, db } = setup();
  writeFileSync(file, Array.from({ length: 25 }, (_, i) => spoolLine({ seq: i })).join(''));
  const commits: number[] = [];
  const a = ingestSpool(db, file, { maxLines: 10, batchLines: 4, onCommit: (o) => commits.push(o) });
  assert.equal(a.lines, 10);
  assert.equal(a.more, true);
  assert.equal(commits.length, 3, 'batches of 4, 4, then 2 at the cap');
  assert.equal(commits[commits.length - 1], a.offset);
  const b = ingestSpool(db, file, { maxLines: 10 });
  const c = ingestSpool(db, file, { maxLines: 10 });
  assert.deepEqual([b.inserted, b.more, c.inserted, c.more], [10, true, 5, false]);
  assert.equal((db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n, 25);
});
```

- [ ] **Step 3: Run them to verify they fail**

Run: `node --test packages/daemon/test/ingest.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../src/ingest.ts`.

- [ ] **Step 4: Implement the record check and the ingester**

**File: `packages/daemon/src/spool-record.ts`**

```ts
// packages/daemon/src/spool-record.ts — validation of one decoded spool line against the M2 spool record v1
// (NOTES/contracts/m2-formats.md §1, draft v2, 2026-11-13; §1 unchanged since v1). Required keys are type-checked; unknown extra keys are
// tolerated, counted and NOT stored (allow-listed projection). A line that fails is quarantined, never ingested.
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

export const SPOOL_KEYS = Object.freeze(['v', 'id', 'at', 'app', 'session', 'event', 'worktree', 'cwd', 'tool', 'shape', 'decision',
  'reason', 'paths', 'clone', 'flags', 'hook'] as const);
const KEYSET = new Set<string>(SPOOL_KEYS);

/** `record` is an allow-listed projection: only the contract keys (and only app/sessionId/transcriptPath inside
 *  `session`, pid/durMs inside `hook`), so an unexpected content-bearing key can never reach the database. */
export type SpoolCheck =
  | { ok: true; record: SpoolRecordV1; unknownKeys: string[] }
  | { ok: false; reason: 'unknown-version' | 'bad-schema'; field: string };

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
  const sess = s as { app: App; sessionId: string; transcriptPath: string | null };
  const hook = x.hook as { pid: number; durMs: number };
  const record = {
    v: 1, id: x.id, at: x.at, app: x.app, session: { app: sess.app, sessionId: sess.sessionId, transcriptPath: sess.transcriptPath },
    event: x.event, worktree: x.worktree, cwd: x.cwd, tool: x.tool, shape: x.shape, decision: x.decision, reason: x.reason,
    paths: x.paths, clone: x.clone, flags: x.flags, hook: { pid: hook.pid, durMs: hook.durMs },
  } as SpoolRecordV1;
  return { ok: true, record, unknownKeys: Object.keys(x).filter((k) => !KEYSET.has(k)) };
}
```

**File: `packages/daemon/src/ingest.ts`**

```ts
// packages/daemon/src/ingest.ts — spool ingester (master plan 3.3, spec §8). Reads complete lines after the stored byte
// offset, verifies the CRC frame and the M2 record schema, quarantines bad lines (counted, never parsed as events),
// drops duplicate event ids, and commits events + quarantine rows + the new offset in ONE transaction per batch, so a
// crash at any point either keeps a whole batch or none of it. A trailing partial line (no "\n" yet) is left for the
// next pass. The spool file is opened read-only and never truncated, rotated or deleted here.
// `maxLines` caps one pass (the service then yields to the event loop and continues), so a large backlog never blocks
// the RPC socket. Only the contract keys of each record are stored (allow-listed projection); unknown keys are counted.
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
  maxLines?: number;        // stop after this many lines (at a commit boundary) and report more = true (default: no cap)
  now?: () => number;
  onCommit?: (offset: number) => void;   // called after each committed batch (crash harness)
}
export interface IngestStats {
  lines: number; inserted: number; duplicates: number; quarantined: number;
  offset: number; size: number; reset: boolean; more: boolean; unknownKeys: number;
}
export type QuarantineReason = 'truncated' | 'bad-crc' | 'bad-json' | 'not-object' | 'unknown-version' | 'bad-schema' | 'too-long';

export const spoolSource = (file: string) => `spool:${basename(file)}`;
const SAMPLE_BYTES = 4096;
const NL = 0x0a;

type Bad = { kind: 'bad'; offset: number; length: number; sha256: string; sample: string; reason: QuarantineReason };
type Item = { kind: 'event'; offset: number; rec: SpoolRecordV1; unknownKeys: number } | Bad | { kind: 'skip' };

const bad = (bytes: Buffer, offset: number, reason: QuarantineReason): Bad => ({
  kind: 'bad', offset, length: bytes.length, reason,
  sha256: createHash('sha256').update(bytes).digest('hex'), sample: bytes.subarray(0, SAMPLE_BYTES).toString('utf8'),
});

function classify(bytes: Buffer, offset: number, maxLineBytes: number): Item {
  if (bytes.length > maxLineBytes) return bad(bytes, offset, 'too-long');
  const d = decodeFrame<Record<string, unknown>>(bytes.toString('utf8'));
  if (!d.ok) return d.reason === 'empty' ? { kind: 'skip' } : bad(bytes, offset, d.reason);
  const c = checkSpoolRecord(d.value);
  return c.ok ? { kind: 'event', offset, rec: c.record, unknownKeys: c.unknownKeys.length } : bad(bytes, offset, c.reason);
}

export function ingestSpool(db: DatabaseSync, file: string, opts: IngestOptions = {}): IngestStats {
  const batchLines = opts.batchLines ?? 1000;
  const maxLineBytes = opts.maxLineBytes ?? 1024 * 1024;
  const readBytes = Math.max(opts.readBytes ?? 4 * 1024 * 1024, maxLineBytes + 1);
  const now = opts.now ?? Date.now;
  const source = spoolSource(file);
  const maxLines = opts.maxLines ?? Number.POSITIVE_INFINITY;
  const stats: IngestStats = { lines: 0, inserted: 0, duplicates: 0, quarantined: 0, offset: 0, size: 0, reset: false, more: false, unknownKeys: 0 };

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
            stats.unknownKeys += it.unknownKeys;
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
      opts.onCommit?.(newOffset);
    };

    if (stats.reset) commit([], 0);
    const buf = Buffer.allocUnsafe(readBytes);
    let pending: Item[] = [];
    let pendingEnd = offset;
    let capped = false;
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
        if (pending.length >= batchLines || stats.lines >= maxLines) { commit(pending, pendingEnd + start); pending = []; }
        if (stats.lines >= maxLines) { capped = true; break; }
      }
      if (capped) { stats.more = pendingEnd + start < stats.size; break; }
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
Expected: `ℹ pass 13`, `ℹ fail 0`, and a line `# 100k lines ingested in <n> ms` (≈ 2–2.5 s on the dev Mac).

- [ ] **Step 6: Write the failing daemon integration tests** ("no event lost while the daemon is down"; socket
responsive during a 100 k-line backlog) and add the ingest-error test to the logger tests (replace the file)

**File: `packages/daemon/test/daemon-ingest.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { daemonPaths } from '../src/daemon-paths.ts';
import { SCHEMA_VERSION } from '../src/schema.ts';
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
  assert.equal(st.components.db.schemaVersion, SCHEMA_VERSION);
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

test('the socket answers during a 100 k-line backlog: first ping soon after start, every ping < 500 ms while ingesting', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  mkdirSync(p.spool, { recursive: true });
  writeFileSync(p.spoolFile, Array.from({ length: 100_000 }, (_, i) => spoolLine({ seq: i, sessionId: `fake-session-${i % 50}` })).join(''));
  const t0 = Date.now();
  const d = spawnDaemon(home);
  try {
    await waitForPing(p.socket, 5000);
    const firstPingMs = Date.now() - t0;
    const latencies: number[] = [];
    let sawBacklog = false;
    for (;;) {
      const t = Date.now();
      const st = await rpcCall(p.socket, 'status', {}, 2000) as { components: { ingest: { inserted?: number; backlog?: boolean; state?: string } } };
      latencies.push(Date.now() - t);
      const ing = st.components.ingest;
      if (ing.state === 'starting' || ing.backlog) sawBacklog = true;
      if (ing.inserted === 100_000) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    console.log(`# first ping ${firstPingMs} ms after spawn; ${latencies.length} status calls during ingest, max ${Math.max(...latencies)} ms`);
    assert.ok(sawBacklog, 'status was observed while the backlog was still being ingested');
    assert.ok(firstPingMs < 2000, `first ping took ${firstPingMs} ms`);
    assert.ok(Math.max(...latencies) < 500, `a status call took ${Math.max(...latencies)} ms`);
  } finally {
    d.child.kill('SIGTERM');
  }
  assert.equal(await d.exited, 0);
});
```

**File: `packages/daemon/test/log.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createIngestService } from '../src/ingest-service.ts';
import { createLogger } from '../src/log.ts';
import { tempHome } from './helpers.ts';

test('logger writes one JSON object per line with level, msg, pid and fields', () => {
  const file = join(tempHome(), 'logs', 'aihubd.log');
  const log = createLogger(file, () => 0);
  log.log('info', 'hello', { n: 1 });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { at: '1970-01-01T00:00:00.000Z', level: 'info', msg: 'hello', pid: process.pid, n: 1 });
  assert.equal(log.dropped(), 0);
});

test('an unwritable log never throws: the line is dropped and counted (stand-in for ENOSPC)', () => {
  const dir = join(tempHome(), 'logs', 'aihubd.log');
  mkdirSync(dir, { recursive: true });               // the log path is a directory → EISDIR on every append
  const log = createLogger(dir);
  assert.doesNotThrow(() => log.log('error', 'disk mode', { to: 'read-only' }));
  assert.equal(log.dropped(), 1);
});

test('an ingest error while logging is broken does not escape runOnce (no crash-loop)', () => {
  const home = tempHome();
  const logDir = join(home, 'logs', 'aihubd.log');
  mkdirSync(logDir, { recursive: true });
  const log = createLogger(logDir);
  const spoolDir = join(home, 'spool', 'events.ndjson');
  mkdirSync(spoolDir, { recursive: true });           // reading a directory as the spool throws EISDIR
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  let reported = 0;
  const ing = createIngestService({ db, file: spoolDir, log, onWriteError: () => { reported++; throw new Error('handler bug'); } });
  assert.doesNotThrow(() => assert.equal(ing.runOnce(), null));
  assert.equal(reported, 1);
  assert.equal(ing.status().errors, 1);
  assert.equal(log.dropped(), 1);
});

test('size cap: past maxBytes one "cap reached" line is written, then lines are dropped and counted; a new logger on a full file stays capped', () => {
  const file = join(tempHome(), 'logs', 'aihubd.log');
  const log = createLogger(file, () => 0, 2000);
  for (let i = 0; i < 200; i++) log.log('info', 'ingest', { inserted: i });
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => /cap reached/.test(l.msg)).length, 1);
  assert.ok(statSync(file).size <= 2000 + 200, `file is ${statSync(file).size} bytes`);
  assert.equal(log.capped(), true);
  assert.equal(log.dropped() + lines.length - 1, 200, 'every line is either written or counted');
  const again = createLogger(file, () => 0, 2000);
  again.log('info', 'started', {});
  assert.equal(again.capped(), true);
  assert.equal(again.dropped(), 1);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, lines.length, 'nothing more written');
});
```

- [ ] **Step 7: Run them to verify they fail**

Run: `node --test packages/daemon/test/daemon-ingest.test.ts packages/daemon/test/log.test.ts`
Expected: FAIL — `status` has no `components.db` (the daemon starts no components yet); `ERR_MODULE_NOT_FOUND` for
`../src/ingest-service.ts`.

- [ ] **Step 8: Implement the ingest service and the component list, and start them from `main.ts`**

**File: `packages/daemon/src/ingest-service.ts`**

```ts
// packages/daemon/src/ingest-service.ts — runs ingestSpool shortly after start and every intervalMs; never overlaps
// itself; each pass is capped (maxLinesPerPass) and a backlog continues on the next event-loop turn (setImmediate), so
// RPC calls are answered between passes. Pauses while the disk monitor forbids writes; reports write failures
// (e.g. SQLITE_FULL) so the monitor can enter read-only. Never throws out of a timer callback.
import type { DatabaseSync } from 'node:sqlite';
import type { DaemonComponent } from './daemon.ts';
import { ingestSpool } from './ingest.ts';
import type { IngestStats } from './ingest.ts';
import type { Logger } from './log.ts';

export interface IngestServiceOptions {
  db: DatabaseSync; file: string; log: Logger; intervalMs?: number; maxLinesPerPass?: number;
  canWrite?: () => boolean; onWriteError?: (e: unknown) => void;
}

export function createIngestService(o: IngestServiceOptions): DaemonComponent & { runOnce(): IngestStats | null } {
  const totals = { inserted: 0, duplicates: 0, quarantined: 0, unknownKeys: 0, passes: 0, skippedReadOnly: 0, errors: 0 };
  let last: IngestStats | null = null;
  let lastAt: number | null = null;
  let timer: NodeJS.Timeout | null = null;
  let pending: NodeJS.Immediate | null = null;
  let stopped = false;
  const runOnce = (): IngestStats | null => {
    try {
      if (o.canWrite && !o.canWrite()) { totals.skippedReadOnly++; return null; }
      const s = ingestSpool(o.db, o.file, { maxLines: o.maxLinesPerPass ?? 2000 });
      totals.passes++;
      totals.inserted += s.inserted; totals.duplicates += s.duplicates; totals.quarantined += s.quarantined; totals.unknownKeys += s.unknownKeys;
      if (s.inserted + s.quarantined + s.duplicates > 0 || s.reset) {
        o.log.log('info', 'ingest', { inserted: s.inserted, duplicates: s.duplicates, quarantined: s.quarantined, offset: s.offset, reset: s.reset });
      }
      last = s;
      lastAt = Date.now();
      return s;
    } catch (e) {
      totals.errors++;
      o.log.log('error', 'ingest failed', { error: (e as Error).message });
      try { o.onWriteError?.(e); } catch { /* never escape */ }
      return null;
    }
  };
  // run passes back to back while a backlog remains, yielding to the event loop between passes
  const drain = () => {
    pending = null;
    if (stopped) return;
    const s = runOnce();
    if (s?.more && !stopped) pending = setImmediate(drain);
  };
  return {
    name: 'ingest',
    runOnce,
    start() {
      pending = setImmediate(drain);
      timer = setInterval(() => { if (!pending) drain(); }, o.intervalMs ?? 1000);
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (pending) clearImmediate(pending);
      timer = null; pending = null;
    },
    status() {
      return { ...totals, offset: last?.offset ?? 0, lagBytes: last ? last.size - last.offset : 0, backlog: pending !== null, lastPassAt: lastAt };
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
// packages/daemon/src/main.ts — `aihubd` entry point. Exit codes: 0 stopped by signal, 3 already running, 4 restart guard
// tripped, 5 start failure the guard could not record, 1 other start failure or crash. Under launchd (AIHUB_LAUNCHD=1,
// set by the plist) "already running", "restart guard tripped", an uncounted start failure (lock or guard file
// unwritable: full disk, EROFS, damaged run dir) and a configuration error (bad AIHUB_HOME / socket path) all exit 0,
// each after ONE stderr line, so KeepAlive {SuccessfulExit:false} never respawns a process that cannot succeed. Other
// start failures and crashes exit 1 and are counted by the restart guard (5 in 10 min or 20 in 24 h stops the loop);
// a crash writes one stderr line, not a stack trace. `--reset-restart-guard` clears a tripped guard (manual recovery).
// Task 3.5 adds configurable disk thresholds.
import { hubHome } from '../../core/src/paths.ts';
import { IdentityUnavailableError, startDaemon } from './daemon.ts';
import { daemonPaths } from './daemon-paths.ts';
import { AlreadyRunningError } from './lock.ts';
import { CrashLoopError, installCrashHandler, UncountedStartError } from './restart-guard.ts';
import { DAEMON_NODE_FLAGS, loadPeerReader } from './peercred.ts';
import { hubComponents } from './services.ts';

installCrashHandler();
const underLaunchd = process.env.AIHUB_LAUNCHD === '1';
const reset = process.argv.includes('--reset-restart-guard');

let home: string;
try {
  home = hubHome();
  daemonPaths(home);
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
  const d = await startDaemon({ home, resetRestartGuard: reset, peerReader, requirePeerIdentity: true, components: hubComponents() });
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
```

- [ ] **Step 9: Run the daemon tests to verify they pass**

Run: `node --test packages/daemon/test/daemon-ingest.test.ts packages/daemon/test/daemon.test.ts packages/daemon/test/log.test.ts`
Expected: `ℹ pass 17`, `ℹ fail 0`, and a line `# first ping <n> ms after spawn; … max <m> ms` (n ≈ 150–200, m < 500).

- [ ] **Step 10: Run the whole check**

Run: `npm run test:node`
Expected: exit 0; M1 baseline + 70.

- [ ] **Step 11: Commit**

```bash
git add packages/daemon/src/spool-record.ts packages/daemon/src/ingest.ts packages/daemon/src/ingest-service.ts packages/daemon/src/services.ts packages/daemon/src/main.ts packages/daemon/test/spool-fixtures.ts packages/daemon/test/ingest.test.ts packages/daemon/test/daemon-ingest.test.ts packages/daemon/test/log.test.ts
git commit -m "feat(daemon): crash-safe spool ingester with CRC verify, quarantine, dedupe and transactional offsets

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3.4: Reconciler loop over the `Adapter` interface (in-memory stub adapter)

**Files:**
- Create: `packages/daemon/src/canonical.ts`, `packages/daemon/src/adapter.ts`, `packages/daemon/src/reconciler.ts`
- Modify: `packages/daemon/src/services.ts` (add the reconciler)
- Test: `packages/daemon/test/reconciler.test.ts`

**Interfaces:**
- Consumes: `openDb`, `tx` (3.2); `DaemonComponent` (3.1); `App` (core types).
- Produces (contract `m3-interfaces.md` §2):
  - `canonicalPath(p)` (realpath of the nearest existing ancestor + the rest; throws on any error but ENOENT);
    `isInside(p, root)` (case-folded).
  - `interface Adapter { app; storeRoot; mode?: 'normal'|'lab-only'; formatFingerprint(); listSessions(since);
    sessionMeta(sessionId); readRecords(sessionId, fromOffset, limit) }` with `AdapterSession {sessionId, updatedAt}`,
    `SessionMeta {app, sessionId, cwd, transcriptPath, startedAt, endedAt}`, `AdapterRecord {recordId, offset, at, kind,
    text}`, `RecordBatch {records, nextOffset}`, `RecordKind = 'user'|'assistant'|'tool_use'|'tool_result'|'plan'|'meta'|'unknown'`.
  - `assertStoreRootAllowed(root, {home?, gateOpen?})` (throws `StoreRootRefusedError`), `overlapsRealStore(root, home?)`,
    `realStoreRoots(home?)`, `isLabCwd(cwd, labRoot?)`, `DEFAULT_LAB_ROOT`, `historyGateOpen()` (always `false` in M3;
    M5.7 replaces it).
  - `StubAdapter(app, storeRoot, mode?)` with `addSession`, `addRecord`, `endSession`, `calls`.
  - `createReconciler({db, adapters, log, now?, intervalMs?=30000, idleAfterMs?=300000, interruptAfterMs?=1800000,
    batchLimit?=500, maxBatchesPerSession?=20, lookbackMs?, canWrite?, onWriteError?, storeRootOpts?, labRoot?})` →
    component `reconciler` with `tick(): Promise<TickResult>` (`{sessions, records, idled, interrupted, skipped, notLab}`);
    `adapterSource(app, sessionId)` = `adapter:<app>:<sessionId>`.
  - Status: `components.reconciler = {ticks, records, errors, notLab, lastTickAt, adapters: ["<app>:<mode>"], intervalMs}`.

The real-adapter "no hooks, ingested ≤ 60 s" check is Task 4.7, not here.

- [ ] **Step 1: Write the failing reconciler tests** (next-tick ingest, offsets, metadata-only, backlog, idle /
interrupted, no overlap, read-only skip, root guard incl. fail-closed and case-folded cases, lab-only adapter, revive)

**File: `packages/daemon/test/reconciler.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { assertStoreRootAllowed, isLabCwd, overlapsRealStore, StoreRootRefusedError, StubAdapter } from '../src/adapter.ts';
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
  assert.deepEqual(await rec.tick(), { sessions: 1, records: 1, idled: 0, interrupted: 0, skipped: false, notLab: 0 });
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

test('store-root guard fails closed: a not-yet-existing path under a symlink into a real store, and an unresolvable (ELOOP) path', () => {
  const fakeHome = tempHome();
  mkdirSync(join(fakeHome, '.claude'));
  const other = tempHome();
  symlinkSync(join(fakeHome, '.claude'), join(other, 'link'));
  assert.throws(() => assertStoreRootAllowed(join(other, 'link', 'projects', 'not-yet'), { home: fakeHome }), StoreRootRefusedError);
  const loopDir = tempHome();
  symlinkSync(join(loopDir, 'loop'), join(loopDir, 'loop'));    // ELOOP: realpath fails with something other than ENOENT
  assert.match(overlapsRealStore(join(loopDir, 'loop', 'x'), fakeHome) ?? '', /unresolvable/);
});

test('store-root guard: the lexical check is case-folded (catches ~/.CLAUDE before any file-system call)', () => {
  const fakeHome = join(tempHome(), 'never-created-home');      // does not exist: only the lexical check can refuse it
  assert.throws(() => assertStoreRootAllowed(join(fakeHome, '.CLAUDE', 'projects'), { home: fakeHome }), StoreRootRefusedError);
  assert.throws(() => assertStoreRootAllowed(join(fakeHome, 'Library', 'application support', 'cursor'), { home: fakeHome }), StoreRootRefusedError);
});

test('isLabCwd: inside the lab (also not yet existing), not outside, not via a symlink from outside, not missing', () => {
  const lab = tempHome();
  mkdirSync(join(lab, 'run-1', 'repo'), { recursive: true });
  const outside = tempHome();
  symlinkSync(join(lab, 'run-1'), join(outside, 'into-lab'));
  assert.equal(isLabCwd(join(lab, 'run-1', 'repo'), lab), true);
  assert.equal(isLabCwd(join(lab, 'run-2', 'not-yet'), lab), true);
  assert.equal(isLabCwd(outside, lab), false);
  assert.equal(isLabCwd(join(outside, 'into-lab', 'repo'), lab), false, 'symlink from outside into the lab');
  assert.equal(isLabCwd(null, lab), false);
  assert.equal(isLabCwd('relative/path', lab), false);
});

test('lab-only adapter on a (fake) real store root: constructed; only lab-cwd sessions are opened, others never read', async () => {
  const fakeHome = tempHome();
  const lab = tempHome();
  mkdirSync(join(lab, 'repo'));
  const outside = tempHome();
  symlinkSync(lab, join(outside, 'lab-link'));
  const root = join(fakeHome, '.claude', 'projects');
  const db = openDb(join(tempHome(), 'db.sqlite'));
  const normal = new StubAdapter('claude', root);
  assert.throws(() => createReconciler({ db, adapters: [normal], log: nullLogger, storeRootOpts: { home: fakeHome } }), StoreRootRefusedError);
  const stub = new StubAdapter('claude', root, 'lab-only');
  for (const [id, cwd] of [['lab', join(lab, 'repo')], ['outside', outside], ['via-link', join(outside, 'lab-link', 'repo')], ['no-cwd', null]] as const) {
    stub.addSession(id, { cwd });
    stub.addRecord(id, { recordId: 'r1', at: 1, kind: 'user', text: null });
  }
  const rec = createReconciler({ db, adapters: [stub], log: nullLogger, storeRootOpts: { home: fakeHome }, labRoot: lab });
  const r = await rec.tick();
  assert.equal(r.records, 1);
  assert.equal(r.notLab, 3);
  assert.deepEqual(stub.calls.filter((c) => c.startsWith('read:')), ['read:lab:0'], 'non-lab sessions are never read');
  assert.deepEqual((db.prepare('SELECT session_id FROM sessions').all() as { session_id: string }[]).map((x) => x.session_id), ['lab']);
});

test('a session ended via the spool and revived by newer adapter activity is active with ended_at cleared', async () => {
  const now = { t: MIN };
  const { db, stub, rec } = setup(now);
  db.prepare("INSERT INTO sessions (app, session_id, state, first_seen_at, last_activity_at, ended_at, updated_at) VALUES ('claude', 'fake-r', 'ended', 0, 100, 100, 0)").run();
  stub.addSession('fake-r');
  stub.addRecord('fake-r', { recordId: 'r1', at: 200, kind: 'user', text: null });
  await rec.tick();
  assert.deepEqual({ ...session(db, 'fake-r') }, { state: 'active', cwd: null, last_activity_at: 200, ended_at: null });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/reconciler.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../src/adapter.ts`.

- [ ] **Step 3: Implement canonical paths, the adapter contract, the guard and the stub**

**File: `packages/daemon/src/canonical.ts`**

```ts
// packages/daemon/src/canonical.ts — canonical path of a possibly-missing path: realpath of the nearest existing
// ancestor plus the remaining components. Fails closed: any error other than "does not exist" throws.
import { realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export function canonicalPath(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...rest.reverse());
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      const parent = dirname(cur);
      if (parent === cur) throw e;
      rest.push(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cur = parent;
    }
  }
}

/** Case-folded containment (APFS is case-insensitive by default, so fold both sides). */
export const isInside = (p: string, root: string): boolean => {
  const a = p.toLowerCase();
  const b = root.toLowerCase();
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
};
```

**File: `packages/daemon/src/adapter.ts`**

```ts
// packages/daemon/src/adapter.ts — the read-only Adapter contract (master plan 4.1; contract m3-interfaces.md §2), the
// store-root guard and the lab-session check. M3 ships only an in-memory stub; M4 provides the real adapters.
// While the 5.7 history gate is closed:
//   - an adapter in mode 'normal' whose root overlaps a real app store is refused at reconciler construction;
//   - an adapter in mode 'lab-only' may sit on a real store root, but the reconciler opens a session's records only if
//     its recorded cwd is a lab cwd (spec §7.5) — checked from sessionMeta before readRecords; M4 adapters re-check it
//     inside readRecords (two layers, both must allow).
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { App } from '../../core/src/types.ts';
import { canonicalPath, isInside } from './canonical.ts';

export interface AdapterSession { sessionId: string; updatedAt: number }
export interface SessionMeta {
  app: App; sessionId: string; cwd: string | null; transcriptPath: string | null;
  startedAt: number | null; endedAt: number | null;
}
export type RecordKind = 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'plan' | 'meta' | 'unknown';
export interface AdapterRecord { recordId: string; offset: number; at: number; kind: RecordKind; text: string | null }
export interface RecordBatch { records: AdapterRecord[]; nextOffset: number }
export type AdapterMode = 'normal' | 'lab-only';

export interface Adapter {
  readonly app: App;
  readonly storeRoot: string;
  /** 'lab-only': may read a real store root while the gate is closed, lab-cwd sessions only. Default 'normal'. */
  readonly mode?: AdapterMode;
  /** Stable string describing the store format version the adapter understands (drift detection, M4.5). */
  formatFingerprint(): Promise<string>;
  /** Sessions with activity at or after `since` (epoch ms). */
  listSessions(since: number): Promise<AdapterSession[]>;
  sessionMeta(sessionId: string): Promise<SessionMeta>;
  /** Records after `fromOffset` (an adapter-defined monotonic position; 0 = start), at most `limit`. */
  readRecords(sessionId: string, fromOffset: number, limit: number): Promise<RecordBatch>;
}

export class StoreRootRefusedError extends Error {}

/** Real app stores (spec §3), for both $HOME and the account's home directory. Nothing here touches the disk. */
export function realStoreRoots(home?: string): string[] {
  const homes = home !== undefined ? [home] : [...new Set([homedir(), userInfo().homedir])];
  return homes.flatMap((h) => [join(h, '.claude'), join(h, '.codex'), join(h, '.cursor'), join(h, 'Library', 'Application Support', 'Cursor')]);
}

export const DEFAULT_LAB_ROOT = join(homedir(), 'Developer', 'aihub-lab');

/** M3: the 5.7 gate does not exist yet, so it is always closed. M5.7 replaces this with the gate-file check. */
export const historyGateOpen = (): boolean => false;

export interface GuardOptions { home?: string; gateOpen?: () => boolean }

/** True when `root` is inside, equal to, or a parent of a real store. Lexical (case-folded) check first, so a real
 *  store path is recognised before any file-system call; then the canonical path (nearest existing ancestor). Fails
 *  closed: if the canonical path cannot be computed for any reason other than "missing", the root counts as real. */
export function overlapsRealStore(root: string, home?: string): string | null {
  const roots = realStoreRoots(home);
  const lexical = resolve(root);
  const overlap = (p: string) => roots.find((r) => isInside(p, r) || isInside(r, p)) ?? null;
  const lex = overlap(lexical);
  if (lex) return lex;
  let canon: string;
  try { canon = canonicalPath(lexical); } catch { return `unresolvable path ${lexical}`; }
  return overlap(canon);
}

export function assertStoreRootAllowed(storeRoot: string, opts: GuardOptions = {}): void {
  if ((opts.gateOpen ?? historyGateOpen)()) return;
  const hit = overlapsRealStore(storeRoot, opts.home);
  if (hit) throw new StoreRootRefusedError(`store root ${storeRoot} overlaps a real app store (${hit}); refused while the history gate (5.7) is closed`);
}

/** Spec §7.5 lab session: the recorded cwd is lexically inside the lab root AND its canonical path is inside the lab
 *  root's canonical path (a symlink from outside into the lab, a missing cwd, or an unresolvable one → not a lab cwd). */
export function isLabCwd(cwd: string | null, labRoot: string = DEFAULT_LAB_ROOT): boolean {
  if (cwd === null || cwd === '' || !isAbsolute(cwd)) return false;
  if (!isInside(resolve(cwd), resolve(labRoot))) return false;
  try { return isInside(canonicalPath(cwd), canonicalPath(labRoot)); } catch { return false; }
}

/** In-memory adapter for tests (synthetic data only). */
export class StubAdapter implements Adapter {
  readonly app: App;
  readonly storeRoot: string;
  readonly mode: AdapterMode;
  sessions = new Map<string, { meta: SessionMeta; records: AdapterRecord[]; updatedAt: number }>();
  calls: string[] = [];
  constructor(app: App, storeRoot: string, mode: AdapterMode = 'normal') { this.app = app; this.storeRoot = storeRoot; this.mode = mode; }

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
// Gate closed: a 'normal' adapter on a real store root is refused at construction; a 'lab-only' adapter is accepted,
// and each of its sessions is opened only if sessionMeta().cwd is a lab cwd (skipped unopened otherwise).
// The first tick runs unawaited from start(), so the daemon's socket is never held up by a long first sweep.
import type { DatabaseSync } from 'node:sqlite';
import { assertStoreRootAllowed, DEFAULT_LAB_ROOT, historyGateOpen, isLabCwd } from './adapter.ts';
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
  labRoot?: string;           // default ~/Developer/aihub-lab
}
export interface TickResult { sessions: number; records: number; idled: number; interrupted: number; skipped: boolean; notLab: number }

export const adapterSource = (app: string, sessionId: string) => `adapter:${app}:${sessionId}`;

export function createReconciler(o: ReconcilerOptions): DaemonComponent & { tick(): Promise<TickResult> } {
  const now = o.now ?? Date.now;
  const intervalMs = o.intervalMs ?? 30_000;
  const idleAfter = o.idleAfterMs ?? 5 * 60_000;
  const interruptAfter = o.interruptAfterMs ?? 30 * 60_000;
  const limit = o.batchLimit ?? 500;
  const maxBatches = o.maxBatchesPerSession ?? 20;
  const lookback = o.lookbackMs ?? 2 * intervalMs;
  const gateOpen = o.storeRootOpts?.gateOpen ?? historyGateOpen;
  const labRoot = o.labRoot ?? DEFAULT_LAB_ROOT;
  for (const a of o.adapters) if ((a.mode ?? 'normal') === 'normal') assertStoreRootAllowed(a.storeRoot, o.storeRootOpts);   // refuse before any read

  const lastListAt = new Map<Adapter, number>();
  let running: Promise<TickResult> | null = null;
  let timer: NodeJS.Timeout | null = null;
  const totals = { ticks: 0, records: 0, errors: 0, notLab: 0, lastTickAt: null as number | null };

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
      ended_at = CASE WHEN excluded.ended_at IS NOT NULL THEN excluded.ended_at
                      WHEN excluded.last_activity_at > sessions.last_activity_at THEN NULL ELSE sessions.ended_at END,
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
      if (a.mode === 'lab-only' && !gateOpen() && !isLabCwd(meta.cwd, labRoot)) { r.notLab++; continue; }   // never opened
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
    const r: TickResult = { sessions: 0, records: 0, idled: 0, interrupted: 0, skipped: false, notLab: 0 };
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
    totals.notLab += r.notLab;
    totals.lastTickAt = t;
    if (r.records + r.idled + r.interrupted > 0) o.log.log('info', 'reconcile', { sessions: r.sessions, records: r.records, idled: r.idled, interrupted: r.interrupted });
    return r;
  }

  const tick = (): Promise<TickResult> => {
    if (running) return running.then(() => ({ sessions: 0, records: 0, idled: 0, interrupted: 0, skipped: true, notLab: 0 }));
    running = runTick()
      .catch((e) => { totals.errors++; o.log.log('error', 'reconcile tick failed', { error: (e as Error).message }); return { sessions: 0, records: 0, idled: 0, interrupted: 0, skipped: true, notLab: 0 }; })
      .finally(() => { running = null; });
    return running;
  };

  return {
    name: 'reconciler',
    tick,
    start() {
      void tick();
      timer = setInterval(() => { void tick(); }, intervalMs);
    },
    async stop() { if (timer) clearInterval(timer); timer = null; if (running) await running; },
    status() { return { ...totals, adapters: o.adapters.map((a) => `${a.app}:${a.mode ?? 'normal'}`), intervalMs }; },
  };
}
```

- [ ] **Step 5: Add the reconciler to the daemon's components** (replace `services.ts`)

**File: `packages/daemon/src/services.ts`**

```ts
// packages/daemon/src/services.ts — the daemon's components, in start order: db → ingest → reconciler
// (stopped in reverse). M3 registers no real adapters: M4 passes them in (Task 4.7). Task 3.5 adds the disk monitor.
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
Expected: `ℹ pass 14`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole check**

Run: `npm run test:node`
Expected: exit 0; M1 baseline + 82.

- [ ] **Step 8: Commit**

```bash
git add packages/daemon/src/canonical.ts packages/daemon/src/adapter.ts packages/daemon/src/reconciler.ts packages/daemon/src/services.ts packages/daemon/test/reconciler.test.ts
git commit -m "feat(daemon): reconciler over the Adapter interface with stub adapter, store-root guard and lab-only mode

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3.5: Disk monitor and degraded modes (thin / pinned-only / read-only)

**Files:**
- Create: `packages/daemon/src/disk.ts`
- Modify: `packages/daemon/src/services.ts` (disk monitor gates ingest and reconcile), `packages/daemon/src/main.ts`
  (configurable thresholds: `config/daemon.json`, `AIHUB_DISK_THRESHOLDS`), `packages/daemon/test/daemon-ingest.test.ts` (status includes disk and reconciler)
- Test: `packages/daemon/test/disk.test.ts`

**Interfaces:**
- Consumes: `createIngestService` (3.3), `createReconciler` (3.4), `DaemonComponent` (3.1).
- Produces:
  - `type DiskMode = 'normal' | 'thin' | 'pinned-only' | 'read-only'`; `FreeSpace {totalBytes, freeBytes}`;
    `type FreeSpaceSource = () => FreeSpace`; `statfsSource(path)`; `DiskThresholds {quotaThinPct 80, quotaPinnedPct 95,
    quotaHysteresisPct 2, thinFreeBytes 10 GiB, pinnedFreeBytes 2 GiB, minFreeBytes 256 MiB, freeHysteresis 1.1}`
    (`DEFAULT_THRESHOLDS`, approved 2026-11-13); `isDiskFullError(e)`; `parseThresholds(json)`, `thresholdsFrom(obj)`;
    `resolveThresholds(configFile, envValue): {thresholds, source: 'default'|'config'|'env'}`.
  - `nextMode(prev, freeSpace, enospc, quotaPct = 0, thresholds?): DiskMode` (pure; worse of quota and volume pressure).
  - `createDiskMonitor({source, log, thresholds?, intervalMs?=10000, now?, quotaUsage?})` → component `disk` with
    `mode()`, `canWrite()`, `sample()`, `reportWriteError(e)`.
  - `hubComponents({adapters?, freeSpace?, thresholds?, quotaUsage?, ingestIntervalMs?, reconcileIntervalMs?, diskIntervalMs?})`
    — final order db → disk → ingest → reconciler. M6 passes `quotaUsage`.
  - Status: `components.disk = {mode, since, enospc, quotaPct, freeBytes, totalBytes, thresholds}`.

- [ ] **Step 1: Write the failing disk tests** (absolute-byte volume thresholds, quota thresholds, hysteresis, ENOSPC,
threshold override parsing, configurable thresholds (file and env), read-only pauses ingest without loss, a **real**
`SQLITE_FULL` via `PRAGMA max_page_count`)

**File: `packages/daemon/test/disk.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createDiskMonitor, DEFAULT_THRESHOLDS, isDiskFullError, nextMode, parseThresholds, resolveThresholds, statfsSource } from '../src/disk.ts';
import type { DiskMode, FreeSpace } from '../src/disk.ts';
import { createIngestService } from '../src/ingest-service.ts';
import { nullLogger } from '../src/log.ts';
import type { Logger } from '../src/log.ts';
import { tempHome } from './helpers.ts';
import { spoolLine } from './spool-fixtures.ts';

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const free = (bytes: number, total = 1000 * GiB): FreeSpace => ({ totalBytes: total, freeBytes: bytes });

test('nextMode: volume pressure uses absolute free bytes — a 90 %-full 1 TB disk with 100 GiB free is normal', () => {
  const cases: [number, DiskMode][] = [[100 * GiB, 'normal'], [10 * GiB, 'normal'], [10 * GiB - 1, 'thin'], [2 * GiB, 'thin'],
    [2 * GiB - 1, 'pinned-only'], [256 * MiB, 'pinned-only'], [256 * MiB - 1, 'read-only'], [0, 'read-only']];
  for (const [bytes, want] of cases) assert.equal(nextMode('normal', free(bytes), false), want, `${bytes} bytes free`);
});

test('nextMode: quota pressure (from M6) at 80 % / 95 %; the mode is the worse of quota and volume', () => {
  const plenty = free(500 * GiB);
  assert.equal(nextMode('normal', plenty, false, 79.9), 'normal');
  assert.equal(nextMode('normal', plenty, false, 80), 'thin');
  assert.equal(nextMode('normal', plenty, false, 95), 'pinned-only');
  assert.equal(nextMode('normal', free(5 * GiB), false, 96), 'pinned-only', 'quota worse than volume');
  assert.equal(nextMode('normal', free(1 * GiB), false, 10), 'pinned-only', 'volume worse than quota');
});

test('nextMode: hysteresis — quota 2 points, volume 10 %, read-only exits at 2 × minFree; ENOSPC forces read-only', () => {
  assert.equal(nextMode('thin', free(10.5 * GiB), false), 'thin');
  assert.equal(nextMode('thin', free(11.1 * GiB), false), 'normal');
  assert.equal(nextMode('pinned-only', free(2.1 * GiB), false), 'pinned-only');
  assert.equal(nextMode('pinned-only', free(2.3 * GiB), false), 'thin');
  assert.equal(nextMode('thin', free(500 * GiB), false, 78.5), 'thin');
  assert.equal(nextMode('thin', free(500 * GiB), false, 77.9), 'normal');
  assert.equal(nextMode('read-only', free(400 * MiB), false), 'read-only');
  assert.equal(nextMode('read-only', free(600 * MiB), false), 'pinned-only');
  assert.equal(nextMode('normal', free(500 * GiB), true), 'read-only');
});

test('parseThresholds: overrides known keys, rejects unknown keys and non-positive values', () => {
  const t = parseThresholds('{"thinFreeBytes": 100, "pinnedFreeBytes": 50, "minFreeBytes": 10}');
  assert.equal(t.thinFreeBytes, 100);
  assert.equal(t.quotaThinPct, DEFAULT_THRESHOLDS.quotaThinPct);
  assert.throws(() => parseThresholds('{"bogus": 1}'), /unknown key/);
  assert.throws(() => parseThresholds('{"minFreeBytes": 0}'), /positive/);
  assert.throws(() => parseThresholds('[1]'), /object/);
  assert.throws(() => parseThresholds('{"freeHysteresis": 1}'), /> 1/);
});

test('isDiskFullError: ENOSPC, SQLITE_FULL errcode and message; other errors are not', () => {
  assert.equal(isDiskFullError(Object.assign(new Error('x'), { code: 'ENOSPC' })), true);
  assert.equal(isDiskFullError(Object.assign(new Error('x'), { errcode: 13 })), true);
  assert.equal(isDiskFullError(new Error('database or disk is full')), true);
  assert.equal(isDiskFullError(Object.assign(new Error('locked'), { errcode: 5 })), false);
  assert.equal(isDiskFullError(null), false);
});

test('monitor: modes enter and exit with an injected free-space source and quota; changes are logged', () => {
  let f = free(100 * GiB);
  let quota = 0;
  const logs: string[] = [];
  const log: Logger = { log: (_l, msg, fields) => logs.push(`${msg}:${fields?.to}`), dropped: () => 0, capped: () => false };
  const m = createDiskMonitor({ source: () => f, quotaUsage: () => quota, log });
  assert.equal(m.sample(), 'normal');
  quota = 85; assert.equal(m.sample(), 'thin');
  quota = 0; f = free(1 * GiB); assert.equal(m.sample(), 'pinned-only');
  f = free(100 * MiB); assert.equal(m.sample(), 'read-only');
  assert.equal(m.canWrite(), false);
  f = free(100 * GiB); assert.equal(m.sample(), 'normal');
  assert.equal(m.canWrite(), true);
  assert.deepEqual(logs, ['disk mode:thin', 'disk mode:pinned-only', 'disk mode:read-only', 'disk mode:normal']);
});

test('monitor: a disk-full write error forces read-only until 2 × minFree is free again', () => {
  const min = DEFAULT_THRESHOLDS.minFreeBytes;
  let f = free(1.5 * min, GiB);
  const m = createDiskMonitor({ source: () => f, thresholds: { ...DEFAULT_THRESHOLDS, thinFreeBytes: 1, pinnedFreeBytes: 1 }, log: nullLogger });
  assert.equal(m.sample(), 'normal');
  m.reportWriteError(Object.assign(new Error('database or disk is full'), { errcode: 13 }));
  assert.equal(m.mode(), 'read-only');
  assert.equal(m.sample(), 'read-only', 'still under 2 × minFree');
  f = free(3 * min, GiB);
  assert.equal(m.sample(), 'normal');
  m.reportWriteError(new Error('unrelated'));
  assert.equal(m.mode(), 'normal');
});

test('monitor: a failing free-space source keeps the previous mode', () => {
  let fail = false;
  const m = createDiskMonitor({ source: () => { if (fail) throw new Error('statfs failed'); return free(5 * GiB); }, log: nullLogger });
  assert.equal(m.sample(), 'thin');
  fail = true;
  assert.equal(m.sample(), 'thin');
});

test('read-only pauses ingest without losing events; leaving read-only ingests the backlog', () => {
  const home = tempHome();
  mkdirSync(join(home, 'spool'));
  const file = join(home, 'spool', 'events.ndjson');
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  let f = free(10 * MiB);
  const disk = createDiskMonitor({ source: () => f, log: nullLogger });
  disk.sample();
  const ing = createIngestService({ db, file, log: nullLogger, canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
  appendFileSync(file, spoolLine({ seq: 1 }) + spoolLine({ seq: 2 }));
  assert.equal(ing.runOnce(), null);
  assert.equal((db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n, 0);
  f = free(100 * GiB);
  disk.sample();
  assert.equal(ing.runOnce()!.inserted, 2);
});

test('a REAL SQLITE_FULL (max_page_count) during ingest → read-only, nothing half-written; more room → backlog ingested', () => {
  const home = tempHome();
  mkdirSync(join(home, 'spool'));
  const file = join(home, 'spool', 'events.ndjson');
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  const pages = (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
  db.exec(`PRAGMA max_page_count = ${pages + 2}`);          // the database file cannot grow past this
  const disk = createDiskMonitor({ source: () => free(100 * GiB), log: nullLogger });
  disk.sample();
  const ing = createIngestService({ db, file, log: nullLogger, canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
  appendFileSync(file, Array.from({ length: 2000 }, (_, i) => spoolLine({ seq: i })).join(''));
  assert.equal(ing.runOnce(), null);
  assert.equal(disk.mode(), 'read-only');
  assert.equal((db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n, 0, 'the failed batch rolled back');
  assert.equal(ing.status().errors, 1);
  db.exec('PRAGMA max_page_count = 1073741823');
  disk.sample();                                             // 100 GiB free ≥ 2 × minFree: the ENOSPC flag clears
  assert.equal(disk.mode(), 'normal');
  assert.equal(ing.runOnce()!.inserted, 2000);
});

test('statfsSource returns plausible numbers for the temp volume (read-only call)', () => {
  const f = statfsSource(tempHome())();
  assert.ok(f.totalBytes > 0 && f.freeBytes >= 0 && f.freeBytes <= f.totalBytes);
});

test('thresholds are configurable: env AIHUB_DISK_THRESHOLDS > config/daemon.json diskThresholds > approved defaults', () => {
  const cfg = join(tempHome(), 'daemon.json');
  assert.deepEqual(resolveThresholds(cfg, undefined), { thresholds: { ...DEFAULT_THRESHOLDS }, source: 'default' });
  writeFileSync(cfg, JSON.stringify({ v: 1, diskThresholds: { thinFreeBytes: 20 * GiB } }));
  const c = resolveThresholds(cfg, undefined);
  assert.equal(c.source, 'config');
  assert.equal(c.thresholds.thinFreeBytes, 20 * GiB);
  assert.equal(c.thresholds.minFreeBytes, DEFAULT_THRESHOLDS.minFreeBytes);
  const e = resolveThresholds(cfg, '{"minFreeBytes": 1073741824}');
  assert.equal(e.source, 'env');
  assert.equal(e.thresholds.minFreeBytes, GiB);
  assert.equal(e.thresholds.thinFreeBytes, DEFAULT_THRESHOLDS.thinFreeBytes, 'env replaces the config, it does not merge with it');
  writeFileSync(cfg, JSON.stringify({ v: 1, other: 1 }));
  assert.throws(() => resolveThresholds(cfg, undefined), /unknown key other/);
  writeFileSync(cfg, JSON.stringify({ v: 1, diskThresholds: { thinFreeBytes: -1 } }));
  assert.throws(() => resolveThresholds(cfg, undefined), /positive/);
  assert.equal(DEFAULT_THRESHOLDS.thinFreeBytes, 10 * GiB);
  assert.equal(DEFAULT_THRESHOLDS.pinnedFreeBytes, 2 * GiB);
  assert.equal(DEFAULT_THRESHOLDS.minFreeBytes, 256 * MiB);
  assert.deepEqual([DEFAULT_THRESHOLDS.quotaThinPct, DEFAULT_THRESHOLDS.quotaPinnedPct], [80, 95]);
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/disk.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../src/disk.ts`.

- [ ] **Step 3: Implement the disk monitor**

**File: `packages/daemon/src/disk.ts`**

```ts
// packages/daemon/src/disk.ts — disk monitor and degraded modes (master plan 3.5; spec §5 quotas, §8 disk full).
// The mode is the worse of two pressures:
//   quota pressure  (spec §5: thin at 80 %, pinned-only at 95 % of the snapshot quota) — supplied by M6; 0 in M3.
//   volume pressure (absolute free bytes on the hub home's volume, so a normal, fairly full dev disk is not degraded):
//                   thin when free < thinFreeBytes (10 GiB), pinned-only when free < pinnedFreeBytes (2 GiB).
//   read-only       free < minFreeBytes (256 MiB), or a DB write failed with ENOSPC / SQLITE_FULL: no DB writes
//                   (ingest and reconcile pause; the spool keeps the events, so nothing is lost); RPC keeps working.
// Leaving a mode needs headroom (quota: 2 points; volume: 10 % above the byte threshold; read-only: 2 × minFreeBytes),
// so the mode does not flap. Nothing here ever deletes data to free space (spec §11). The defaults were approved by
// Nilay on 2026-11-13 ("use the proposed configurable disk thresholds initially") and are configurable: the
// `diskThresholds` object in `config/daemon.json`, overridden by the AIHUB_DISK_THRESHOLDS environment variable.
import { readFileSync, statfsSync } from 'node:fs';
import type { DaemonComponent } from './daemon.ts';
import type { Logger } from './log.ts';

export type DiskMode = 'normal' | 'thin' | 'pinned-only' | 'read-only';
export interface FreeSpace { totalBytes: number; freeBytes: number }
export type FreeSpaceSource = () => FreeSpace;
export interface DiskThresholds {
  quotaThinPct: number; quotaPinnedPct: number; quotaHysteresisPct: number;
  thinFreeBytes: number; pinnedFreeBytes: number; minFreeBytes: number; freeHysteresis: number;
}
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
export const DEFAULT_THRESHOLDS: Readonly<DiskThresholds> = Object.freeze({
  quotaThinPct: 80, quotaPinnedPct: 95, quotaHysteresisPct: 2,
  thinFreeBytes: 10 * GiB, pinnedFreeBytes: 2 * GiB, minFreeBytes: 256 * MiB, freeHysteresis: 1.1,
});

export const statfsSource = (path: string): FreeSpaceSource => () => {
  const s = statfsSync(path);
  return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
};

export function isDiskFullError(e: unknown): boolean {
  const x = e as { code?: string; errcode?: number; message?: string } | null;
  if (!x) return false;
  return x.code === 'ENOSPC' || x.errcode === 13 || /database or disk is full/i.test(x.message ?? '');
}

/** Parse a threshold override (JSON object with a subset of DiskThresholds keys, all positive numbers,
 *  freeHysteresis > 1). Anything malformed is an error: the daemon refuses to start rather than guess. */
export function parseThresholds(json: string): DiskThresholds {
  return thresholdsFrom(JSON.parse(json) as unknown);
}

export function thresholdsFrom(v0: unknown): DiskThresholds {
  const v = v0 as Record<string, unknown>;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('AIHUB_DISK_THRESHOLDS must be a JSON object');
  const out: DiskThresholds = { ...DEFAULT_THRESHOLDS };
  for (const [k, x] of Object.entries(v)) {
    if (!(k in DEFAULT_THRESHOLDS)) throw new Error(`AIHUB_DISK_THRESHOLDS: unknown key ${k}`);
    if (typeof x !== 'number' || !(x > 0)) throw new Error(`AIHUB_DISK_THRESHOLDS: ${k} must be a positive number`);
    if (k === 'freeHysteresis' && !(x > 1)) throw new Error('AIHUB_DISK_THRESHOLDS: freeHysteresis must be > 1');
    (out as unknown as Record<string, number>)[k] = x;
  }
  return out;
}

export type ThresholdsSource = 'default' | 'config' | 'env';

/** Effective thresholds: AIHUB_DISK_THRESHOLDS (env) > `diskThresholds` in config/daemon.json > defaults. The config
 *  file is `{"v": 1, "diskThresholds": {...}}`; a missing file means defaults; an invalid one is an error. */
export function resolveThresholds(configFile: string, envValue: string | undefined): { thresholds: DiskThresholds; source: ThresholdsSource } {
  if (envValue !== undefined && envValue !== '') return { thresholds: parseThresholds(envValue), source: 'env' };
  let text: string;
  try { text = readFileSync(configFile, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { thresholds: { ...DEFAULT_THRESHOLDS }, source: 'default' };
    throw e;
  }
  const cfg = JSON.parse(text) as Record<string, unknown>;
  if (cfg === null || typeof cfg !== 'object' || cfg.v !== 1) throw new Error(`${configFile}: must be an object with "v": 1`);
  for (const k of Object.keys(cfg)) if (k !== 'v' && k !== 'diskThresholds') throw new Error(`${configFile}: unknown key ${k}`);
  if (cfg.diskThresholds === undefined) return { thresholds: { ...DEFAULT_THRESHOLDS }, source: 'default' };
  return { thresholds: thresholdsFrom(cfg.diskThresholds), source: 'config' };
}

const RANK = { normal: 0, thin: 1, 'pinned-only': 2, 'read-only': 3 } as const;
const MODES: DiskMode[] = ['normal', 'thin', 'pinned-only', 'read-only'];

/** Pure mode transition. `enospc` = a disk-full write error is still outstanding; `quotaPct` from M6 (0 in M3). */
export function nextMode(prev: DiskMode, f: FreeSpace, enospc: boolean, quotaPct = 0, th: DiskThresholds = DEFAULT_THRESHOLDS): DiskMode {
  if (enospc || f.freeBytes < th.minFreeBytes || (prev === 'read-only' && f.freeBytes < 2 * th.minFreeBytes)) return 'read-only';
  const p = RANK[prev];
  const free = f.freeBytes;
  const vol = free < th.pinnedFreeBytes || (p >= 2 && free < th.pinnedFreeBytes * th.freeHysteresis) ? 2
    : free < th.thinFreeBytes || (p >= 1 && free < th.thinFreeBytes * th.freeHysteresis) ? 1 : 0;
  const h = th.quotaHysteresisPct;
  const quota = quotaPct >= th.quotaPinnedPct || (p >= 2 && quotaPct >= th.quotaPinnedPct - h) ? 2
    : quotaPct >= th.quotaThinPct || (p >= 1 && quotaPct >= th.quotaThinPct - h) ? 1 : 0;
  return MODES[Math.max(vol, quota)];
}

export interface DiskMonitorOptions {
  source: FreeSpaceSource; log: Logger; thresholds?: DiskThresholds; intervalMs?: number; now?: () => number;
  quotaUsage?: () => number;    // percent of the snapshot quota in use (M6); default 0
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
  let quotaPct = 0;
  let since = now();
  let timer: NodeJS.Timeout | null = null;
  const set = (m: DiskMode, why: string) => {
    if (m === mode) return;
    o.log.log(m === 'normal' ? 'info' : 'warn', 'disk mode', { from: mode, to: m, why, freeBytes: last?.freeBytes ?? null, quotaPct });
    mode = m;
    since = now();
  };
  const sample = (): DiskMode => {
    try {
      last = o.source();
      quotaPct = o.quotaUsage?.() ?? 0;
    } catch (e) {
      o.log.log('error', 'disk sample failed', { error: (e as Error).message });
      return mode;
    }
    if (enospc && last.freeBytes >= 2 * th.minFreeBytes) enospc = false;
    set(nextMode(mode, last, enospc, quotaPct, th), 'sample');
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
      return { mode, since, enospc, quotaPct, freeBytes: last?.freeBytes ?? null, totalBytes: last?.totalBytes ?? null, thresholds: th };
    },
  };
}
```

- [ ] **Step 4: Wire it in front of ingest and reconcile** (replace `services.ts` and `main.ts`)

**File: `packages/daemon/src/services.ts`**

```ts
// packages/daemon/src/services.ts — the daemon's components, in start order: db → disk → ingest → reconciler
// (stopped in reverse). M3 registers no real adapters: M4 passes them in (Task 4.7).
import { userVersion, openDb } from './db.ts';
import type { Adapter } from './adapter.ts';
import type { DaemonComponent, DaemonContext } from './daemon.ts';
import { createDiskMonitor, statfsSource } from './disk.ts';
import type { DiskThresholds, FreeSpaceSource } from './disk.ts';
import { createIngestService } from './ingest-service.ts';
import { createReconciler } from './reconciler.ts';

export interface HubServiceOptions {
  adapters?: Adapter[];
  freeSpace?: FreeSpaceSource;
  thresholds?: DiskThresholds;
  quotaUsage?: () => number;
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
    const disk = createDiskMonitor({ source: o.freeSpace ?? statfsSource(ctx.paths.home), log: ctx.log, thresholds: o.thresholds,
      quotaUsage: o.quotaUsage, intervalMs: o.diskIntervalMs, now: ctx.now });
    const ingest = createIngestService({ db, file: ctx.paths.spoolFile, log: ctx.log, intervalMs: o.ingestIntervalMs,
      canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
    const reconciler = createReconciler({ db, adapters: o.adapters ?? [], log: ctx.log, now: ctx.now, intervalMs: o.reconcileIntervalMs,
      canWrite: disk.canWrite, onWriteError: disk.reportWriteError });
    return [dbComponent, disk, ingest, reconciler];
  };
}
```

**File: `packages/daemon/src/main.ts`**

```ts
// packages/daemon/src/main.ts — `aihubd` entry point. Exit codes: 0 stopped by signal, 3 already running, 4 restart guard
// tripped, 5 start failure the guard could not record, 1 other start failure or crash. Under launchd (AIHUB_LAUNCHD=1,
// set by the plist) "already running", "restart guard tripped", an uncounted start failure (lock or guard file
// unwritable: full disk, EROFS, damaged run dir) and a configuration error (bad AIHUB_HOME / socket path) all exit 0,
// each after ONE stderr line, so KeepAlive {SuccessfulExit:false} never respawns a process that cannot succeed. Other
// start failures and crashes exit 1 and are counted by the restart guard (5 in 10 min or 20 in 24 h stops the loop);
// a crash writes one stderr line, not a stack trace. `--reset-restart-guard` clears a tripped guard (manual recovery).
// Disk thresholds: config/daemon.json `diskThresholds`, overridden by AIHUB_DISK_THRESHOLDS.
import { hubHome } from '../../core/src/paths.ts';
import { IdentityUnavailableError, startDaemon } from './daemon.ts';
import { daemonPaths } from './daemon-paths.ts';
import { resolveThresholds } from './disk.ts';
import { AlreadyRunningError } from './lock.ts';
import { CrashLoopError, installCrashHandler, UncountedStartError } from './restart-guard.ts';
import { DAEMON_NODE_FLAGS, loadPeerReader } from './peercred.ts';
import { hubComponents } from './services.ts';

installCrashHandler();
const underLaunchd = process.env.AIHUB_LAUNCHD === '1';
const reset = process.argv.includes('--reset-restart-guard');

let home: string;
try {
  home = hubHome();
  daemonPaths(home);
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
    home, resetRestartGuard: reset, peerReader, requirePeerIdentity: true,
    components: (ctx) => hubComponents({ thresholds: resolveThresholds(ctx.paths.configFile, process.env.AIHUB_DISK_THRESHOLDS).thresholds })(ctx),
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
```

- [ ] **Step 5: Extend the daemon integration test to check the disk and reconciler status** (replace the file)

**File: `packages/daemon/test/daemon-ingest.test.ts`**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { daemonPaths } from '../src/daemon-paths.ts';
import { SCHEMA_VERSION } from '../src/schema.ts';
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
  assert.equal(st.components.db.schemaVersion, SCHEMA_VERSION);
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

test('the socket answers during a 100 k-line backlog: first ping soon after start, every ping < 500 ms while ingesting', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  mkdirSync(p.spool, { recursive: true });
  writeFileSync(p.spoolFile, Array.from({ length: 100_000 }, (_, i) => spoolLine({ seq: i, sessionId: `fake-session-${i % 50}` })).join(''));
  const t0 = Date.now();
  const d = spawnDaemon(home);
  try {
    await waitForPing(p.socket, 5000);
    const firstPingMs = Date.now() - t0;
    const latencies: number[] = [];
    let sawBacklog = false;
    for (;;) {
      const t = Date.now();
      const st = await rpcCall(p.socket, 'status', {}, 2000) as { components: { ingest: { inserted?: number; backlog?: boolean; state?: string } } };
      latencies.push(Date.now() - t);
      const ing = st.components.ingest;
      if (ing.state === 'starting' || ing.backlog) sawBacklog = true;
      if (ing.inserted === 100_000) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    console.log(`# first ping ${firstPingMs} ms after spawn; ${latencies.length} status calls during ingest, max ${Math.max(...latencies)} ms`);
    assert.ok(sawBacklog, 'status was observed while the backlog was still being ingested');
    assert.ok(firstPingMs < 2000, `first ping took ${firstPingMs} ms`);
    assert.ok(Math.max(...latencies) < 500, `a status call took ${Math.max(...latencies)} ms`);
  } finally {
    d.child.kill('SIGTERM');
  }
  assert.equal(await d.exited, 0);
});
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/disk.test.ts packages/daemon/test/daemon-ingest.test.ts`
Expected: `ℹ pass 14`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole check, then commit**

Run: `npm run test:node` — Expected: exit 0; M1 baseline + 94.

```bash
git add packages/daemon/src/disk.ts packages/daemon/src/services.ts packages/daemon/src/main.ts packages/daemon/test/disk.test.ts packages/daemon/test/daemon-ingest.test.ts
git commit -m "feat(daemon): disk monitor with quota and free-space degraded modes

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 8: STOP — real disk-image run (Nilay 2026-11-13: "Do not create or mount test disk images without
separate approval")**

Not part of the automated suite. Only after Nilay's separate approval:
1. `mkdir -p ~/Developer/aihub-lab/disk && hdiutil create -size 512m -fs APFS -volname aihub-full ~/Developer/aihub-lab/disk/aihub-full.dmg && hdiutil attach ~/Developer/aihub-lab/disk/aihub-full.dmg`
2. Start the daemon on it with thresholds scaled to the volume:
   `AIHUB_HOME=/Volumes/aihub-full/hub AIHUB_DISK_THRESHOLDS='{"thinFreeBytes":209715200,"pinnedFreeBytes":104857600,"minFreeBytes":33554432}' node packages/daemon/src/main.ts`
   (thin < 200 MiB free, pinned-only < 100 MiB, read-only < 32 MiB, read-only exit at ≥ 64 MiB).
3. Append synthetic spool lines continuously (a small script using `spoolLine` from `test/spool-fixtures.ts`), and grow
   a filler file on the volume in 50 MiB steps (`mkfile -n 50m /Volumes/aihub-full/fill-<n>`), polling `status` after
   each step.
4. Expected transitions in `status.components.disk.mode` and in `logs/aihubd.log` (`msg: "disk mode"`):
   `normal` → `thin` (free < 200 MiB) → `pinned-only` (< 100 MiB) → `read-only` (< 32 MiB, or the first `SQLITE_FULL`
   if the DB hits the wall first); while read-only `components.ingest.skippedReadOnly` grows and `inserted` stops; the
   process stays up (`ping` answers; `logDropped` may grow).
5. Move the filler files off the volume (to `~/Developer/aihub-lab/disk/`, not deleted); expect `read-only` → `normal`
   once free ≥ 64 MiB (via `pinned-only`/`thin` as free space returns past each threshold × 1.1), and every spooled
   event ingested exactly once (compare event ids with the spool file).
6. Detach the image; keep the `.dmg` (deleting it needs Nilay's approval).

Until approved, the M3 report says: **"3.5 real disk-image run: not run, needs Nilay's approval (tested instead: injected
free-space source, threshold override parsing, and a real SQLITE_FULL via PRAGMA max_page_count)."**

---

### Task 3.6: Crash safety — kill -9 during writes ×200

**Files:**
- Create: `packages/daemon/test/crash-worker.ts`
- Modify: `packages/daemon/test/spool-fixtures.ts` (add `seedCrashStub`)
- Test: `packages/daemon/test/crash.test.ts`

**Interfaces:**
- Consumes: `openDb`, `tx` (3.2); `ingestSpool`, `spoolSource`, `checkSpoolRecord` (3.3); `createReconciler`,
  `adapterSource`, `StubAdapter` (3.4); `MAIN` (test helpers); `decodeFrame` (core); `spoolLine` (test fixtures).
- Produces: `seedCrashStub(storeRoot, sessions=50, records=2000): StubAdapter`; `crash.test.ts` — trials per workload
  from `AIHUB_CRASH_TRIALS` (default 5 in the normal suite; 200 for acceptance). Workloads: `ingest`, `daemon` (a real
  `aihubd` process on a pre-filled spool), `reconcile`, `ledger`. The master plan also names "snapshot": M3 has no
  snapshot writer, so M6 adds a `snapshot` workload to `crash-worker.ts` and re-runs ×200 (open item O4).

What each trial proves (not just "no duplicate rows", which the unique `id` makes trivially true):
1. `PRAGMA integrity_check` = `ok` and `PRAGMA foreign_key_check` empty after the kill.
2. **Ingest and daemon:** the set of stored event ids equals exactly the valid ids in the spool bytes before the
   committed offset, and the quarantine count equals the bad lines in that prefix; for the ingest worker, the stored
   offset is ≥ the last offset the worker printed after a commit (a reported commit is never lost).
3. **Ingest and daemon:** resuming finishes with every valid id exactly once (19 600 distinct of 20 000 lines), and
   `events` in `seq` order is in spool order (`source_offset` strictly increasing) — the append-only cursor M6 relies on
   survives every crash and resume.
4. **Reconcile:** per session, the stored record ids are exactly `r1..r<stored offset>`; resuming gives all 100 000.
5. **Ledger:** every task row has all 5 item rows (one transaction per task); no orphan items.
6. The harness reports how many kills landed mid-write and fails if fewer than half did.

Limit (stated in the file and the report): kill -9 leaves the OS page cache intact, so this cannot distinguish
`synchronous=FULL` from `NORMAL`; it proves atomicity and offset consistency, not power-loss durability.

- [ ] **Step 1: Add the deterministic stub adapter to the fixtures** (replace the file)

**File: `packages/daemon/test/spool-fixtures.ts`**

```ts
// packages/daemon/test/spool-fixtures.ts — synthetic spool lines in the M2 spool record v1 shape, and a deterministic
// stub adapter for the crash harness (fake data only).
import { encodeFrame } from '../../core/src/frame.ts';
import { eventId } from '../../core/src/ids.ts';
import type { App } from '../../core/src/types.ts';
import { StubAdapter } from '../src/adapter.ts';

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

/** Deterministic stub adapter for the reconcile crash workload: `sessions` × `records` synthetic records. */
export function seedCrashStub(storeRoot: string, sessions = 50, records = 2000): StubAdapter {
  const stub = new StubAdapter('claude', storeRoot);
  for (let s = 0; s < sessions; s++) {
    stub.addSession(`fake-crash-${s}`, { cwd: '/Users/fake/dev/lab-repo' });
    for (let r = 1; r <= records; r++) stub.addRecord(`fake-crash-${s}`, { recordId: `r${r}`, at: 1_700_000_000_000 + r, kind: 'user', text: null });
  }
  return stub;
}
```

- [ ] **Step 2: Write the worker**

**File: `packages/daemon/test/crash-worker.ts`**

```ts
// packages/daemon/test/crash-worker.ts — child process for the kill -9 harness. Prints "ready" once the DB is open,
// then writes as fast as it can until killed (or done). Workloads:
//   ingest    spool → DB in batches of 50; prints "c <offset>" after every committed batch
//   ledger    one task + five items per transaction
//   reconcile reconciler tick over a deterministic stub adapter (50 sessions × 2000 records, batches of 50)
// (The fourth workload, a real aihubd process, is spawned by the harness directly.) M6 adds a snapshot-catalog workload.
import { join } from 'node:path';
import { openDb, tx } from '../src/db.ts';
import { ingestSpool } from '../src/ingest.ts';
import { nullLogger } from '../src/log.ts';
import { createReconciler } from '../src/reconciler.ts';
import { seedCrashStub } from './spool-fixtures.ts';

const [home, workload] = process.argv.slice(2);
const db = openDb(join(home, 'db', 'aihub.sqlite'));
const stub = workload === 'reconcile' ? seedCrashStub(join(home, 'fake-store')) : null;   // seeded before "ready"
process.stdout.write('ready\n');

if (workload === 'ingest') {
  ingestSpool(db, join(home, 'spool', 'events.ndjson'), { batchLines: 50, onCommit: (o) => process.stdout.write(`c ${o}\n`) });
} else if (workload === 'ledger') {
  const task = db.prepare("INSERT INTO tasks (id, repo, worktree, branch, ticket, state, created_at, updated_at) VALUES (?, '/fake/repo', 'fake-wt', 'lab', NULL, 'active', 0, 0)");
  const item = db.prepare("INSERT INTO items (id, task_id, kind, state, provenance, source_app, source_session, source_record, verified, text, created_at, updated_at) VALUES (?, ?, 'edit', 'uncertain', 'inferred', 'claude', 'fake-s', NULL, 0, NULL, 0, 0)");
  for (let i = 0; i < 100_000; i++) {
    tx(db, () => {
      task.run(`t${i}`);
      for (let k = 0; k < 5; k++) item.run(`t${i}-i${k}`, `t${i}`);
    });
  }
} else if (workload === 'reconcile') {
  const rec = createReconciler({ db, adapters: [stub!], log: nullLogger, batchLimit: 50, maxBatchesPerSession: 1000 });
  await rec.tick();
} else {
  process.stderr.write(`unknown workload ${workload}\n`);
  process.exit(2);
}
process.stdout.write('done\n');
```

- [ ] **Step 3: Write the harness**

**File: `packages/daemon/test/crash.test.ts`**

```ts
// packages/daemon/test/crash.test.ts — master plan 3.6: kill -9 during writes, then check the database.
// Four workloads: ingest, ledger, reconcile (worker processes) and a real aihubd process ingesting a spool.
// Default 5 trials per workload in the normal suite; the acceptance run is
//   AIHUB_CRASH_TRIALS=200 node --test packages/daemon/test/crash.test.ts
// Limit: kill -9 leaves the OS page cache intact, so it cannot tell synchronous=FULL from NORMAL (power loss is not
// simulated); it proves transaction atomicity and offset consistency, not durability against power loss.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { decodeFrame } from '../../core/src/frame.ts';
import { openDb } from '../src/db.ts';
import { ingestSpool, spoolSource } from '../src/ingest.ts';
import { nullLogger } from '../src/log.ts';
import { adapterSource, createReconciler } from '../src/reconciler.ts';
import { checkSpoolRecord } from '../src/spool-record.ts';
import { MAIN, tempHome } from './helpers.ts';
import { DAEMON_NODE_FLAGS } from '../src/peercred.ts';
import { seedCrashStub, spoolLine } from './spool-fixtures.ts';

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

interface Run { finished: boolean; out: string }

/** Spawn, wait for `readyMarker` on stdout (or spawn time if null), kill -9 after `killAfterMs`. */
function runAndKill(args: string[], env: Record<string, string>, readyMarker: string | null, killAfterMs: number): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    let timer: NodeJS.Timeout | null = null;
    const arm = () => { timer ??= setTimeout(() => child.kill('SIGKILL'), killAfterMs); };
    if (readyMarker === null) arm();
    child.stdout!.on('data', (b) => { out += b; if (readyMarker !== null && out.includes(readyMarker)) arm(); });
    child.on('error', reject);
    child.on('exit', () => { if (timer) clearTimeout(timer); resolve({ finished: out.includes('done\n'), out }); });
  });
}

const check = (db: DatabaseSync) => {
  assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
};

function prepSpoolHome(): { home: string; spoolFile: string } {
  const home = tempHome();
  mkdirSync(join(home, 'spool'));
  const spoolFile = join(home, 'spool', 'events.ndjson');
  writeFileSync(spoolFile, SPOOL);
  return { home, spoolFile };
}

/** Shared ingest oracle: events == committed prefix; quarantine == bad lines in it; resume completes exactly once. */
function verifySpoolDb(home: string, spoolFile: string, trial: number, lastReported: number): number {
  const all = expectedPrefix(SPOOL.length);
  const db = openDb(join(home, 'db', 'aihub.sqlite'));
  check(db);
  const off = (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(spoolSource(spoolFile)) as { offset: number } | undefined)?.offset ?? 0;
  assert.ok(off >= lastReported, `trial ${trial}: stored offset ${off} is behind the last commit the worker reported (${lastReported})`);
  const want = expectedPrefix(off);
  const got = new Set((db.prepare('SELECT id FROM events').all() as { id: string }[]).map((r) => r.id));
  assert.deepEqual(got, want.ids, `trial ${trial}: events must equal the committed prefix (offset ${off})`);
  assert.equal((db.prepare('SELECT count(*) AS n FROM quarantine').get() as { n: number }).n, want.bad, `trial ${trial}: quarantine count`);
  ingestSpool(db, spoolFile);
  const final = (db.prepare('SELECT id FROM events').all() as { id: string }[]).map((r) => r.id);
  assert.equal(final.length, all.ids.size, `trial ${trial}: no lost and no duplicate events after resume`);
  assert.deepEqual(new Set(final), all.ids);
  // append-only cursor: seq order is spool order across the crash and the resume (what M6 relies on)
  const offs = (db.prepare('SELECT source_offset FROM events ORDER BY seq').all() as { source_offset: number }[]).map((r) => r.source_offset);
  assert.ok(offs.every((o, i) => i === 0 || o > offs[i - 1]), `trial ${trial}: seq order must follow spool order`);
  check(db);
  db.close();
  return off;
}

const lastCommit = (out: string): number => {
  const m = [...out.matchAll(/^c (\d+)$/gm)];
  return m.length ? Number(m[m.length - 1][1]) : 0;
};

test(`kill -9 during spool ingest ×${TRIALS}: DB consistent, events == exactly the committed prefix, last reported commit kept, resume exact`, async () => {
  let midWork = 0;
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const { home, spoolFile } = prepSpoolHome();
    const run = await runAndKill([WORKER, home, 'ingest'], {}, 'ready\n', Math.floor(Math.random() * 300));
    const off = verifySpoolDb(home, spoolFile, trial, lastCommit(run.out));
    if (!run.finished && off > 0 && off < SPOOL.length) midWork++;
  }
  console.log(`# ingest: ${TRIALS} trials, ${midWork} killed mid-ingest, ${Date.now() - t0} ms`);
  if (TRIALS >= 5) assert.ok(midWork >= Math.ceil(TRIALS / 2), `only ${midWork}/${TRIALS} kills landed mid-ingest; the harness is not exercising crashes`);
});

test(`kill -9 of a real aihubd process ingesting a spool ×${TRIALS}: same oracle as ingest`, async () => {
  let midWork = 0;
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const { home, spoolFile } = prepSpoolHome();
    const run = await runAndKill([...DAEMON_NODE_FLAGS, MAIN], { AIHUB_HOME: home }, 'aihubd ready', Math.floor(Math.random() * 200));
    const off = verifySpoolDb(home, spoolFile, trial, 0);
    if (!run.finished && off > 0 && off < SPOOL.length) midWork++;
  }
  console.log(`# daemon: ${TRIALS} trials, ${midWork} killed mid-ingest, ${Date.now() - t0} ms`);
  if (TRIALS >= 5) assert.ok(midWork >= Math.ceil(TRIALS / 2), `only ${midWork}/${TRIALS} kills landed mid-ingest`);
});

test(`kill -9 during reconciler writes ×${TRIALS}: per session, records == exactly the stub records up to the stored offset; resume exact`, async () => {
  let midWork = 0;
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const home = tempHome();
    const run = await runAndKill([WORKER, home, 'reconcile'], {}, 'ready\n', Math.floor(Math.random() * 300));
    const db = openDb(join(home, 'db', 'aihub.sqlite'));
    check(db);
    let total = 0;
    for (let s = 0; s < 50; s++) {
      const sid = `fake-crash-${s}`;
      const off = (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(adapterSource('claude', sid)) as { offset: number } | undefined)?.offset ?? 0;
      const ids = new Set((db.prepare('SELECT record_id FROM records WHERE session_id = ?').all(sid) as { record_id: string }[]).map((r) => r.record_id));
      assert.deepEqual(ids, new Set(Array.from({ length: off }, (_, i) => `r${i + 1}`)), `trial ${trial} ${sid}: records must equal offsets 1..${off}`);
      total += off;
    }
    if (!run.finished && total > 0 && total < 100_000) midWork++;
    const rec = createReconciler({ db, adapters: [seedCrashStub(join(home, 'fake-store'))], log: nullLogger, batchLimit: 500, maxBatchesPerSession: 1000 });
    await rec.tick();
    assert.equal((db.prepare('SELECT count(*) AS n FROM records').get() as { n: number }).n, 100_000, `trial ${trial}: resume completes exactly`);
    check(db);
    db.close();
  }
  console.log(`# reconcile: ${TRIALS} trials, ${midWork} killed mid-write, ${Date.now() - t0} ms`);
  if (TRIALS >= 5) assert.ok(midWork >= Math.ceil(TRIALS / 2), `only ${midWork}/${TRIALS} kills landed mid-write`);
});

test(`kill -9 during ledger writes ×${TRIALS}: DB consistent, every task has all 5 items or none exist`, async () => {
  let midWork = 0;
  const t0 = Date.now();
  for (let trial = 0; trial < TRIALS; trial++) {
    const home = tempHome();
    const { finished } = await runAndKill([WORKER, home, 'ledger'], {}, 'ready\n', 20 + Math.floor(Math.random() * 200));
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

- [ ] **Step 4: Run the quick version** (it passes immediately because 3.2–3.4 already commit atomically. To see it
catch a bug — verified in scratch — temporarily move `setOffset.run(...)` in `ingest.ts` out of the `tx(...)` callback
into a separate `tx(db, () => { setOffset.run(source, inode, newOffset, now()); })` after it, run with
`AIHUB_CRASH_TRIALS=20`, watch the ingest test fail, then revert with Edit and re-run. At the default 5 trials the
catch is probabilistic: in scratch one 5-trial run missed it, the 20-trial run failed on its first trial)

Run: `node --test packages/daemon/test/crash.test.ts`
Expected: `ℹ pass 5`, `ℹ fail 0`, lines `# ingest: 5 trials, …`, `# daemon: …`, `# reconcile: …`, `# ledger: …`.

- [ ] **Step 5: Run the acceptance version in the background** (runtime estimate from the scratch run: see "Verified
in scratch"; ≈ 0.47 s per ingest trial, ≈ 0.42 s per aihubd trial, ≈ 0.44 s per reconcile trial, ≈ 0.65 s per ledger
trial → ≈ 6.5–7 min for 4 × 200, measured 6 min 37 s)

Run: `AIHUB_CRASH_TRIALS=200 node --test packages/daemon/test/crash.test.ts > /tmp/aihub-crash-200.log 2>&1` (in the
background; then read the log)
Expected: `ℹ pass 5`, `ℹ fail 0`, and for each workload `200 trials, ≥ 100 killed mid-…`.

- [ ] **Step 6: Run the whole check, then commit**

Run: `npm run test:node` — Expected: exit 0; M1 baseline + 99 (adds ≈ 11 s for the 5-trial version).

```bash
git add packages/daemon/test/spool-fixtures.ts packages/daemon/test/crash-worker.ts packages/daemon/test/crash.test.ts
git commit -m "test(daemon): kill -9 crash harness for ingest, aihubd, reconciler and ledger writes

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3.7: launchd plist, installed copy and approval-gated `aihub daemon install/uninstall`

**Files:**
- Create: `packages/daemon/src/launchd.ts`, `packages/cli/src/main.ts`
- Test: `packages/daemon/test/launchd.test.ts`, `packages/cli/test/daemon-cli.test.ts`

**Interfaces:**
- Consumes: `ulid()` (core ids), `hubHome()` (core paths), `canonicalPath` (3.4).
- Produces:
  - `LAUNCHD_LABEL = 'local.aihub.aihubd'`; `renderPlist({nodePath, mainPath, hubHome, label?}): string`; ProgramArguments
    = `[nodePath, ...DAEMON_NODE_FLAGS, mainPath]` (v6).
  - `installedCopy(sourceRoot, hubHome): {files, appDir, mainPath}` (D21: `.ts` files of `packages/{core,daemon}/src`
    without `vendor-companion`, `appDir = <hub>/app/<16-hex sha256 of paths + contents>`).
  - `installAgent(o: AgentOptions): AgentResult`, `uninstallAgent(o)`; `AgentOptions {userHome, hubHome,
    launchAgentsDir?, approve, uid, exec, nodePath, sourceRoot}`; `AgentResult {done, plistPath, appDir, actions, message}`;
    `type Exec = (cmd, args) => {status, stderr}`.
  - Gate: without `approve` → dry run (nothing written or run). "Real domain" = the target dir's canonical, case-folded
    path equals `<userHome>/Library/LaunchAgents` (fails closed). Only for the real domain with `approve`:
    `launchctl print gui/<uid>/local.aihub.aihubd` (identical plist already present → done if loaded),
    `launchctl bootstrap gui/<uid> <plist>`, `launchctl bootout gui/<uid>/local.aihub.aihubd`. Install (approved)
    copies the sources into `appDir` (staging dir + rename; skipped if it exists), creates `<hub>/logs` (0700) and writes
    a plist that runs `<appDir>/packages/daemon/src/main.ts`. Uninstall moves the plist to
    `<hub>/backups/launchd/local.aihub.aihubd.<ulid>.plist` and leaves installed copies in place.
  - CLI: `node packages/cli/src/main.ts daemon install|uninstall [--approve] [--launch-agents-dir DIR]`; exit 0 done,
    2 dry run, 1 refused/failed, 64 usage.

- [ ] **Step 1: Write the failing launchd tests** (temp LaunchAgents dir; installed copy contents, idempotence and
independence from the checkout; the installed copy actually runs and answers ping; fake user home for the "real
domain" path with a recording `exec`; case variant; `plutil -lint`)

**File: `packages/daemon/test/launchd.test.ts`**

```ts
// Every test uses a temp LaunchAgents dir or a FAKE user home with a recording `exec`: the real ~/Library/LaunchAgents
// and launchctl are never touched (Nilay 2026-11-13: no real install, no launchd change).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installAgent, installedCopy, LAUNCHD_LABEL, renderPlist, uninstallAgent } from '../src/launchd.ts';
import type { AgentOptions } from '../src/launchd.ts';
import { rpcCall } from '../src/client.ts';
import { tempHome, waitForPing } from './helpers.ts';
import { DAEMON_NODE_FLAGS } from '../src/peercred.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

function opts(over: Partial<AgentOptions> = {}) {
  const calls: string[][] = [];
  const o: AgentOptions = {
    userHome: tempHome(), hubHome: tempHome(), approve: false, uid: 501,
    exec: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stderr: '' }; },
    nodePath: process.execPath, sourceRoot: REPO, ...over,
  };
  return { o, calls };
}

test('renderPlist: label, program, AIHUB_HOME, AIHUB_LAUNCHD, throttle, logs; XML-escaped; plutil -lint accepts it', () => {
  const xml = renderPlist({ nodePath: '/n', mainPath: '/a & b/<main>.ts', hubHome: '/h' });
  assert.match(xml, /<key>Label<\/key><string>local\.aihub\.aihubd<\/string>/);
  assert.match(xml, /<string>\/a &amp; b\/&lt;main&gt;\.ts<\/string>/);
  assert.match(xml, /<key>AIHUB_HOME<\/key><string>\/h<\/string>/);
  assert.match(xml, /<key>AIHUB_LAUNCHD<\/key><string>1<\/string>/);
  assert.match(xml, /<key>ThrottleInterval<\/key><integer>10<\/integer>/);
  assert.match(xml, /<string>\/n<\/string>\s*<string>--experimental-ffi<\/string>\s*<string>--disable-warning=ExperimentalWarning<\/string>\s*<string>\/a &amp; b/, 'the daemon runs with the peer-credential flags (v6)');
  assert.match(xml, /<key>SuccessfulExit<\/key><false\/>/);
  assert.match(xml, /<string>\/h\/logs\/launchd\.err\.log<\/string>/);
  const f = join(tempHome(), 'x.plist');
  writeFileSync(f, xml);
  if (existsSync('/usr/bin/plutil')) {
    const r = spawnSync('/usr/bin/plutil', ['-lint', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
});

test('installedCopy: core + daemon sources only (no tests, no vendored Companion), content-addressed under <hub>/app', () => {
  const hub = tempHome();
  const c = installedCopy(REPO, hub);
  assert.ok(c.files.includes('packages/daemon/src/main.ts'));
  assert.ok(c.files.includes('packages/core/src/paths.ts'));
  assert.ok(c.files.every((f) => f.endsWith('.ts') && !f.includes('/test/') && !f.includes('vendor-companion')));
  assert.match(c.appDir, new RegExp(`^${hub}/app/[0-9a-f]{16}$`));
  assert.equal(installedCopy(REPO, hub).appDir, c.appDir, 'same sources → same directory');
});

test('install into a temp LaunchAgents dir: dry run writes nothing; --approve copies the daemon under the hub home and the plist runs that copy; launchctl never runs', () => {
  const dir = join(tempHome(), 'LaunchAgents');
  const { o, calls } = opts({ launchAgentsDir: dir });
  const dry = installAgent(o);
  assert.equal(dry.done, false);
  assert.match(dry.actions[0], new RegExp(`^copy \\d+ files from .* -> ${dry.appDir}$`));
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(join(o.hubHome, 'app')), false);
  const r = installAgent({ ...o, approve: true });
  assert.equal(r.done, true);
  assert.equal(statSync(r.plistPath).mode & 0o777, 0o644);
  const mainPath = join(r.appDir, 'packages', 'daemon', 'src', 'main.ts');
  assert.equal(readFileSync(r.plistPath, 'utf8'), renderPlist({ nodePath: o.nodePath, mainPath, hubHome: o.hubHome }));
  assert.ok(!readFileSync(r.plistPath, 'utf8').includes(REPO), 'the plist never points into the checkout');
  assert.equal(readFileSync(join(r.appDir, 'packages', 'daemon', 'src', 'ingest.ts'), 'utf8'), readFileSync(join(REPO, 'packages', 'daemon', 'src', 'ingest.ts'), 'utf8'));
  assert.ok(existsSync(join(o.hubHome, 'logs')), 'install creates the logs dir the plist points at');
  assert.deepEqual(readdirSync(join(o.hubHome, 'app')), [r.appDir.split('/').pop()], 'no staging leftovers');
  assert.equal(installAgent({ ...o, approve: true }).done, true, 'identical re-install is a no-op');
  assert.deepEqual(calls, []);
});

test('the installed copy runs on its own: aihubd from <hub>/app answers ping', async () => {
  const { o } = opts({ launchAgentsDir: join(tempHome(), 'LaunchAgents'), approve: true });
  const r = installAgent(o);
  const home = tempHome();
  const child = spawn(process.execPath, [...DAEMON_NODE_FLAGS, join(r.appDir, 'packages', 'daemon', 'src', 'main.ts')], { env: { ...process.env, AIHUB_HOME: home }, stdio: 'ignore' });
  const exited = new Promise<number | null>((res) => child.on('exit', res));
  try {
    await waitForPing(join(home, 'run', 'aihubd.sock'));
    assert.equal(((await rpcCall(join(home, 'run', 'aihubd.sock'), 'ping')) as { pid: number }).pid, child.pid);
  } finally {
    child.kill('SIGTERM');
  }
  assert.equal(await exited, 0);
});

test('changing the checkout after install never changes the installed copy; a reinstall gets a new directory and is refused while the old plist is in place', () => {
  const src = tempHome();
  cpSync(join(REPO, 'packages', 'core', 'src'), join(src, 'packages', 'core', 'src'), { recursive: true });
  cpSync(join(REPO, 'packages', 'daemon', 'src'), join(src, 'packages', 'daemon', 'src'), { recursive: true });
  const dir = join(tempHome(), 'LaunchAgents');
  const { o } = opts({ launchAgentsDir: dir, sourceRoot: src, approve: true });
  const first = installAgent(o);
  const before = readFileSync(join(first.appDir, 'packages', 'daemon', 'src', 'log.ts'), 'utf8');
  writeFileSync(join(src, 'packages', 'daemon', 'src', 'log.ts'), before + '\n// edited in the checkout\n');
  assert.equal(readFileSync(join(first.appDir, 'packages', 'daemon', 'src', 'log.ts'), 'utf8'), before);
  const second = installAgent(o);
  assert.notEqual(second.appDir, first.appDir);
  assert.equal(second.done, false);
  assert.match(second.message, /exists with different content/);
  assert.equal(existsSync(second.appDir), false, 'a refused install copies nothing (no unused app dir accumulates)');
  assert.deepEqual(readdirSync(join(o.hubHome, 'app')), [first.appDir.split('/').pop()]);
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

test('the (fake) real LaunchAgents domain: launchctl only with approve, with the exact arguments; print before re-bootstrap', () => {
  const { o, calls } = opts();
  const plist = join(o.userHome, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  const dry = installAgent(o);
  assert.equal(dry.done, false);
  assert.ok(dry.actions.includes(`launchctl bootstrap gui/501 ${plist}`));
  assert.deepEqual(calls, []);
  assert.equal(installAgent({ ...o, approve: true }).message, 'installed and loaded');
  assert.equal(installAgent({ ...o, approve: true }).message, 'already installed and loaded');
  assert.deepEqual(calls, [['launchctl', 'bootstrap', 'gui/501', plist], ['launchctl', 'print', `gui/501/${LAUNCHD_LABEL}`]]);
  assert.equal(uninstallAgent(o).done, false, 'uninstall dry run');
  assert.equal(uninstallAgent({ ...o, approve: true }).done, true);
  assert.deepEqual(calls[2], ['launchctl', 'bootout', `gui/501/${LAUNCHD_LABEL}`]);
});

test('real domain: a case variant or symlink of ~/Library/LaunchAgents counts as the real domain', () => {
  const { o, calls } = opts({ approve: true });
  mkdirSync(join(o.userHome, 'Library', 'LaunchAgents'), { recursive: true });
  const r = installAgent({ ...o, launchAgentsDir: join(o.userHome, 'library', 'launchagents') });
  assert.equal(r.done, true);
  assert.equal(calls[0][1], 'bootstrap', 'launchctl is part of the (gated) real-domain install');
});

test('a failing launchctl bootstrap is reported, not hidden', () => {
  const { o } = opts({ approve: true, exec: () => ({ status: 5, stderr: 'Bootstrap failed: 5: Input/output error\n' }) });
  const r = installAgent(o);
  assert.equal(r.done, false);
  assert.match(r.message, /bootstrap failed \(5\)/);
});

test('uninstall moves the plist into the hub backups and leaves the installed copy (never deletes); nothing installed → nothing to do', () => {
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
  assert.ok(existsSync(ins.appDir), 'installed copy kept');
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
// `approve` is set; tests pass a fake user home and a recording `exec`, so they never reach launchd. The real install
// is a Nilay-only STOP (2026-11-13: "do not install the real background daemon or modify launchd yet").
// Installed-copy architecture (Nilay 2026-11-13): install copies packages/{core,daemon}/src (`.ts` files only, without
// the vendored Companion tree) from the source checkout into <hub home>/app/<content hash>/ and the plist runs that
// copy, so moving, editing or cleaning up the checkout never changes or breaks the running daemon. The same sources
// give the same directory (idempotent). Nothing is ever deleted: uninstall moves the plist into <hub>/backups/launchd/
// and leaves installed copies in place. "Real domain" is decided on canonical, case-folded paths (fails closed).
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ulid } from '../../core/src/ids.ts';
import { canonicalPath } from './canonical.ts';
import { DAEMON_NODE_FLAGS } from './peercred.ts';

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
${DAEMON_NODE_FLAGS.map((f) => `    <string>${esc(f)}</string>`).join('\n')}
    <string>${esc(p.mainPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AIHUB_HOME</key><string>${esc(p.hubHome)}</string>
    <key>AIHUB_LAUNCHD</key><string>1</string>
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
  sourceRoot: string;          // the checkout containing packages/core/src and packages/daemon/src
}
export interface AgentResult { done: boolean; plistPath: string; appDir: string; actions: string[]; message: string }

const COPIED = ['packages/core/src', 'packages/daemon/src'];
const SKIP_DIR = 'vendor-companion';
const MODULE_PKG = '{ "private": true, "type": "module" }\n';

/** The files an installed copy contains (relative paths, sorted) and its content-addressed directory. */
export function installedCopy(sourceRoot: string, hubHome: string): { files: string[]; appDir: string; mainPath: string } {
  const files: string[] = [];
  for (const base of COPIED) {
    for (const rel of readdirSync(join(sourceRoot, base), { recursive: true }) as string[]) {
      if (!rel.endsWith('.ts') || rel.split('/').includes(SKIP_DIR)) continue;
      files.push(join(base, rel));
    }
  }
  files.sort();
  const h = createHash('sha256');
  for (const f of files) h.update(f).update('\0').update(readFileSync(join(sourceRoot, f))).update('\0');
  const appDir = join(hubHome, 'app', h.digest('hex').slice(0, 16));
  return { files, appDir, mainPath: join(appDir, 'packages', 'daemon', 'src', 'main.ts') };
}

/** Copy into a fresh staging dir, then rename it into place (a crash never leaves a half-written app dir). */
function materialise(sourceRoot: string, files: string[], appDir: string): void {
  const staging = join(dirname(appDir), `.staging-${ulid()}`);
  for (const f of files) {
    mkdirSync(dirname(join(staging, f)), { recursive: true });
    cpSync(join(sourceRoot, f), join(staging, f));
  }
  writeFileSync(join(staging, 'package.json'), MODULE_PKG);
  for (const pkg of ['core', 'daemon']) writeFileSync(join(staging, 'packages', pkg, 'package.json'), MODULE_PKG);
  renameSync(staging, appDir);
}

const target = (o: AgentOptions) => {
  const real = join(o.userHome, 'Library', 'LaunchAgents');
  const dir = o.launchAgentsDir ?? real;
  let realDomain: boolean;
  try { realDomain = canonicalPath(dir).toLowerCase() === canonicalPath(real).toLowerCase(); } catch { realDomain = true; }   // fail closed
  return { dir, plistPath: join(dir, `${LAUNCHD_LABEL}.plist`), realDomain };
};

export function installAgent(o: AgentOptions): AgentResult {
  const { dir, plistPath, realDomain } = target(o);
  const { files, appDir, mainPath } = installedCopy(o.sourceRoot, o.hubHome);
  const plist = renderPlist({ nodePath: o.nodePath, mainPath, hubHome: o.hubHome });
  const actions = [`copy ${files.length} files from ${o.sourceRoot} -> ${appDir}`, `write ${plistPath}`];
  if (realDomain) actions.push(`launchctl bootstrap gui/${o.uid} ${plistPath}`);
  const res = (done: boolean, message: string): AgentResult => ({ done, plistPath, appDir, actions, message });
  if (!o.approve) return res(false, 'dry run: nothing written; re-run with --approve after review');
  // Check for a conflicting plist BEFORE copying anything, so a refused install leaves no unused app dir behind.
  const existing = existsSync(plistPath);
  if (existing && readFileSync(plistPath, 'utf8') !== plist) {
    return res(false, `refused: ${plistPath} exists with different content; run uninstall first`);
  }
  mkdirSync(join(o.hubHome, 'logs'), { recursive: true, mode: 0o700 });   // the plist's StandardOut/ErrPath directory
  if (!existsSync(appDir)) {
    mkdirSync(dirname(appDir), { recursive: true, mode: 0o700 });
    materialise(o.sourceRoot, files, appDir);
  }
  if (existing) {
    if (realDomain && o.exec('launchctl', ['print', `gui/${o.uid}/${LAUNCHD_LABEL}`]).status === 0) {
      return res(true, 'already installed and loaded');
    }
  } else {
    mkdirSync(dir, { recursive: true });
    writeFileSync(plistPath, plist, { mode: 0o644 });
  }
  if (realDomain) {
    const r = o.exec('launchctl', ['bootstrap', `gui/${o.uid}`, plistPath]);
    if (r.status !== 0) return res(false, `launchctl bootstrap failed (${r.status}): ${r.stderr.trim()}`);
  }
  return res(true, realDomain ? 'installed and loaded' : 'plist written (not loaded: not the real LaunchAgents dir)');
}

export function uninstallAgent(o: Omit<AgentOptions, 'sourceRoot' | 'nodePath'>): Omit<AgentResult, 'appDir'> {
  const { plistPath, realDomain } = target(o as AgentOptions);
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
  return { done: true, plistPath, actions, message: `uninstalled; plist kept at ${backup}; installed copies under ${join(o.hubHome, 'app')} are left in place` };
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

// The real install (no --launch-agents-dir) is a Nilay-only STOP; tests always pass a temp --launch-agents-dir.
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
    nodePath: process.execPath, sourceRoot: fileURLToPath(new URL('../../../', import.meta.url)),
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
Expected: `ℹ pass 13`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole check**

Run: `npm test` (Node + Swift)
Expected: exit 0; M1 baseline + 112 Node tests; Swift test passes; typecheck reported as skipped (or green, if M2 A3 landed).

- [ ] **Step 8: Commit**

```bash
git add packages/daemon/src/launchd.ts packages/cli/src/main.ts packages/daemon/test/launchd.test.ts packages/cli/test/daemon-cli.test.ts
git commit -m "feat(cli): approval-gated aihub daemon install/uninstall from an installed copy

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 9: STOP — real launchd install (Nilay 2026-11-13: "Do not install the real background daemon or modify
launchd yet")**

Do **not** run `node packages/cli/src/main.ts daemon install --approve` without `--launch-agents-dir`, and do not run
any `launchctl` command against `gui/<uid>`. The dry run (`node packages/cli/src/main.ts daemon install`, exit 2) writes
nothing and may be shown to Nilay. The real install waits for a separate go; when it comes, it uses the installed-copy
architecture (D21) already implemented here.

**Identity self-test refusal (review G4; nothing to run now):** if a Node upgrade breaks `node:ffi`, the agent stays
down after one stderr line in `launchd.err.log` (`aihubd: configuration error: peer-credential self-test failed…` or
`…peer credentials unavailable…`). The runbook and a future `aihub doctor` must check that the daemon is actually running
and show that line.

**Recovery after a trip, for the eventual real-install runbook (review A4; nothing to run now):** a tripped guard (or
an uncounted start failure) leaves the agent loaded but not running. After fixing the cause: run the installed copy
once by hand with `node <hub>/app/<hash>/packages/daemon/src/main.ts --reset-restart-guard` (it clears the guard and
starts in the foreground), stop it with Ctrl-C, then restart the agent with `launchctl kickstart -k
gui/<uid>/local.aihub.aihubd` (or log out and in). That `launchctl` call is part of the real install and needs Nilay's
go like the install itself.

---

## M3 acceptance (master plan)

- [ ] `npm test` green (M1 baseline + 112 Node tests + Swift).
- [ ] **Caller identity (v6/v7):** `peercred.test.ts` green — real connections carry the caller's uid, pid and
  audit-token identity; a request cannot supply or override `ctx`; `aihubd` without `--experimental-ffi`, or with a
  reader that fails the self-test, refuses to start; identity lost at runtime is visible in `status` and component calls
  fail closed.
- [ ] **No launchd loop on uncountable start failures (A1):** the two `daemon.test.ts` tests (`run` is a file;
  unwritable `restarts.json`) exit 0 under launchd on six consecutive starts.
- [ ] **Append-only `events`:** `db.test.ts` proves UPDATE, DELETE and INSERT OR REPLACE are rejected and the dedupe
  path holds; `crash.test.ts` proves `seq` order equals spool order across every kill and resume.
- [ ] **Bounded restarts:** `daemon.test.ts` restart-guard test (5 real kill -9 crashes → guard trips with exactly one
  log line, exits 0 under launchd, stays down, recovers with `--reset-restart-guard`) and `restart-guard.test.ts` green.
- [ ] **Log cap:** `log.test.ts` size-cap test green (one cap line, then dropped and counted).
- [ ] **Installed copy:** `launchd.test.ts` proves the plist runs `<hub>/app/<hash>/…/main.ts`, the copy answers ping,
  and editing the checkout does not change it.
- [ ] **200/200 crash trials consistent** for each of ingest, daemon, reconcile and ledger:
  `AIHUB_CRASH_TRIALS=200 node --test packages/daemon/test/crash.test.ts` (background). The snapshot workload is M6's (O4).
- [ ] **No event lost while the daemon is down**: `daemon-ingest.test.ts` green; socket answers during a 100 k backlog.
- [ ] **Degraded modes enter/exit correctly**: `disk.test.ts` green (injected source, real SQLITE_FULL). Real disk-image
  run: "not run, needs Nilay's approval" unless he approved Task 3.5 Step 8.
- [ ] Start twice → second exits 3; socket 0600 in a 0700 dir; migrate from empty and from the v1 fixture; WAL on.
- [ ] Reconciler: stub records on the next tick, offsets advance, idle/interrupted marking; real roots refused for
  `normal` adapters; `lab-only` adapters read lab-cwd sessions only.
- [ ] launchd: plist lints; install/uninstall only into a temp LaunchAgents dir; real install not done (STOP).
- [ ] Strict latency (quiet machine, review m2): `AIHUB_STRICT_LATENCY=1 node --test --test-concurrency=1
  packages/daemon/test/daemon-ingest.test.ts packages/daemon/test/daemon.test.ts` green.
- [ ] Write `docs/m3-report.md` (what was built, test counts, crash numbers and runtime, not-run items, open items) and
  commit it: `git add docs/m3-report.md && git commit -m "docs: M3 report"` (message ends with the Co-Authored-By line).

## Unresolved technical risks

| # | Risk | Mitigation / status |
|---|---|---|
| R1 | Spool growth: M3 never truncates or rotates `events.ndjson` (no-deletion rule, and the hook appends by path) | Needs a rotation protocol agreed with M2 (daemon renames the file, hook re-creates by path, daemon drains the renamed file after a grace period; archive or delete only with approval). Capped ingest passes (D17) keep a huge spool from blocking the socket meanwhile. O2 / Q6 |
| R2 | A hook killed between a short `write(2)` and its lone `\n` (M2 §1) leaves a partial line that the next hook's line is appended to → that whole line is quarantined, one real event lost (review Minor 8) | Counted in `quarantine`, never silent. Possible later improvement: try to recover a trailing valid frame after the last `{"v":1,` inside a quarantined line. Known M2/M3 limit |
| R3 | `synchronous=FULL` costs fsyncs (≈ 2–2.5 s per 100 k lines; ledger trials ≈ 0.7 s); kill -9 cannot show its power-loss benefit | Switch to `NORMAL` (safe for process crashes) if the M15 soak shows I/O load. Q5 |
| R4 | `logs/aihubd.log` has no rotation (no deletion allowed) | Capped at 10 MiB with a drop counter (D19); launchd's own logs get one line per start and are bounded by the restart guard. Rotation is decided before M15 (O3) |
| R5 | One DB connection is shared by ingest (timer) and reconciler (async ticks). Safe because every transaction is synchronous inside `tx()`; a future `await` inside a `tx()` callback would break it | Comment on `tx()` + review rule: no `await` inside `tx()`. Later milestones that need parallel readers open a second, read-only connection (WAL allows it; tested in 3.2) |
| R6 | Snapshot quotas (spec §5) are M6's; M3 reports quota pressure 0 | M6 passes `quotaUsage` to `hubComponents` |
| R7 | Socket path limit (104 bytes). The default home gives ≈ 64 bytes; a long `AIHUB_HOME` fails fast with a clear error | Tested; acceptable |
| R8 | The plist pins the `node` binary that ran the install; a node upgrade that removes that path breaks the agent (the repo checkout no longer matters: installed copy, D21) | Reinstall after a node upgrade; the restart guard stops a broken agent from looping |
| R9 | A persistent start failure (schema too new, bad threshold config) | Exits 1 and is counted; the restart guard stops respawning after 5 in 10 min (D18); configuration errors exit 0 under launchd at once |
| R11 | `node:ffi` is experimental: its API or flag may change in a later Node release; the fd comes from the undocumented `socket._handle.fd`; the `getsockopt` struct sizes are macOS ABI facts (checked against the SDK). (v6's accept-time pid → start-time race is gone in v7: identity comes from the connect-time audit token) | Node is pinned by the plist (the exact `node` binary at install). Any of these breaking makes the reader return `null`; the startup self-test (G1) then refuses the start, and a reader that breaks at runtime shows up in `status.peerCredentials.anonymousConnections` while component calls fail closed with `unauthenticated`. Every getsockopt length is checked (G3). Fallback if `node:ffi` changes: a Swift helper given the socket fd (Q9). Operator visibility after such a refusal under launchd (one stderr line, agent down) belongs in the real-install runbook and a future `aihub doctor` check (review G4) |
| R10 | A crash between `listen()` on the temp socket name and `rename()` leaves one inert `run/aihubd.<pid>.<ms>.sock` (never removed, no-deletion rule) (review Minor 13) | Accepted and documented; at most one per crash at that instant |

## Self-review

**Spec / master-plan coverage:** 3.1 → Task 3.1 (start twice → exit 3; 0600 socket; structured logs that cannot crash
the daemon; PID file + lock; socket up before components). 3.2 → Task 3.2 (all ten listed tables + FTS5 + quarantine,
migrate from empty and from the v1 fixture, WAL). 3.3 → Task 3.3 (truncated tail, duplicates ×3, out-of-order
timestamps, 100 k lines, plus every quarantine class, replaced file, allow-listed payload, capped passes). 3.4 → Task
3.4 (stub adapter: next tick ingests, offsets advance, idle/interrupted; real-store refusal; lab-only path). 3.5 → Task
3.5 (injected source + real SQLITE_FULL; disk image gated, with a procedure that can show the transitions). 3.6 → Task
3.6 (ingest, aihubd, reconcile, ledger ×200; snapshot deferred to M6 — stated). 3.7 → Task 3.7 (plist lint, temp
LaunchAgents, approval gate). Acceptance "no event lost while daemon down" → `daemon-ingest.test.ts`. Spec §8 rows
"partial spool line", "duplicate event", "daemon crash mid-write", "disk full" (daemon side) are covered; "missed event"
only with the stub (real adapters: 4.7).

**Contradictions checked:**
- Master plan 4.1 writes `sessionMeta()`; this plan uses `sessionMeta(sessionId)` and adds `limit` (D14) — adopted by
  the interfaces draft.
- The lab-session exception (spec §7.5, master plan 4.1) vs the M3 root refusal: resolved by `Adapter.mode = 'lab-only'`
  plus the reconciler's own `isLabCwd` check (D10), the "construction mode" the interfaces draft proposed (its Q25).
- Spec §5 ties 80 %/95 % to snapshot quotas; the plan now applies them to quota pressure (from M6) and uses absolute
  free bytes for the volume (D11).
- Spec §8 says disk full → "snapshots pause (pinned first), indexing pauses, DB read-only". M3 has no snapshots and
  indexing happens inside DB writes, so M3 implements "DB read-only"; `thin`/`pinned-only` are for M6 to act on.
- M2 contract §1 says `cursor` never appears in M2 spool lines; the ingester still accepts `app: "cursor"` so a later
  Cursor hook needs no daemon change. A tolerance, not a contradiction.
- `daemon-paths.ts` `spoolFile` duplicates M2's `HubPaths.spoolFile` (same value) and `SpoolRecordV1` duplicates M2's
  extended `HubEvent` — O1 reconciles both after M2 merges.

**Task dependencies:** 3.1 → 3.2 → 3.3 → 3.4 → 3.5 → 3.6 → 3.7 (3.7 needs `canonical.ts` from 3.4). `services.ts` is
replaced whole in 3.3, 3.4 and 3.5; `main.ts` in 3.1, 3.3 and 3.5; `daemon-ingest.test.ts` in 3.3 and 3.5;
`log.test.ts` in 3.1 and 3.3; `spool-fixtures.ts` in 3.3 and 3.6 — run the tasks in order. Every task's tests were run
in isolation at that task's state (see "Verified in scratch").

**Tests that could mislead (and what was done):**
- "No duplicate events" after kill -9 is guaranteed by the unique `id` alone; the harness compares stored sets with the
  committed prefix / offsets and checks the resumed totals.
- A crash harness whose kill lands before the first write or after the last proves nothing; it enforces "≥ half killed
  mid-write" per workload (the reconcile workload was enlarged to 50 × 2000 records after a first version finished too
  fast to be killed mid-write).
- Kill -9 cannot test `synchronous=FULL` (page cache survives) — stated in the harness and the report.
- The disk tests never fill a disk; they prove the state machine, the ingest gate and the real `SQLITE_FULL` path. The
  report must say so.
- The launchd "real domain" tests use a fake user home and a recording `exec`; they prove the gate logic and exact
  `launchctl` arguments, not that launchd accepts the plist (only `plutil -lint` checks syntax).
- The store-root tests refuse real paths without touching them (lexical, case-folded check first); they cannot prove an
  M4 adapter honours `lab-only` inside `readRecords` — M4.1's contract suite must test that layer.
- Five racing starts proved one winner in each scratch run; a sample, not a proof — correctness rests on SQLite's fcntl
  locking (D1).
- The socket-latency test asserts < 500 ms per status call during a backlog; on a heavily loaded machine it could be
  slower. Passes are capped at 2000 lines (≈ 40–140 ms each in scratch) to leave a wide margin.

**Placeholder scan:** no TBD/TODO; every code step has complete code; every "replace the file" step shows the whole
new file.

## Verified in scratch vs not

Scratch copy: the repo at `main` 100ad7b copied (without `.git`) to the session scratchpad; the plan's code extracted
from this document task by task and run there.

| Item | Verified? |
|---|---|
| `node:sqlite` present in Node 26.7.0 (no flag, no warning), SQLite 3.53.4, FTS5 | yes |
| Each task's tests at that task's state, code extracted from this document (3.1: 40, 3.2: 14, 3.3: 13 + 17, 3.4: 14, 3.5: 14, 3.6: 5, 3.7: 13 — all pass, 0 fail) | yes (v7) |
| Full Node suite after all tasks (`sh scripts/check.sh --node-only`): 53 files, **425 tests, 425 pass** (M1 313 + 112) | yes (v7) |
| v1-shaped tests survive a tightening migration: with a simulated migration 2 that rebuilds `items` with `body TEXT NOT NULL` and adds columns to `records` and `events` (plus its golden), `db`, `daemon-ingest` and `ingest` pass; the old current-version constraints test fails there with `NOT NULL constraint failed: items.body` | yes (v6.1) |
| Peer credentials through `node:ffi` on this Mac: a real connection reports uid 501, the client's pid, its pidversion and an 8-word audit token whose pid and euid match (v7); `LOCAL_PEERTOKEN = 6` and `audit_token_t = 8 × u32` checked in the SDK headers | yes (v7) |
| A spawned `aihubd` passes its startup self-test (`status.peerCredentials = {reader: true, selfTest: 'ok', anonymousConnections: 0}`) | yes (v7) |
| pid reuse itself (a new process getting a pid the old caller had) | not reproduced: it cannot be forced in a test. Covered by the kernel's pidversion semantics and the test that two processes never share an identity |
| A1: `run` is a file / `restarts.json` unwritable → six launchd-mode starts each exit `0,0,0,0,0,0` with one stderr line each (by hand: exit 5) | yes |
| V2: a placeholder `schema-v2.sql` with a simulated migration 2 fails the golden test; the generated golden passes | yes |
| Reduced crash run on the merge-blocker code (`AIHUB_CRASH_TRIALS=20`): ingest 20/20 killed mid-ingest, aihubd 18/20, reconcile 20/20, ledger 20/20 — all consistent | yes |
| Version-agnostic DB tests: with a simulated migration 2 (plus its golden `schema-v2.sql`) appended, `db`, `daemon-ingest`, `ingest` and `crash` tests pass unchanged (32/32) | yes (v4.1) |
| Append-only `events`: the `INSERT OR REPLACE` rejection really depends on `recursive_triggers` (with the pragma removed, the test fails) | yes |
| Restart guard end to end: 3 clean stops, 5 real kill -9 crashes, then starts under `AIHUB_LAUNCHD=1` exit 0 with one log line; manual start exits 4; `--reset-restart-guard` recovers | yes |
| Installed copy: install into a temp hub home copies the sources, the plist points into `<hub>/app/<hash>`, and `aihubd` started from the copy answers ping | yes |
| Socket latency during a 100 k-line backlog: first ping 132–181 ms after spawn, max status latency 121–341 ms (341 ms only with 5000-line passes; 2000-line passes ≤ 140 ms) | yes |
| Real `SQLITE_FULL` via `PRAGMA max_page_count` → read-only, failed batch rolled back, backlog ingested after room returns (this test found that `tx()` masked the original error when SQLite had already rolled back — fixed) | yes |
| Crash harness at **200 trials per workload** (fix-round code; the approval amendments do not change any write path, and the 5-trial harness was re-run on the amended code): ingest 200/200 consistent (199 killed mid-ingest, 95 s); aihubd 200/200 (189 mid-ingest, 84 s); reconcile 200/200 (200 mid-write, 88 s); ledger 200/200 (200 mid-write, 131 s); total 6 min 37 s | yes (scratch, background) |
| Harness catches a real bug (offset committed in a separate transaction): 20-trial run fails on its first trial; a 5-trial run once missed it (probabilistic at the default count) | yes |
| `plutil -lint` on the rendered plist | yes |
| Swift tests | not re-run (M3 changes no Swift code) |
| Typecheck | not run (no TypeScript compiler installed) |
| Real disk-image run | **not run — needs Nilay's approval** |
| Real `~/Library/LaunchAgents` install / any `launchctl` | **not run — STOP, Nilay only** |
| Behaviour with M2's real Swift hook writing the spool | not run (M2 not implemented); tested against the M2 contract shape with synthetic lines |

## Open items

- **O1** After M2 merges: take `spoolFile` from `packages/core/src/paths.ts`, use core's extended `HubEvent` instead of
  `SpoolRecordV1`, and add a test that the daemon ingests exactly M2's `testdata/vectors/hubevent.json` line.
- **O2** Spool rotation protocol with M2 (R1).
- **O3** Log rotation and retention (R4).
- **O4** M6 adds a `snapshot` workload to the crash harness and re-runs ×200; M6 passes `quotaUsage`.
- **O5** M2 contract is draft v2: re-check `spool-record.ts` against its final version before implementing.
- **O6** Interfaces Q24 (`readItems` on the `Adapter` interface) is not adopted in M3: the reconciler stores
  metadata only, so it has no use for items; M5 can call `readItems` on M4 adapters directly. Additive later if needed.
- **O7** Interfaces Q26: `records.at` stays `NOT NULL`; M4's documented fallback time (`toAdapterRecord`) is acceptable
  as long as M8/M9 never present it as a recorded time (their `NormalisedRecord.at` keeps `null`).

## Rulings (Nilay, 2026-11-13) — the former open questions

| # | Question | Ruling |
|---|---|---|
| Q1 | Exclusive SQLite lock as the single-instance lock (D1) | **Decided 2026-11-13 (recommendation adopted).** |
| Q2 | `quarantine` table with ≤ 4 KiB samples (D6) | **Decided 2026-11-13 (recommendation adopted).** |
| Q3 | Where the launchd agent runs from | **"Keep the installed-copy architecture for the daemon."** → D21, Task 3.7. |
| Q4 | Degraded thresholds (D11) | **"Use the proposed configurable disk thresholds initially."** → defaults kept, configurable (D20). |
| Q5 | `synchronous=FULL` vs `NORMAL` (D5) | **Decided 2026-11-13 (recommendation adopted):** keep FULL unless the M15 soak shows I/O load. |
| Q6 | Spool and log growth | Spool and log rotation beyond the crash-loop and log-size caps **is decided before M15** (O2, O3). |
| Q7 | launchd retry on persistent start failure | **"Prevent repeated daemon crashes from creating endless restart loops or excessive logs."** Overrides the earlier recommendation → D18 (restart guard), D19 (log cap). |
| — | Real launchd install | **"Do not install the real background daemon or modify launchd yet."** → Task 3.7 Step 9 STOP. |
| — | Disk images | **"Do not create or mount test disk images without separate approval."** → Task 3.5 Step 8 STOP. |
| — | Temp cleanup | **"Allowed only for clearly identified, disposable lab paths after validation and a preview. Never bypass a security guard that denies deletion."** → Global Constraints. |
| — | Data and configs | Synthetic data only; existing app and Companion configs stay unchanged → Global Constraints. |

## Fix round 1 (review `reviews/m3-plan-review.md`)

| Finding | Status | Where |
|---|---|---|
| I1 lab-session exception blocked by the root guard | fixed | D10; `adapter.ts` (`mode`, `isLabCwd`), `reconciler.ts`; tests in `reconciler.test.ts`; contract §2 |
| I2 thresholds on the wrong quantity | fixed (defaults approved 2026-11-13) | D11; `disk.ts` (`nextMode` with quota + absolute free bytes); `disk.test.ts`; contract §4 |
| I3 guard fails open on `realpath` error | fixed | `canonical.ts`, `adapter.ts` `overlapsRealStore`; ENOENT-under-symlink and ELOOP tests |
| I4 logger throws → crash-loop | fixed | D16; `log.ts`, `ingest-service.ts`, `reconciler.ts`; `log.test.ts`; `logDropped` in status |
| I5 disk-image run cannot show its purpose | fixed | Task 3.5 Step 8 (512 MiB image + `AIHUB_DISK_THRESHOLDS`, expected transitions); real `SQLITE_FULL` test (it found the masked-error bug in `tx()`) |
| I6 crash harness misses reconciler and daemon | fixed | `crash-worker.ts` `reconcile` workload; `crash.test.ts` `daemon` workload (real `aihubd`) |
| I7 startup blocks the socket | fixed | D2, D17; `daemon.ts` (socket first), `ingest-service.ts` (capped, yielding passes), reconciler first tick unawaited; latency test in `daemon-ingest.test.ts` |
| Minor 1 case-sensitive lexical check | fixed | `canonical.ts` `isInside` (case-folded); test |
| Minor 2 `homedir()` follows `$HOME` | fixed | `realStoreRoots` guards `homedir()` and `userInfo().homedir` |
| Minor 3 unknown spool keys stored verbatim | fixed | D15; `spool-record.ts` projection; `unknownKeys` count; test |
| Minor 4 launchd restart loop on exit 3 | fixed (exit 1 case → restart guard D18, approval amendments) | `main.ts` `AIHUB_LAUNCHD=1` → exit 0; plist env |
| Minor 5 `active` with `ended_at` set | fixed | reconciler `upSession` clears `ended_at` on revive; test |
| Minor 6 `leases` lacks `heartbeat_at` | fixed | `schema.ts` + golden |
| Minor 7 FULL vs NORMAL untested; last commit unchecked | fixed (documented + check) | `crash.test.ts` limit note; worker prints `c <offset>`, harness asserts stored ≥ last |
| Minor 8 partial line + next line lost | documented | R2 |
| Minor 9 re-install re-bootstraps | fixed | `installAgent` runs `launchctl print` first for an identical plist; test |
| Minor 10 lexical `realDomain` | fixed | canonical, case-folded comparison (fails closed); test |
| Minor 11 logs dir missing; worktree path | fixed; worktree part superseded | install creates `<hub>/logs`; the worktree refusal was replaced by the installed copy (D21, approval amendments): the checkout no longer runs |
| Minor 12 stream parsed after too-large; client JSON throw | fixed | `rpc.ts` (stop parsing, destroy; also a > 1 MiB line inside one chunk — found while testing), `client.ts` `bad-reply`; tests |
| Minor 13 leftover temp socket | documented | R10, comment in `rpc.ts` |
| Minor 14 duplicated `SpoolRecordV1` / `spoolFile` | documented | O1 |
| Minor 15 stale totals; no tsc step | fixed | "M1 baseline + N" everywhere; Global Constraints typecheck rule |
| N1 (re-review) requests ≥ 2 MiB got EPIPE instead of `too-large` | fixed | `rpc.ts`: reply + half-close, discard the client's remaining bytes, destroy when the client ends or after 1 s; `rpc.test.ts` now sends 1 MiB + 10, 2 MiB and 8 MiB in one write and requires exactly one `too-large` reply and no client error |
| Re-review observation: `freeHysteresis` ≤ 1 accepted by the test override | fixed | `parseThresholds` requires > 1; test |

## Approval amendments (2026-11-13)

Nilay approved M3 for implementation with the rulings above. Changes made to this plan for them, re-verified in scratch
(see "Verified in scratch vs not"):

| Ruling | Change |
|---|---|
| Installed-copy architecture | `launchd.ts` `installedCopy` + staging/rename copy into `<hub>/app/<hash>/`; plist runs the copy; CLI passes `sourceRoot`; the worktree refusal of fix round 1 is dropped because the checkout no longer runs; uninstall keeps copies (D21, Task 3.7, contract §5) |
| No real install / no launchd change | Task 3.7 Step 9 STOP quotes the ruling; tests use temp dirs and a fake home only |
| Bounded restarts + log cap | `restart-guard.ts` (5 unclean exits / 10 min → one log line, exit 0 under launchd, `run/restarts.json` `tripped`, `--reset-restart-guard`); configuration errors exit 0 under launchd; `log.ts` 10 MiB cap with a drop counter (D18, D19, Task 3.1, contract §0/§1) |
| Configurable thresholds | `resolveThresholds`: `config/daemon.json` `diskThresholds` < `AIHUB_DISK_THRESHOLDS`; approved defaults unchanged (D20, Task 3.5, contract §4) |
| No disk images | Task 3.5 Step 8 STOP quotes the ruling |
| Temp cleanup, synthetic data, configs unchanged | Global Constraints |
| D1, D5, D6 | marked "decided 2026-11-13 (recommendation adopted)"; rotation decided before M15 |

## v4 amendment (2026-11-13) — component RPC, append-only `events`, migration rule

Agreed with the M6 planner and approved by the coordinator as ordinary M3 development within Nilay's approval;
contract `m3-interfaces.md` draft v4. Re-verified in scratch (see "Verified in scratch vs not"), including a
reduced crash-harness pass (`AIHUB_CRASH_TRIALS=20`, all four workloads consistent: ingest 20/20 killed mid-ingest,
aihubd 18/20, reconcile 20/20, ledger 20/20) that now also checks `seq` order.

| Item | Change |
|---|---|
| (a) Component RPC registration | D22; `daemon.ts` `DaemonComponent.rpc`, `registerComponentRpc`; tests in `daemon.test.ts` (served after start, `unavailable` before, `unknown-method`, name validation, bad name = unclean start) |
| (b) Migration-append rule | D24; `schema.ts` header; `db.test.ts` "versions 1, 2, 3, … each with a golden" |
| (c) Append-only `events` | D23; `schema.ts` (`seq INTEGER PRIMARY KEY AUTOINCREMENT`, `id TEXT NOT NULL UNIQUE`, two abort triggers), `db.ts` (`recursive_triggers`), golden regenerated; `db.test.ts` (dedupe path, UPDATE/DELETE/INSERT OR REPLACE rejected, seq survives VACUUM/reopen), `ingest.test.ts` (seq follows spool order, first copy wins), `crash.test.ts` (seq order = spool order after every crash and resume) |

## v4.1 (2026-11-13) — version-agnostic schema tests (test-only)

Requested by the M5 planner (a later appended migration broke M3 tests that hard-coded v1), approved by the
coordinator. No schema, code or contract change (contract stays `m3-interfaces.md` draft v4).

| Test | Now asserts |
|---|---|
| `db.test.ts` "current schema version" | `SCHEMA_VERSION ≥ 1` and equal to the last migration's version; a fresh DB migrates to it (WAL, FK on) |
| `db.test.ts` "v1 is frozen" (new) | with only migration 1 applied: schema == v1 golden **and** the exact v1 table set and column lists |
| `db.test.ts` v1-fixture migrate-up | the v1 fixture migrates to `SCHEMA_VERSION` with data kept; a re-run is a no-op; a test-only `SCHEMA_VERSION + 1` applies on top |
| `db.test.ts` failing migration / newer DB | use `SCHEMA_VERSION + 1`; version stays `SCHEMA_VERSION` |
| `daemon-ingest.test.ts` status | `components.db.schemaVersion === SCHEMA_VERSION` |
| `db.test.ts` migration-append rule (unchanged) | versions 1, 2, 3, … without gaps, each with a golden `schema-v<N>.sql` |

## Merge-blocker round (2026-11-13) — review findings A1 and V2, plus cheap Minor ones

The M3 reviewer held the merge at `496b8fc` for A1 (Important) and V2 (Minor). Both are fixed with tests; the cheap
Minor findings A2, A3, A4 and V1 are fixed too. Contract `m3-interfaces.md` draft v5. Re-verified in scratch: every
task at its state, the full suite and a reduced crash run (see "Verified in scratch vs not").

| Finding | Status | Where |
|---|---|---|
| A1 (Important) start failures before the guard records the attempt loop under launchd | fixed | `daemon.ts` wraps non-`AlreadyRunning` lock errors and guard write errors in `UncountedStartError`; `main.ts` exits 0 for it under launchd (5 by hand) after one stderr line; two `daemon.test.ts` tests (six launchd-mode starts each → all 0). The optional "fail open on ENOSPC so a full disk can still reach read-only" is **not** done: it would make such starts uncounted — Q8 for Nilay |
| V2 (Minor) golden files only checked for existence | fixed | `db.test.ts`: for every N, `openDb(file, MIGRATIONS.slice(0, N))` must give exactly `schema-v<N>.sql`; a placeholder golden fails it |
| A2 (Minor) refused re-install leaves an unused app dir | fixed | `installAgent` checks the plist conflict before copying; `launchd.test.ts` asserts no new app dir |
| A3 (Minor) slow crash loops never bounded; stack traces in `launchd.err.log` | fixed | long horizon 20 unclean exits / 24 h; attempts list capped at 200; `installCrashHandler` writes one line per crash and exits 1; tests in `restart-guard.test.ts` |
| A4 (Minor) no recovery story under launchd | documented | Task 3.7 Step 9 runbook note (reset by hand, then `launchctl kickstart` at the real-install STOP) |
| V1 (Minor) INSERT OR REPLACE protection depended on a pragma | fixed | trigger `events_no_replace` (`RAISE(IGNORE)` for an existing id) — needs no pragma; `recursive_triggers` kept as a second layer; raw-connection test; contract adds "never insert `seq` explicitly or touch `sqlite_sequence`" |

**Q8 (new, for Nilay):** on a full disk the guard cannot record a start, so under launchd the daemon now exits 0 and
stays down until restarted (no loop, one stderr line). The alternative is to let the guard fail open on ENOSPC so the
daemon can still start and reach read-only mode, at the price of uncounted starts. *Recommendation: keep the current
behaviour (stay down, no loop) — it follows the "no endless restart loops" ruling; the spool keeps all events.*

## v6 amendment (2026-11-13) — RPC caller identity

Requested by the coordinator from the M10 security re-review (finding 2): "M3 v5 RPC handlers get no connection
context, so the daemon can't identify any socket caller." Contract `m3-interfaces.md` draft v6. The M3 plan is already
on `main` and S3 is implementing it, so this is a plan amendment on top of `9e0af1a`.

| Item | Change |
|---|---|
| Handler context | D25; `rpc.ts` `RpcContext`, `handler(params, ctx)`, `contextFor`; `daemon.ts` passes `ctx` to built-in and component handlers, adds `whoami` and `status.peerCredentials` |
| Peer credentials | `peercred.ts`: `LOCAL_PEERCRED`, `LOCAL_PEERPID`, `proc_pidinfo` start time, `identity = pid@start` via `node:ffi`; `DAEMON_NODE_FLAGS` |
| Fail closed | `main.ts` refuses to start without the flags (exit 1 by hand, 0 under launchd); the plist, test helpers and the crash harness pass the flags |
| Tests | `peercred.test.ts` (8): handleLine passes the server ctx; reader availability tracks the flag; no-flag start refused; real connection from this process and from a child process; `ctx`/`peer` in the request ignored (top level and params); frozen `ctx` in component handlers; null reader → `peer: null`. `launchd.test.ts` checks the flags in ProgramArguments |

**Q9 (new, for Nilay):** caller identity uses Node's built-in but experimental `node:ffi` (flag `--experimental-ffi`).
The alternative is a small compiled Swift helper run per connection (stable OS APIs, but a process spawn per
connection and a Swift build step for the daemon). *Recommendation: keep `node:ffi` for M3; the daemon fails closed
if it changes, and the Swift helper is the documented fallback.*

## v6.1 (2026-11-13) — v1-shaped schema tests pinned to v1 (test-only)

Relayed from M7/M8 (`reports/m7-m8-plan.md`, item M8-Q4) and approved by the coordinator. M8 appends a migration that
tightens `items` (`body TEXT NOT NULL`), so the constraints test, which inserts a v1-shaped `items` row at the current
version, would fail. No schema, code or contract change; contract stays `m3-interfaces.md` draft v6.

| Test | Change |
|---|---|
| constraints (bad enum, orphan item, tx rollback) | opens with `V1_ONLY` (the requested one-line fix) |
| records_fts, WAL second connection, events append-only, seq/VACUUM/reopen, raw-connection append-only | also open with `V1_ONLY`: they insert v1-shaped rows too, so a later migration that tightens `records`, `events` or `ingest_offsets` would break them in the same way |
| new: triggers survive every migration | at the current version, the six triggers (`events_no_replace/update/delete`, `records_ai/ad/au`) exist with exactly their v1 SQL, so moving the behaviour tests to v1 does not let a later migration silently drop the append-only rule |

## v7 amendment (2026-11-13) — review G1–G4 on the v6 caller identity

The M3 v6 review held approval for G1 and G2 (Important). Both are fixed with tests, as are G3 and G4. Contract
`m3-interfaces.md` draft v7. S3 implemented Tasks 3.1–3.7 against v5, so the **v6+v7 delta S3 applies** is listed
here in one place:

| Delta for S3 | Files |
|---|---|
| `handler(params, ctx)`, `RpcContext`, `contextFor`, frozen per connection; `handleLine` ignores any request `ctx` | `rpc.ts`, `daemon.ts` (built-ins and component wrapper), `rpc.test.ts`-compatible |
| Peer credentials from the connect-time audit token (`LOCAL_PEERTOKEN`) cross-checked with `LOCAL_PEERCRED` and `LOCAL_PEERPID`; identity `pid@v<pidversion>`; raw `auditToken`; length-checked `readSockopt` | new `peercred.ts` |
| Built-in `whoami`; `status.peerCredentials = {reader, selfTest, anonymousConnections}`; startup self-test with `requirePeerIdentity`; `IdentityUnavailableError`; component calls with `peer: null` → `unauthenticated` | `daemon.ts`, `rpc.ts` (error code) |
| `aihubd` needs `DAEMON_NODE_FLAGS`; refuses to start without `node:ffi` or when the self-test fails (exit 1 by hand, 0 under launchd) | `main.ts`, plist in `launchd.ts`, `test/helpers.ts`, `crash.test.ts`, `launchd.test.ts` |
| v1-shaped db tests open with `V1_ONLY`; trigger-survival test | `db.test.ts` (v6.1) |
| New tests | `peercred.test.ts` (11), `daemon.test.ts` component test uses a fake reader |

| Finding | Status | Where |
|---|---|---|
| G1 (Important) identity lost silently while status says active | fixed | startup self-test (`requirePeerIdentity`) refuses the start; `status.peerCredentials` reports `selfTest` and `anonymousConnections`; first anonymous connection logged once; contract rule "`peer: null` means unauthenticated"; component calls reject it (`unauthenticated`). Tests: null / wrong-pid reader → start refused and counted; runtime loss → status, one log line, `unauthenticated` |
| G2 (Important) pid-reuse window | fixed | identity from `LOCAL_PEERTOKEN` (`pid@v<pidversion>`, snapshotted at connect), cross-checked with `LOCAL_PEERCRED`/`LOCAL_PEERPID`; no `proc_pidinfo`; raw audit token exposed; R11 corrected. Tests: audit-token pid/euid match the caller; two processes never share an identity |
| G3 (Minor) unchecked getsockopt lengths | fixed | `readSockopt` requires the full struct length; test with a fake truncating getsockopt |
| G4 (Minor) operator visibility | documented | Task 3.7 Step 9 runbook note; `aihub doctor` follow-up |
| Review note: keep the daemon free of third-party code | done | Global Constraints |

**As implemented (S3 review m1).** The RPC code on the branch differs from the code blocks above in four places; the
code blocks are not rewritten, this note is authoritative where they disagree:
- `listenRpc(socketPath, runDir, handlers, reader?, hooks?)` returns `Promise<RpcServer>` (`{server, close(graceMs?,
  handlerWaitMs?)}`), not a bare `Server`.
- Each connection has a `ConnState`; the frozen per-connection `ctx` (from `contextFor`) lives in it and is passed to
  `handleLine` for every request on that connection.
- `daemon.stop()` calls `RpcServer.close()` (stop accepting, drain in-flight requests, end idle connections), not
  `server.close()`.
- `main.ts` resolves disk thresholds before the lock (a bad value is a configuration error, never a counted crash),
  then checks `node:ffi`, then starts the daemon.
