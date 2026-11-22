# M2 report: fast-path hook

Status: implemented and tested locally. Gated or unavailable items are listed under "Not run". This is a partial acceptance run (see "Deviations").

## Results

| Check | Result |
|---|---|
| `sh scripts/check.sh --node-only` | `ℹ tests 462`, `ℹ pass 462`, `ℹ fail 0` (the count includes tests from other streams in this tree) |
| `swift test --package-path swift` | `AIHubHookCoreTests`: 130 tests passed; M1 placeholder: 1 test passed; 0 failures |
| Typecheck (`tsc --noEmit`) | **not run**: `node_modules` is absent; needs `npm ci` on main |
| Benchmark | `aihub-hook-bench --out bench --n 1000 --quick`: rows=114, over50ms=2, e2eGateFailures=0, exit 0 |
| Companion repo | `git status --porcelain` line count: 0 |
| Working tree outside `bench/` and this report | clean |

## Acceptance table

| Criterion | Status | Evidence |
|---|---|---|
| Corpora pass, restricted corpus with `expectedMiss` visible | pass | `GuardCorpusTests`, `RestrictedCorpusTests` |
| Safe vs dangerous split (>= 100 each) | pass | `guardCommandCorpus` |
| Warm single-hook end-to-end p99 <= 50 ms per event type | pass | `bench/ops.md`: worst warm p99 at concurrency 1 is 6.5 ms (Edit of a 5 MB file) and 6.3 ms (codex PostToolUse Bash) |
| Cells over 50 ms listed with fallback | pass, needs Nilay sign-off | below |
| Hook works with no daemon; no network or SQLite | pass | `theBinaryAndSourcesUseNoSocketsSQLiteOrNetwork` |
| Spool holds no command text, output, secrets | pass | `spoolNeverHoldsCommandTextSecretPathsOrToolOutput`, shape vectors |
| Shell edits get stale check and clone | pass | `shellEditsNeedARecordedReadAndAreCloned` |
| Disk-full does not crash or block a safe command | pass (injected only) | injected writer; real disk image not run (G2) |
| TS and Swift vectors agree | pass | `VectorTests`, `SpoolTests`, TS vector tests |
| Typecheck green | **not run** | `node_modules` absent |
| Redaction coverage test green | pass | included in the Node run |
| Six decisions implemented | pass after review fix | policy, guard, stale, runner, edit gate, taint tests. Independent review finding C1 (a shell write into a directory cloned the whole directory tree, secret files included) was found and fixed: only regular files are cloned or hashed, and `cp`/`mv`/`install`/`ln` into a directory target the files written inside it. Tests: `DirectoryTargetTests` |
| Cursor listed as BLOCKED | pass | below; `cursorIsBlockedAndAllowed` |
| Companion untouched, no app config changed | pass | Step 3 outputs above; no step touched `~/.claude`, `~/.codex`, `~/.cursor` |

## Benchmark

This run used `--quick`, so the 50 MB stale-hash and the 100 MB and 1 GB clone cells were skipped. The plan's full run is still open.

Cells over 50 ms p99 (2):
- guard decide: 4 KB of distinct words, warm, concurrency 10: p99 57.391 ms.
- guard decide: 4 KB of distinct words, warm, concurrency 50: p99 72.299 ms.

Fallback: none in the hook. The hook has no deadline or timeout logic; what happens past the budget depends on each app's hook timeout, which is unmeasured until 2.9L (risk 20). It must not be read as fail-closed. Both cells need Nilay's sign-off on that basis.

An earlier smoke run (n = 100) also showed `claude SessionStart` cold at concurrency 1 at p99 71.6 ms. That cell was not over 50 ms in the n = 1000 run, so cold start is noisy on this machine (risk 7).

Not run:
- disk pressure 95 % and 100 % full: needs a dedicated disk image (gate G2, not approved).
- risky-command synchronous snapshot (1.5 s target): needs the M6 snapshot engine; M2 denies risky commands.
- stale-view hash 50 MB, APFS clone 100 MB and 1 GB: `--quick` run.

## Decisions as implemented

Decisions 1 to 6 and the agent-identity amendment are implemented as written in the plan, with the review fix for C1 (see the acceptance table): risky commands denied by default; edit gate built with enforcement off; stale-file check with a recorded view and the `staleCheck` switch; production tools flagged and tainted, never denied; spool privacy (no command text, shape keys only from an allow-list); packet files <= 64 KB with a 16 KB default briefing; every spool line carries `agent {pid, startMs}`.

## BLOCKED (Cursor, M0 Cursor phases not run)

Cursor decisions and denies; the Cursor packet path; Cursor hook command lines (2.12 returns none); Cursor events in the benchmark; Cursor views for the stale check. `--app cursor` exits 0 with the BLOCKED note and writes no spool line.

## Not run

- Task 2.9L (live parse check in Claude and Codex): skipped, gated by G3 and G4.
- G2 disk-image cells (disk full and disk pressure): not run.
- TypeScript typecheck: not run, `node_modules` absent (`npm ci` on main).
- Full (non-quick) benchmark cells listed above.

## Deviations

- The Task Z benchmark was run with `--quick` at the coordinator's instruction, not the full `--n 1000` run in the plan.
- Within Task 2.8, the new `types.test.ts` already passed before `types.ts` changed, so only the Swift side showed the expected failure.

## Items from the independent review (fixed in the S4 follow-up, 2026-11-21)

- M1: `g=git; $g push origin main` stays allowed (a known gap); it is now the `expectedMiss` corpus row `var-command-name` in `testdata/guard-corpus.json`, and risk 29 below.
- M2: the taint marker is now written before the deny decision returns, so a production-tool command denied by another rule (for example `psql -f .env`) still taints the session. The deny spool line still carries no `production-tool:*` flag; M5 should read the taint marker, not only hook flags. Test: `aDeniedProductionToolCommandStillTaintsTheSession`.
- M4: M2-owned Node tests are 6 (`packages/core/test/payload-fixtures.test.ts` and `policy-fixture.test.ts`, both new), plus one changed assertion in the existing `types.test.ts`. The other Node tests in 462 belong to other streams.
- Coordinator re-review TOCTOU: `Clone.before` now opens the file with `O_NOFOLLOW`, re-checks the descriptor is a regular file with `fstat`, clones from it with `fclonefileat`, and checks the clone is a regular file. A path swapped for a directory after the first check is skipped as `not-regular`. Tests: `aFileSwappedForADirectoryAfterTheCheckIsNotCloned` (fails without the fix), plus explicit `aRedirectIntoADirectoryClonesNothing` and `aSymlinkedDirectoryTargetIsNotCloned` (coverage; these already passed through the Clone-level guard).

## Unresolved risks

Unchanged from the plan's "Unresolved technical risks" (1 to 28). Measured additions: the distinct-words guard cell (about 23 ms at one thread) goes over 50 ms under 10 or more concurrent callers, so a command with about a thousand distinct words can miss the budget (risk 20); cold-start cells are noisy (risk 7). Risk 29: command names held in shell variables (`$g push`) are not expanded, so the guard misses them (review S2 M1). Live behaviour (hook timeout per app, `agent` naming a helper process, Codex `apply_patch`) is unmeasured until 2.9L.
