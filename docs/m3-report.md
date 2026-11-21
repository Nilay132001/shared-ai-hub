# M3 — Daemon core — report (stream S3, 2026-11-13)

Plan: `docs/superpowers/plans/2026-11-13-m3-daemon-core.md` (on main at d3f740e). Contract implemented:
`m3-interfaces.md` **draft v5**. The v6–v7 amendment (RPC caller identity, handler `ctx`) was merged to main later as
13ccb9b and is a separate follow-up branch.

## What was built

`packages/daemon` (zero dependencies, Node built-ins only) and `packages/cli`:

- `aihubd`: single-instance lock (exclusive SQLite lock), 0600 unix-socket NDJSON RPC (`ping`, `status`, component
  methods) bound by rename before any component starts, structured NDJSON log with a 10 MiB cap and drop counter,
  restart guard (5 unclean exits / 10 min, 20 / 24 h; exit 0 under launchd once tripped), `UncountedStartError`.
- SQLite schema v1: WAL, `synchronous=FULL`, STRICT tables, migrations via `user_version`, FTS5 `records_fts`,
  append-only `events` (AUTOINCREMENT `seq`, no-update/no-delete/no-replace triggers), golden schema per version.
- Spool ingester: CRC verify, quarantine (≤ 4 KiB sample + sha256), dedupe on event id, data + offset in one
  transaction, allow-listed projection, inode/shrink reset, capped yielding passes.
- Reconciler over the `Adapter` interface (stub adapter only), metadata-only records, two-layer history gate
  (`normal` adapters refused on real app stores; `lab-only` adapters read lab-cwd sessions only).
- Disk monitor: degraded modes thin / pinned-only / read-only from quota and absolute free bytes, hysteresis,
  configurable thresholds (`config/daemon.json`, `AIHUB_DISK_THRESHOLDS`), real `SQLITE_FULL` handling.
- kill -9 crash harness (ingest, real `aihubd`, reconcile, ledger).
- launchd plist, installed copy under `<hub>/app/<hash>/`, approval-gated `aihub daemon install|uninstall`.

## Tests

- `sh scripts/check.sh`: **431 Node tests, 431 pass, 0 fail** (M1 baseline 313 + 118), Swift suite passed, typecheck
  skipped (no compiler installed).
- Crash acceptance, `AIHUB_CRASH_TRIALS=200` at b1cd9c4: ingest, daemon, reconcile and ledger each **200/200
  consistent, 200/200 killed mid-write**; 10 min 36 s. (An earlier run at c5371e0 was also 200/200 per workload.)
  Limit: kill -9 keeps the OS page cache, so this proves atomicity and offset consistency, not power-loss durability.
- Wall-clock tests under load: 10/10 full Node runs pass with 54 CPU burners; crash ×20 passes under 108 burners.
  Strict latency benchmark: `AIHUB_STRICT_LATENCY=1 node --test --test-concurrency=1
  packages/daemon/test/daemon-ingest.test.ts` (first ping 141–149 ms, max status 131–150 ms, unloaded). Acceptance
  form (review m2): `AIHUB_STRICT_LATENCY=1 node --test --test-concurrency=1 packages/daemon/test/daemon-ingest.test.ts
  packages/daemon/test/daemon.test.ts`.

## Changes beyond the plan text (all reviewed)

- Store-root guard: refuses roots with `..` segments, fails closed on dangling symlinks, compares canonical store roots.
- Reconciler: deferred sessions are carried over to the next tick; per-session error isolation with a 5-strike drop.
- `aihubd` stop closes idle RPC connections (an idle client no longer blocks SIGTERM or turns a clean stop into a
  counted crash); bad disk-threshold config is a configuration error (exit 0 under launchd, nothing counted).
- launchd gate: an undeterminable target domain is refused; both `$HOME` and the account home count as the real
  domain; `/bin/launchctl` by absolute path; flag-like `--launch-agents-dir` values are usage errors.
- Timing tests: generous suite bounds, strict bounds with `AIHUB_STRICT_LATENCY=1`; crash kill windows scaled to a
  measured unkilled reference run.

## Not run

- Real APFS disk-image run (Task 3.5 Step 8): **not run, needs Nilay's approval.**
- Real `~/Library/LaunchAgents` install / any `launchctl` (Task 3.7 Step 9): **STOP, not run.**
- Behaviour with M2's real Swift hook writing the spool (M2 not merged here).

## Open items

O1–O7 of the plan stand (spool/log rotation, M2 type reconciliation, M6 snapshot crash workload). Plus: the v6–v7
contract delta; reconciler disk-full errors count toward the 5-strike drop; `client.ts` waits for its full timeout when
the daemon closes the socket (M10).
