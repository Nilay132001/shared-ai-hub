# M8 report — task ledger and provenance (2026-12-02)

Branch `claude/impl-m7-m8-f05c85`, on top of M7 (base `main` @ c84625d). Plan: `docs/superpowers/plans/2026-11-13-m8-ledger.md`.
Contract: `m8-ledger.md` draft v8. Nilay approved M8 implementation on 2026-12-02.

## Counts (`sh scripts/check.sh`, exit 0)

- Node: 884 tests, 881 pass, 0 fail, 3 skipped (M8 adds 42: work-item 2, ledger contract 5, task 2, store 9, extract 8,
  decisions/work items 6, service 10; the rest of the growth since the M7 report is the concurrent M7 review fixes).
- Swift: 172 tests pass (139 + 18 + 14 + 1 across the packages); typecheck ok.
- First full run had 2 failures, both fixed: M5's structural redaction test (the service took a caller-supplied `redact`)
  and M3's crash worker `ledger` workload (v1-shaped `items` rows at the latest schema).

## Acceptance (synthetic)

| Criterion | Result |
|---|---|
| 0 inferred items labelled recorded | P2/P8/P9/P10 + P5 + immutability triggers; `recordedWithoutPrimary()` and `recordedDerivedWithoutConfirmation()` = 0 in every store, extractor and service test; `provenanceLabel` is the identity |
| 100 % items with a source | P1; `itemsWithoutSource()` = 0 everywhere |
| Tainted / purged content never served | text only in `item_text`; `textInImmutableRows()` = 0; retro taint after extraction nulls every text (provenance and sources kept); purge byte scan of DB + WAL clean, with a negative control; also through M5's real `applyTaint` / `purgeContent` with `contentSinks()` |
| Ambiguous identity → asks | every `AmbiguityReason` covered; the service appends nothing on `ambiguous` and keeps it for the user |
| Extractors per app | Claude / Codex / Cursor fixtures; idempotent through `dedupeKey`; real M4 `AdapterItem` mapped by `toExtractRecord` |
| `record_decision` declared; user confirmation promotes | stand-in token tests, plus `confirmFromCli` with M5's real `consumeHumanApproval` over `requireHumanApprovalForTest` (agent env, no TTY, MCP surface, wrong phrase and a token for another action refused) |
| Work-item states match evidence | 13 824-row matrix, 18 named rows, 16 seeded scenarios; re-derivation test |

## Deviations from the plan

- Migration number: M8 is **5** (M7 = 4); golden `packages/daemon/test/fixtures/schema-v5.sql`. No earlier schema test needed
  pinning (the M6/M7 pins already select by version, and M3's `db.test.ts` constraint case already used `V1_ONLY`, so the
  Task 8.3 one-line M3 change was not needed).
- `work-items.ts` `attributionOfCall`: guard is `'app' in s && 'sessionId' in s` (M7's real `cursor-tab` source has
  `sessionId` but no `app`; the plan's guard did not typecheck). Separate fix commit.
- Commit 8.3 (store) imports the 8.4 extractor in its tests, as the plan's tests do; the tree at that single commit does
  not run `store.test.ts` (fine from the 8.4 commit on).
- Task 8.6 (the plan had no code): `packages/daemon/src/ledger/service.ts` (`LedgerService`, `toExtractRecord`,
  `gitCommitsSince`, `confirmFromCli`) and `ledger/sink.ts` (`ledgerSink`, kept separate so `security/sinks.ts` pulls in
  only the store). `security/sinks.ts` now returns `[ledgerSink]`; M5's assertion in `packages/cli/test/security-cli.test.ts`
  (`contentSinks()` deep-equals `[]`, worded "M8/M9 add their sinks to it") was changed to expect `['m8-ledger']` — the only
  edit in `packages/cli`. The sink returns 0 on a DB without the ledger tables (CLI purge on an older schema).
- `ambiguous` task resolution: nothing is written (an open-question item needs a task, and attaching it to a candidate
  would be a guess); the service keeps the ambiguity per worktree (`pendingAmbiguity`) for M9/M10/M13 to show.
- `confirmFromCli` takes M5's `Approve` (production `processApprove`) and a `newId`; it mirrors M6 `engineForCli`
  (refuses a missing DB or a different `user_version`). M6 `releaseTaskPins` binds to `SnapshotEngine.releaseTaskPins`
  (it adds the 30-day grace itself).
- Service redaction: the service takes M5's `RedactContext` and a `contentAllowed(app, session)` port and redacts every
  ledger text with M5 `redactForRelease` (as `decideRecordStorage` does), written as a method on the extractor context:
  M5's structural test forbids any `redact:` property other than `redactToolOutput`. Reviewer: confirm this reading of
  that rule.
- `packages/daemon/test/crash-worker.ts` (M3): the `ledger` crash workload now opens at schema v1 (`MIGRATIONS.slice(0, 1)`),
  the same "v1-shaped rows at v1" pattern as `db.test.ts`.
- No M7 file edited (the M7 reviewer's commits 0ab5449 and bbb65e2 landed on the branch meanwhile).

## Not done / gated

- **Daemon call sites** for `LedgerService.onRecords` / `onAttributions` / `onCommits`: the reconciler (M3/M5) exposes no
  per-batch hook and M7's `onAttributed` has no caller yet; adding one would change M3/M5/M7 code. Not wired; the service
  is library-only until then.
- **M10 socket/MCP handlers** (`task_status`, `get_plan`, `record_decision`, `resolve_item`): no `wrapComponentMethod`
  exists; not added (fail closed: no ledger method is reachable).
- **`aihub confirm ITEM` command**: `packages/cli` is M10's; `confirmFromCli` is ready for it.
- **Daemon sinks**: `main.ts` does not pass M5 `security` yet, so in aihubd the sink runs only once that path is turned
  on; the CLI purge (`purgeAllContent`) uses it now.
- **M8-Q3** (reject an inferred item): not implemented, as recommended ("later").
- **BLOCKED**: Cursor paths depending on unrun Cursor M0 phases (fixtures only).

## Review fixes (`reviews/m8-impl-review.md`)

- I1 `gitCommitsSince`: `since` must be a hex commit id; `--no-ext-diff --no-textconv` and `--end-of-options` before the
  range (test: `since = '--output=<tmp>'` throws and writes no file).
- M2 Cursor terminal commands are redacted with the same `redactForRelease` context before matching.
- M3 a task's ticket keeps its source: the prompt `record` or the `commit` it came from (branch: none).
  `onRecords` now takes commits as `{ sha, subject, at }`.
- M4 no ticket keys are read from prompt text when the session's content is not allowed.
- M5 `insertOnce` turns a concurrent duplicate (unique violation) into `{ inserted: false }`.

## Follow-ups (from the review, not fixed)

- M1: `commit` items have no session scope (their source is a `commit` link with no app/session), so a per-session
  `ledgerPurgeText` / retro taint does not reach commit subjects; only a purge of `'all'` does.
- M6: the M3 crash test's `ledger` workload now runs at v1; no crash workload exercises the v5 ledger tables
  (`items` + `item_sources` + `item_text` in one transaction).

Spec §11: inferred is never shown as recorded (structural); confirmation is a best-effort pre-check (m5-policy §7.4).
