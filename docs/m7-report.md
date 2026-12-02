# M7 report — change watcher and attribution (2026-12-02)

Branch `claude/impl-m7-m8-f05c85`, base `main` @ c84625d. Plan: `docs/superpowers/plans/2026-11-13-m7-attribution.md`.

## Counts (`sh scripts/check.sh`, exit 0)

- Node: 836 tests, 833 pass, 0 fail, 3 skipped (baseline 785 pass + 3 skipped; +48 M7 tests: 45 from the plan, the
  real-helper client test running because the helper was built first, and one daemon-wiring test).
- Swift: `AIHubFSWatchCoreTests` 17 new tests pass (incl. the 5 000-file burst against the real helper); typecheck ok.
- Flakiness: client + watcher-service tests 3 × fail 0; `HelperProcessTests` 3 × pass.

## Synthetic acceptance

- Seeded undos: 3 kinds detected, 2 correctly not detected; races 20/20 reported; daemon burst 10 × 1 000 changes stored.
- Replay score (as printed, not rounded): accuracy 0.848 over 277 agent changes, 0 wrong agent, 0 wrong `exact`;
  74 of 123 user writes made during an agent call or after a rejected edit land in that agent's window (the documented
  limit that G-M7-LAB measures).

## Deviations from the plan

- Migration number: M7 is **4** (M5 = 2, M6 = 3); golden `packages/daemon/test/fixtures/schema-v4.sql`.
- M6 schema tests pinned to v3: `test/snapshots/helpers.ts` `PRE_M6_MIGRATIONS` = versions before M6's (was "all but
  M6"); `test/snapshots/catalog.test.ts` migrates to `slice(0, 3)` and asserts `SCHEMA_VERSION >= 3`.
- `swift/Package.swift`: the three M7 entries were added to the real manifest (which also has `aihub-hook-bench`).
- Daemon wiring (Step 7): new `packages/daemon/src/attribution/component.ts`; `hubComponents({ fswatch: { spawn } })`
  is **opt-in** — `main.ts` does not pass it (no installed helper path before M12). Ports: `spoolCaughtUp` from the
  in-process ingest status; `toolClass` = M6 `toolClass`; secrets = M6 `secretMatcher` over policy `secretPatterns`
  (unreadable policy → every path secret); `snapshotVersions`/`pendingRestore` = M6 engine (`blobsOf` rows with
  `blob: null` are skipped); `maxHashBytes` = policy default `staleMaxBytes` (5 MiB); worktrees = active/idle sessions,
  root via M6 `worktreeRootOf`, unwatch after 24 h. M6's change scheduler is not wired into the daemon on main, so
  `notifyFsChange` only logs; the gap is still persisted as `fswatch_state.rescan_needed` (what M9 reads). `rescanDone`
  and `onAttributed` have no caller yet (M6 scheduler / M5 exfil scan). No RPC methods (M10).

## Review fixes (reviews/m7-impl-review.md)

- I1: gaps from a read-only spell are persisted before the next write (`drainPending`), not only by `afterReadOnly()`.
- I2: a crash-loop trip flags every watched worktree (`helper-restart`); `stop()` after a trip never records a clean stop.
- M1: `fileState` opens once with `O_NOFOLLOW|O_NONBLOCK`, `fstat`s the fd and reads with a byte cap.
- M2: `git check-ignore` runs without the daemon's `GIT_*` env and with `core.fsmonitor=false`; a non-repo root = nothing ignored.
- M3: component test: an unreadable policy makes every path `secret:` with no hash.
- M4: no schema change (v4 is frozen; M8 builds on it). Attribution rows: UPDATE is blocked by trigger; DELETE is allowed
  only for a future retention job (nothing deletes today). A DELETE guard, if wanted, is a later migration.
- M5: a re-watch continues the helper's seq (no false seq-gap rescans); events at or before `sinceEventId` are dropped on resume.
- M7: `WatcherService.unwatch()` is used by the 24 h idle unwatch.
- **M6, for the contract owner (no code change):** the secret path token `secret:<sha256(abs path)>` is unsalted, so
  common names (`~/proj/.env`) are guessable from the token. It must equal the hook's token, so a change belongs in
  m2-formats / m7-attribution together.

## Not done / gated

- **G-M7-LAB** (labelled lab run, ≥ 95 % acceptance on real agent edits, Claude rewind / Codex undo): not run, no model
  launched; needs Nilay's budget approval (Task 7.6 Step 6).
- **BLOCKED**: Cursor Tab (`cursor-tab` source reserved, never produced) and Cursor checkpoints.

Spec §11: attribution accuracy is **best effort (measured)**.
