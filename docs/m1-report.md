# M1 — Foundation: report (2026-11-11)

Plan: `docs/superpowers/plans/2026-11-11-m1-foundation.md` (Tasks 1.1–1.6). Commits 16f7679..9604e19 on `main`.

## What was built

| Task | Deliverable | Where |
|---|---|---|
| 1.1 | npm workspaces (`packages/core`, `daemon`, `cli`, `mcp`), Swift package `swift/` (AIHubHook placeholder + Swift Testing test), `scripts/check.sh` (all Node tests via `find`, fails if none are found; `swift test`; typecheck reported as skipped) | `package.json`, `scripts/check.sh`, `swift/` |
| 1.2 | Shared types: `App`, `AccessLevel`, `WorkItemState`, `ProvenanceKind`, branded `TaskId`/`WorktreeId`/`EventId`/`Ulid`, `SessionRef`, `Provenance`, `HubEvent`, plus value lists and guards | `packages/core/src/types.ts` |
| 1.3 | Hub paths (`~/Library/Application Support/AIHub`, `AIHUB_HOME` override, pure) and the `projects.toml` loader: unknown repo → `restricted`; any malformed, partial or unreadable file → every project `restricted` with the error reported | `packages/core/src/paths.ts`, `config.ts` |
| 1.4 | ULID (monotonic within a millisecond), `worktreeId = sha256(realpath)` (native realpath, so symlinks and case variants agree), event id = sha256 of app, session, **event name** and record id / hook sequence | `packages/core/src/ids.ts` |
| 1.5 | CRC-framed NDJSON codec, byte-identical to the M0 lab format (`<json>\t<crc32 hex8>\n`), with per-reason corrupt counts | `packages/core/src/frame.ts` |
| 1.6 | 29 files copied byte-for-byte from ClaudeGPT Companion (commit 4acadfbc): transcript parser/reader/tail, redactor, git (`safeGit`, `configGate`, deny list), worktree resolver, their leaf helpers and their own tests; a manifest test pins every sha256 | `packages/core/src/vendor-companion/` (+ `NOTICE.md`) |

## Test results

- `npm test` (`scripts/check.sh`): **313 Node tests, 313 passed, 0 failed**, Swift test passed, no warnings. This includes
  the M0 lab suite and Companion's own tests for every copied module.
- One Companion test is not run here: its redactor test file has a check that `jail/main.ts` wires the redactor. That file
  is out of M1's scope and was not copied, so a wrapper runs the redactor tests with exactly that one test skipped, and
  proves the skip covers only that test.
- Companion repository unchanged: `git status --porcelain` empty before and after; HEAD `4acadfbc9810596dfe0244f74978cfd3baef0fac`.
- Restricted defaults verified by tests: unknown repo, nine malformed-config classes, missing file, unreadable file.

## Limitations

- No typecheck: no TypeScript compiler is installed (installing one needs approval). Node type stripping runs the code
  and tests, but types are not checked.
- The case-variant worktree-id test ran on this case-insensitive volume; on a case-sensitive volume it skips.
- `HubEvent` is deliberately thin; M2 extends it (decision, paths, clone reference) before anything is written to disk.
- Cross-package imports must be relative paths (no package `exports`, no `npm install`).
- The Companion copy is frozen at 4acadfbc; later Companion fixes are not picked up automatically.

## Open blocker carried forward

**Cursor's main, slow and crash lab phases have not been run** (blocking, read denial, `beforeReadFile`,
`beforeShellExecution`, Tab edits, checkpoints, crash). M2 and M9 work that relies on Cursor hooks — including the Cursor
Take Over packet path (master plan 2.9) — is blocked until they run.

## Is M2 ready?

**Yes, with a short first step.** Nothing in M1 blocks the Swift fast path. M2 should start by:
1. Adding the paths it needs to `paths.ts` and spec §5 — `state/` (leases, seen, verified) and
   `config/policy.compiled.json`.
2. Publishing golden test vectors (frame lines, event ids, worktree ids, ULIDs, paths) that the TypeScript tests and the
   Swift tests both check, so the two implementations cannot drift. Swift must use Darwin `realpath(3)` for worktree ids,
   lowercase 8-hex CRC32 over the exact UTF-8 bytes, one `O_APPEND` write per line, and the same `AIHUB_HOME` rule.

Cursor-dependent M2 parts (2.9 for Cursor, Cursor payload normalisation beyond the smoke shapes) wait for the Cursor lab
phases.
