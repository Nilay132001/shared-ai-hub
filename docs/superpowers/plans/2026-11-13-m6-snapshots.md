# M6 — Snapshot engine: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task, with TDD and a review per task. Steps use checkbox
> (`- [ ]`) syntax. **Status: PLAN ONLY.** Nothing here may be implemented until Nilay approves M6 (master plan approval
> gate). Risky commands stay **denied** (`riskyAction: "deny"`, M2 decision 1) until M6 is implemented, accepted, and
> Nilay approves the switch to `snapshot-then-allow` (Task 6.10).

**Goal:** every worktree an agent works in gets restorable, catalogued, integrity-checked snapshots in a standalone git
store per repository, with an honest coverage report (spec §5.1) for every capture and a preview-first restore.

**Architecture:** a module tree `packages/daemon/src/snapshots/` inside `aihubd` (M3). Capture lists the worktree with
read-only `git ls-files` calls (never `git add`/`git status`, never the source index), classifies every path into the
§5.1 classes, streams new blobs and two parentless commits (content + coverage report) into
`snapshots/<repoId>.git` with **one** `git fast-import` run, then verifies the written tree against the scan. A SQLite
catalog (M3 `snapshots` table + one appended migration) holds rows and pins; retention thinning, quotas and M3's disk
modes decide what is kept and taken. Triggers come from M2 spool events already ingested into M3's `events` table, from
M7 (FS changes), M9 (takeover), M11 (lease change) and the CLI/app. Restore always shows the class of every affected
file first (token-bound preview, re-checked under the store lock). A pinned pre-restore snapshot is taken whenever the
restore writes the source worktree (`files`); a restore into a new directory needs nothing from the source repo, so it
works after that repo is lost (store independence, fix round 1 C1).

**Human-only actions (m10-functions v5 §5/§5a; coordinator rulings after the M10 review, Critical 3, and the M6
re-review, N1).** Restore (preview and
apply), pin and unpin are **never RPC methods and never MCP tools**. They run inside the `aihub` CLI process
(`aihub restore …`, `aihub snapshot pin|unpin …`), on an engine the CLI builds over the same database and stores, and
only after M5's `requireHumanApproval` succeeds (TTY, no agent ancestry or env marker, typed action + nonce). The
daemon socket carries exactly the m10-functions v5 §5a rows, each registered through M10's `wrapComponentMethod`,
which calls it as `(params, ctx, caller)`: the m3 v6 `ctx` (kernel peer credentials) and the identity and caller project
M10 derives from it. `snapshots.list` / `snapshots.report` are agent-read metadata filtered to the caller project
(other projects → `not-found`, no existence oracle); `snapshots.capture` is agent-write for a proven caller in its own
project, attributed to the derived identity (never a claimed session), never pins; `snapshots.sync` is always
registered but refused `policy-denied: not-enabled` for every caller until Nilay approves snapshot-then-allow. Every
handler fails closed when called without the wrapper's `caller` (reads `not-found`, writes `policy-denied`).
Because two processes can now touch one store, a **cross-process store lock** (exclusive SQLite transaction on
`<store>.lock`, released by the kernel on crash) serialises captures, restores and gc, and the M7 restore marks live in
the catalog. Like every hook- or TTY-based check, this separation is best effort against a same-uid process (spec §11,
M5 §7.4).

**Tech stack:** Node 26 (type stripping, `node:test`, `node:sqlite`), git 2.55 (`fast-import`, `ls-files`, `cat-file`,
`bundle`), macOS `/usr/bin/xattr`, `/bin/ls -le`. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-11-shared-ai-hub-design.md` §4.1 (risky-sync exception), §5, §5.1, §8, §11.
**Master plan:** M6 rows 6.1–6.8. **Contract owned by this plan:** `NOTES/contracts/m6-snapshots.md` (draft v5).
**Review:** `NOTES/reviews/m6-plan-review.md` (2 Critical, 12 Important, 12 Minor). Fix round 1 is listed at the end.

**How this file was produced.** The code blocks below were written and run in a scratch clone of `main` (100ad7b) and
then spliced into this file by a script from those verified sources (common-rules rule 7). The plan was then
re-verified by extracting every code block into a *fresh* clone of `main` and running the tests (see "Verified in
scratch vs not").

---

## Global Constraints

- Everything in the master plan's Global Constraints and `NOTES/common-rules.md` applies.
- **Synthetic data only.** Tests build git repos in `mkdtemp` roots (fixtures-lib `makeTempRoot`); fake secrets are
  materialised at runtime (`LAB_CANARY_<seed>_<n>`); no real repo, store or transcript is ever read.
- **Never write the source repo** during capture: no `git add`, `status`, `stash`, `checkout`, `reset`, `commit`,
  `clean`, `rm` anywhere in `src/snapshots/` (structural test); every source-repo git call carries `SOURCE_FLAGS`
  (`core.fsmonitor=false`, `core.hooksPath=/dev/null`) and `GIT_OPTIONAL_LOCKS=0`; every store call ignores global and
  system git config. Restore is the only writer of a source repo, and only after a preview token (Task 6.8).
- **No deletion by the session.** Tests leave their temp roots in place. Product code deletes only its own refs and
  catalog rows during thinning, followed by `git gc --prune=now` on the store (that is the retention feature, spec §5).
  Tests that run thinning do so in temp stores only.
- **Secret files:** never stored, never hashed (Nilay 2026-11-13: "Store secret-file size only, not content hashes").
  Only files > 50 MiB carry a content hash (spec §5.1 "hash and size").
- **Disk-image tests are STOPs** (real ENOSPC, filled volumes): disk modes are tested through an injected mode source.
- **Model launches are STOPs:** the master plan's "capture rate ≥ 99 % in M0-style lab runs" needs real agent sessions
  and is a separate, Nilay-approved step (Task 6.12 step 5).
- Commits: Conventional Commits, explicit paths, message ends with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push, never merge.

## Contracts consumed (by version)

| Contract | Version | What M6 uses |
|---|---|---|
| `m2-formats.md` | draft v6 | §1 spool record (`event`, `tool`, `decision`, `worktree`, `cwd`, `paths` with `secret:` refs, `clone`, `flags` incl. `risky:<class>`); §3 `secretPatterns` floor list, `riskyAction`; §8 clone manifest (secret entries size-only) |
| `m3-interfaces.md` | draft v6 (code at d73db79) | §1 RPC (`handleLine`, `RpcError`, function-level codes) and **component methods** (`DaemonComponent.rpc`, names `<component>.<verb>`, `unavailable` before start); §3 schema v1 `snapshots`, **append-only `events` with `seq` cursor**, `ingest_offsets`, migration-append rule; §4 disk modes + `quotaUsage()`; `openDb`/`migrate` |
| `m10-functions.md` | draft v5 | §1 caller identity and caller project (M10's, not M6's), §5 human-only names, §5a socket table (`snapshots.list`/`report` agent-read, `capture` agent-write, `sync` hub-internal, refused until the switch) and `wrapComponentMethod(params, ctx, caller)` |
| `m5-policy.md` | draft v3 | §2 `validateCompiledPolicy` (TS mirror of the M2 strict reader; injected for `secretPatterns`), §7 `requireHumanApproval` |
| `fixtures-lib.md` | draft v1 | §1 `createPrng`, §5 `makeTempRoot`, `writeInside`; §0 exemption: `packages/fixtures/src/git-trees.ts` may import `node:child_process` |
| interfaces draft | 58d42d1 §3 | replaced by `m6-snapshots.md` (differences listed there) |

## Decisions (Nilay may overrule)

| # | Decision | Why |
|---|---|---|
| D1 | One `git fast-import` per capture writes blobs, the content commit and the report commit; refs `refs/snap/<wt>/<ulid>` and `refs/snap-report/<wt>/<ulid>` | one process, no temp index, no source index; fast-import deduplicates against existing objects (measured: re-import adds 0 objects) |
| D2 | The coverage report lives **in the store** (report commit with `report.json`), not as a file | no extra files to delete on thinning; bundles carry reports |
| D3 | Identical trees are not recorded twice; a pin on an unchanged capture lands on the previous row | keeps the catalog small with 60 s periodic captures |
| D4 | Per-worktree in-memory stat cache (ino, size, mtimeNs, ctimeNs, mode) with a 2 s racy-mtime guard; cleared after gc | warm captures re-read only changed files (10 k files: warm p50 136 ms) — this is what makes the 1.5 s risky-sync path feasible |
| D5 | `com.apple.provenance` is not reported as an xattr | macOS sets it on every file a sandboxed process writes; reporting it would mark every file partial |
| D6 | Precedence gitignored > secret-pattern for untracked files; FIFOs/sockets/devices are a standing note (git never lists them) | matches what git sees; both are excluded anyway |
| D7 | `pre-agent-edit` spool events do **not** capture: the pre-edit clone (M2) is the pre-image; their paths are remembered so the next capture does not flag them `no-pre-edit-clone` | a capture at ingest time would be after the edit anyway |
| D8 | `pre-shell` from the spool is "as of ingest time" (best effort) and is documented so | the daemon reads the spool after the fact |
| D9 | Restore to "new worktree" = a new plain directory (not `git worktree add`) | no write to the source repo for that target |
| D10 | `new-branch` restore: parent = the HEAD recorded with the snapshot; head's version kept for excluded-but-tracked and too-large paths | the branch never drops files git has but the hub could not store |
| D11 | Mode bits other than 644/755 (e.g. 664 under umask 002) are reported `mode-not-exec` | the spec says only the exec bit is kept; the report says so per file |
| D12 | Thinning re-checks pins inside the delete transaction, drops refs of removed rows and orphan refs, then an incremental `repack -d --geometric=2` + `prune --expire=now`; a full `repack -a -d` only nightly. All under the cross-process store lock (D16) | captures, restores and gc never overlap in any process (fix round 1: I1, I4, I11) |
| D13 | Secret-pattern matching is case-insensitive and always includes M2's floor list | excludes more, never less |
| D14 | `snapshots.sync` fails closed in the hook (proposal for M2: deny `risky-snapshot-failed`) | spec §8: the guard fails closed for the risky list |
| D15 | Restore, pin and unpin are human-only: CLI process + `requireHumanApproval`, absent from the socket (`human.ts`, structural test) | an agent must not rewrite a worktree or change retention through the hub (M10 review C3) |
| D16 | Cross-process store lock (`lock.ts`) in addition to the in-process chain; acquisition polls, honours capture deadlines | the CLI engine and aihubd share stores |
| D17 | M7 restore marks are catalog rows (`snapshot_restore_marks`, 15 s), dropped at thinning | the restoring process is the CLI, the reader is aihubd |
| D18 | `snapshots.sync` (agent-reachable) refuses at ≥ 100 % quota; pins by humans/M9 handoffs may still exceed it | an agent must not grow pinned data past the quota |
| D19 | The CLI engine (`engineForCli`) never creates or migrates the DB: read-only `user_version` check first, refuse unless equal to its schema version, then M3 `openDb` (pragmas) | M3 owner: an installed older aihubd checks the version only at start; only aihubd migrates |
| D20 | Pre-restore snapshot only when the restore writes the source worktree (`files`); `new-worktree` and `new-branch` report `preRestoreSnapshot: null` with a note | a lost or broken source repo must not block a restore (independence, C1) |
| D21 | Policy `secretPatterns` (M2 file, M5 validator) reach every engine, daemon and CLI; unreadable/invalid → captures refused `policy-invalid`, never a floor-only fallback; missing file → M2's default (floors) | the hub never stores a file the policy calls secret (C2) |
| D22 | Deadlines are wall-clock from RPC receipt, checked inside every loop and passed as child-process timeouts; scan loops yield every 100 files; deadline-bound captures do not hash too-large files (size only, noted) | the deadline bounds the work, and aihubd stays responsive (I3) |
| D23 | Quota is checked before writing with an estimate of the bytes a capture would add (uncached files); agent-originated captures (socket) are quota-bounded even when pinned, with a daily cap on `snapshots.sync` pins (default 50 per repo); human and M9 handoff pins may exceed the quota | no unbounded overshoot, no agent pin-flooding (I5) |
| D24 | Bundles carry the catalog (`refs/snap-catalog`, `catalog.json` with every row incl. pins); `engine.importBundle` rebuilds store + catalog in a fresh hub home; the newest 7 bundles per repo are kept | a bundle alone restores after hub-home loss (I7) |
| D25 | `user` pins without a task are kept until unpinned (no 30 d expiry), unlike spec §5 "until task closed + 30 d" | **decision for Nilay** (review M8): with "never delete to free space" such pins can hold quota indefinitely; alternative: user pins expire 90 d after creation |
| D26 | Socket = m10 v5 §5a: `list`/`report` agent-read filtered to `caller.callerProject`; `capture` agent-write by a proven caller in its project, attributed to `caller.identity`; `sync` always registered, `policy-denied: not-enabled` until the switch; no caller → fail closed | coordinator ruling (re-review N1); M10's `guardComponents` enforces the same table |

## File Structure

```
packages/core/src/contracts/snapshot.ts         # contract types, constants, validators, repoIdOf
packages/core/test/contracts/snapshot.contract.test.ts
testdata/contracts/snapshot/v1/report-valid.json, report-invalid.json
packages/daemon/src/snapshots/
  git.ts            # git runner: clean env, SOURCE_FLAGS / STORE_ENV, streaming stdin, fast-import path quoting
  secret-match.ts   # secretPatterns (M2 floor list), case-insensitive globs
  store.ts          # repoInfo (RepoId, root, head, branch), ensureStore (bare, no alternates), dirBytes
  scan.ts           # ls-files listing (tracked, untracked, ignored, empty dirs), xattr / ACL probes
  config.ts         # strict config/snapshots.json (quotas, backupDir)
  bundle.ts         # catalog export into the store, git bundle backup/verify/prune, store-from-bundle
  capture.ts        # scan → fast-import stream, coverage report, verify-on-write, treeMap
  catalog.ts        # M6 migration SQL, Catalog (rows, pins, retention rows)
  retention.ts      # schedules, pin rules, planRetention (pure)
  integrity.ts      # verifySnapshot, fsckStore, restoreCompare
  restore.ts        # previewRestore, applyRestore (files / new directory / new branch)
  lock.ts           # cross-process store lock (exclusive SQLite transaction on <store>.lock)
  policy.ts         # policy secretPatterns loader (M2 file, injected M5 validator; fail closed)
  engine.ts         # SnapshotEngine: capture (deadline, modes, quota, dedupe), pins, thin, verify, fsck, preview/restore
  human.ts          # human-only entry points (restore, pin, unpin) for the CLI process; approval injected
  triggers.ts       # tool classes, triggersFromSpool, worktreeRootOf, parseSpoolPayload
  scheduler.ts      # per-worktree coalescing, FS debounce, periodic captures
  service.ts        # `snapshots` daemon component: events poller (seq cursor), timers, RPC methods snapshots.<verb>
packages/daemon/test/snapshots/
  helpers.ts tree-hash.ts
  config-secret capture catalog coverage-rows random-trees triggers scheduler service retention degraded integrity
  restore human policy independence sync structural (.test.ts)
packages/fixtures/src/git-trees.ts              # random trees + row builders (child_process exemption, fixtures-lib §0)
Modified (Task 6.11, M3-owned files, after M3 merges): packages/daemon/src/schema.ts, packages/daemon/src/services.ts
```

---

## Task 6.0: Preconditions (no code)

- [ ] **Step 1:** M3 is merged to `main` (`packages/daemon/src/{schema,db,rpc,daemon,services,disk}.ts` exist and
  `sh scripts/check.sh` is green), at m3-interfaces v5 (plan commit 9e0af1a): component RPC methods, append-only
  `events` with `seq` and `events_no_replace`. M6 imports `openDb`/`MIGRATIONS` (`schema.ts`, `db.ts`) and
  `RpcError`/`handleLine` (`rpc.ts`) exactly as the M3 plan at 9e0af1a defines them.
- [ ] **Step 2:** M4 Task 4.0 (shared fixture library) is merged: `packages/fixtures/src/{prng,tree}.ts` with the
  `fixtures-lib.md` v1 API. M6 uses `createPrng`, `makeTempRoot`, `writeInside` only. (The scratch verification used
  a stand-in with exactly that API subset; see "Verified in scratch vs not".)
- [ ] **Step 3:** M2 is merged (the spool exists; M3 ingests it into `events`). M6 unit tests do not need M2 code: they
  insert `events` rows directly in the M2 §1 shape.
- [ ] **Step 4:** Contracts frozen for M6 (interfaces draft §10): `m2-formats.md` §1/§8, M3 `snapshots` table,
  `m6-snapshots.md` v5, `RepoId` (contract §1), m10-functions v3 §5a (socket allowlist).
- [ ] **Step 4a:** M3 v6 (d73db79: `handler(params, ctx)` with kernel peer credentials) and M10's
  `wrapComponentMethod` (m10-functions v5 §5a) exist before Task 6.11 registers the socket methods.
- [ ] **Step 4b:** M5 Task 5.1 is merged (`validateCompiledPolicy` in `packages/core/src/security/policy.ts`) before
  Task 6.11 wires the daemon: without a policy validator the snapshots component does not start (D21).
- [ ] **Step 5:** Nilay's approval of M6 implementation is recorded in the coordinator status file.

---

## Task 6.1: Snapshot contract module and goldens

**Files:** create `packages/core/src/contracts/snapshot.ts`, `packages/core/test/contracts/snapshot.contract.test.ts`,
`testdata/contracts/snapshot/v1/report-valid.json`, `testdata/contracts/snapshot/v1/report-invalid.json`.

**Interfaces:** `CoverageClass`, `CoverageEntry`, `CoverageReportV1`, `STANDING_NOTES`, `TriggerKind`, `PinReason`,
`TriggerInput`, `PinInput`, `SnapshotRow`, `Result`/`ok`/`err`, `repoIdOf`, `parseCoverageReport`, `parseTriggerInput`,
`MAX_STORED_BYTES` (50 MiB), `SNAPSHOT_CONTRACT = {name: 'snapshot', version: 1}`.

- [ ] **Step 1: Write the goldens.**

**File: `testdata/contracts/snapshot/v1/report-valid.json`**

```json
{
 "v": 1,
 "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
 "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
 "capturedAt": 1700000000000,
 "counts": {
  "protected": 3,
  "excluded": 5,
  "excluded-but-tracked": 1,
  "partial": 12
 },
 "entries": [
  {
   "path": ".env",
   "class": "excluded",
   "reasons": [
    "secret-pattern"
   ],
   "stored": false,
   "size": 12,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": ".env.example",
   "class": "excluded-but-tracked",
   "reasons": [
    "secret-pattern"
   ],
   "stored": false,
   "size": 16,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": "git still has this file"
  },
  {
   "path": "README.txt",
   "class": "partial",
   "reasons": [
    "case-only-rename"
   ],
   "stored": true,
   "size": 2,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "acl.txt",
   "class": "partial",
   "reasons": [
    "acl"
   ],
   "stored": true,
   "size": 8,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "asset.bin",
   "class": "partial",
   "reasons": [
    "lfs-pointer"
   ],
   "stored": true,
   "size": 128,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "big.bin",
   "class": "partial",
   "reasons": [
    "too-large"
   ],
   "stored": false,
   "size": 52428801,
   "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "debug.log",
   "class": "excluded",
   "reasons": [
    "gitignored"
   ],
   "stored": false,
   "size": 18,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "empty/",
   "class": "partial",
   "reasons": [
    "empty-dir"
   ],
   "stored": false,
   "size": null,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "grow.txt",
   "class": "partial",
   "reasons": [
    "unstable"
   ],
   "stored": true,
   "size": 40,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "inner-wt/",
   "class": "excluded",
   "reasons": [
    "other-worktree"
   ],
   "stored": false,
   "size": null,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "ln",
   "class": "partial",
   "reasons": [
    "symlink"
   ],
   "stored": true,
   "size": null,
   "sha256": null,
   "linkText": "../somewhere/else",
   "mode": null,
   "note": null
  },
  {
   "path": "mod",
   "class": "partial",
   "reasons": [
    "submodule"
   ],
   "stored": true,
   "size": null,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "mode.txt",
   "class": "partial",
   "reasons": [
    "mode-not-exec"
   ],
   "stored": true,
   "size": 2,
   "sha256": null,
   "linkText": null,
   "mode": "640",
   "note": null
  },
  {
   "path": "nested/",
   "class": "excluded",
   "reasons": [
    "nested-repo"
   ],
   "stored": false,
   "size": null,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "node_modules/",
   "class": "excluded",
   "reasons": [
    "gitignored"
   ],
   "stored": false,
   "size": null,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "rf.txt",
   "class": "partial",
   "reasons": [
    "resource-fork"
   ],
   "stored": true,
   "size": 7,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "shell.ts",
   "class": "partial",
   "reasons": [
    "no-pre-edit-clone"
   ],
   "stored": true,
   "size": 3,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  },
  {
   "path": "x.txt",
   "class": "partial",
   "reasons": [
    "xattr"
   ],
   "stored": true,
   "size": 6,
   "sha256": null,
   "linkText": null,
   "mode": null,
   "note": null
  }
 ],
 "notes": [
  "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
  "outside-worktree: files outside the worktree and other worktrees are never captured",
  "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
  "between-captures: changes made and undone between two capture points are lost",
  "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
  "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
 ]
}
```

**File: `testdata/contracts/snapshot/v1/report-invalid.json`**

```json
[
 {
  "name": "version 2",
  "report": {
   "v": 2,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "secret with a hash",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "secret stored",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": true,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "hash on a non-too-large entry",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "unknown reason",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [
      "between-captures"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "empty reasons",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "absolute path",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "/etc/hosts",
     "class": "partial",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "protected class in entries",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "protected",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "missing counts key",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "counts disagree with entries",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 13
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "a standing note missing",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": "git still has this file"
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 },
 {
  "name": "excluded-but-tracked without the git-still-has-it note",
  "report": {
   "v": 1,
   "snapshot": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
   "worktree": "9999999999999999999999999999999999999999999999999999999999999999",
   "capturedAt": 1700000000000,
   "counts": {
    "protected": 3,
    "excluded": 5,
    "excluded-but-tracked": 1,
    "partial": 12
   },
   "entries": [
    {
     "path": ".env",
     "class": "excluded",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 12,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": ".env.example",
     "class": "excluded-but-tracked",
     "reasons": [
      "secret-pattern"
     ],
     "stored": false,
     "size": 16,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "README.txt",
     "class": "partial",
     "reasons": [
      "case-only-rename"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "acl.txt",
     "class": "partial",
     "reasons": [
      "acl"
     ],
     "stored": true,
     "size": 8,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "asset.bin",
     "class": "partial",
     "reasons": [
      "lfs-pointer"
     ],
     "stored": true,
     "size": 128,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "big.bin",
     "class": "partial",
     "reasons": [
      "too-large"
     ],
     "stored": false,
     "size": 52428801,
     "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "debug.log",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": 18,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "empty/",
     "class": "partial",
     "reasons": [
      "empty-dir"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "grow.txt",
     "class": "partial",
     "reasons": [
      "unstable"
     ],
     "stored": true,
     "size": 40,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "inner-wt/",
     "class": "excluded",
     "reasons": [
      "other-worktree"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "ln",
     "class": "partial",
     "reasons": [
      "symlink"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": "../somewhere/else",
     "mode": null,
     "note": null
    },
    {
     "path": "mod",
     "class": "partial",
     "reasons": [
      "submodule"
     ],
     "stored": true,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "mode.txt",
     "class": "partial",
     "reasons": [
      "mode-not-exec"
     ],
     "stored": true,
     "size": 2,
     "sha256": null,
     "linkText": null,
     "mode": "640",
     "note": null
    },
    {
     "path": "nested/",
     "class": "excluded",
     "reasons": [
      "nested-repo"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "node_modules/",
     "class": "excluded",
     "reasons": [
      "gitignored"
     ],
     "stored": false,
     "size": null,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "rf.txt",
     "class": "partial",
     "reasons": [
      "resource-fork"
     ],
     "stored": true,
     "size": 7,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "shell.ts",
     "class": "partial",
     "reasons": [
      "no-pre-edit-clone"
     ],
     "stored": true,
     "size": 3,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    },
    {
     "path": "x.txt",
     "class": "partial",
     "reasons": [
      "xattr"
     ],
     "stored": true,
     "size": 6,
     "sha256": null,
     "linkText": null,
     "mode": null,
     "note": null
    }
   ],
   "notes": [
    "git-internal: .git internals (refs, index, stash, hooks, config) are never captured",
    "outside-worktree: files outside the worktree and other worktrees are never captured",
    "permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored",
    "between-captures: changes made and undone between two capture points are lost",
    "special-files: FIFOs, sockets and devices are never captured (git does not list them)",
    "names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS"
   ]
  }
 }
]
```

- [ ] **Step 2: Write the failing contract test.**

**File: `packages/core/test/contracts/snapshot.contract.test.ts`**

```ts
// packages/core/test/contracts/snapshot.contract.test.ts — M6 contract pins (interfaces draft §0.4 rule 5): goldens
// parse, invalid goldens fail, one golden entry per §5.1 reason, RepoId rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EXCLUDED_REASONS, PARTIAL_REASONS, SNAPSHOT_CONTRACT, parseCoverageReport, parseTriggerInput, repoIdOf } from '../../src/contracts/snapshot.ts';

const dir = new URL('../../../../testdata/contracts/snapshot/v1/', import.meta.url);
const valid = JSON.parse(readFileSync(new URL('report-valid.json', dir), 'utf8'));
const invalid = JSON.parse(readFileSync(new URL('report-invalid.json', dir), 'utf8')) as { name: string; report: unknown }[];

test('snapshot contract v1: valid golden parses and covers every reason except the special-file one', () => {
  assert.deepEqual(SNAPSHOT_CONTRACT, { name: 'snapshot', version: 1 });
  const r = parseCoverageReport(valid);
  assert.ok(r);
  const seen = new Set(r!.entries.flatMap((e) => e.reasons));
  for (const reason of [...EXCLUDED_REASONS, ...PARTIAL_REASONS]) if (reason !== 'special-file') assert.ok(seen.has(reason), reason);
});

test('snapshot contract v1: every invalid golden is rejected', () => {
  assert.ok(invalid.length >= 9);
  for (const c of invalid) assert.equal(parseCoverageReport(c.report), null, c.name);
});

test('snapshot contract v1: RepoId = sha256 of the common-dir realpath; trigger validation', () => {
  assert.equal(repoIdOf('/Users/fake/dev/lab-repo/.git'), 'ad5dd168aeaff4690ecde184d87bafa71a9d7d249e4c22dd104a4fc279305f4b');
  assert.notEqual(repoIdOf('/a/.git'), repoIdOf('/b/.git'));
  assert.throws(() => repoIdOf('relative/.git'));
  const t = { kind: 'risky-sync', at: 1, worktree: 'a'.repeat(64), worktreePath: '/w', session: null, spoolEventId: null, paths: [], cloneRef: null };
  assert.ok(parseTriggerInput(t));
  assert.equal(parseTriggerInput({ ...t, kind: 'nope' }), null);
  assert.equal(parseTriggerInput({ ...t, worktreePath: 'w' }), null);
});
```

- [ ] **Step 3: Run it — expect failure** (`Cannot find module …/contracts/snapshot.ts`):
  `node --test packages/core/test/contracts/snapshot.contract.test.ts`

- [ ] **Step 4: Implement the contract module.**

**File: `packages/core/src/contracts/snapshot.ts`**

```ts
// packages/core/src/contracts/snapshot.ts — M6 snapshot contract types, constants and validators
// (contract: NOTES/contracts/m6-snapshots.md). Pure: no I/O.
import { createHash } from 'node:crypto';

export const SNAPSHOT_CONTRACT = { name: 'snapshot', version: 1 } as const;

export type CoverageClass = 'protected' | 'excluded' | 'excluded-but-tracked' | 'partial';
export const EXCLUDED_REASONS = ['gitignored', 'secret-pattern', 'nested-repo', 'other-worktree', 'special-file'] as const;
export const PARTIAL_REASONS = ['too-large', 'unstable', 'symlink', 'mode-not-exec', 'empty-dir', 'xattr', 'acl',
  'resource-fork', 'case-only-rename', 'submodule', 'lfs-pointer', 'no-pre-edit-clone'] as const;
export type ExcludedReason = (typeof EXCLUDED_REASONS)[number];
export type PartialReason = (typeof PARTIAL_REASONS)[number];
export type CoverageReason = ExcludedReason | PartialReason;

export interface CoverageEntry {
  path: string;
  class: Exclude<CoverageClass, 'protected'>;
  reasons: CoverageReason[];
  stored: boolean;
  size: number | null;
  sha256: string | null;
  linkText: string | null;
  mode: string | null;
  note: string | null;
}
export interface CoverageCounts { protected: number; excluded: number; 'excluded-but-tracked': number; partial: number }
export interface CoverageReportV1 {
  v: 1; snapshot: string; worktree: string; capturedAt: number;
  counts: CoverageCounts; entries: CoverageEntry[]; notes: string[];
}

export const STANDING_NOTES: readonly string[] = Object.freeze([
  'git-internal: .git internals (refs, index, stash, hooks, config) are never captured',
  'outside-worktree: files outside the worktree and other worktrees are never captured',
  'permissions: only the exec bit is kept; owner, group, other mode bits and ACLs are not restored',
  'between-captures: changes made and undone between two capture points are lost',
  'special-files: FIFOs, sockets and devices are never captured (git does not list them)',
  'names: file names are stored in NFC; case-only renames may not restore their case on case-insensitive APFS',
]);

export const MAX_STORED_BYTES = 50 * 1024 * 1024;   // spec §5.1 "≤ 50 MB"
export const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';
export const GIT_STILL_HAS_IT = 'git still has this file';

export type TriggerKind = 'pre-agent-edit' | 'post-agent-edit' | 'pre-shell' | 'post-shell' | 'session-start'
  | 'session-end' | 'turn-end' | 'takeover' | 'lease-change' | 'fsevents-debounce' | 'periodic-dirty' | 'risky-sync'
  | 'user' | 'pre-restore';
export const TRIGGER_KINDS: readonly TriggerKind[] = Object.freeze(['pre-agent-edit', 'post-agent-edit', 'pre-shell',
  'post-shell', 'session-start', 'session-end', 'turn-end', 'takeover', 'lease-change', 'fsevents-debounce',
  'periodic-dirty', 'risky-sync', 'user', 'pre-restore']);
export type PinReason = 'handoff' | 'pre-risky-command' | 'user' | 'pre-restore' | 'interrupted';
export const PIN_REASONS: readonly PinReason[] = Object.freeze(['handoff', 'pre-risky-command', 'user', 'pre-restore', 'interrupted']);

export interface TriggerInput {
  kind: TriggerKind; at: number; worktree: string; worktreePath: string;
  session: { app: 'claude' | 'codex' | 'cursor'; sessionId: string } | null;
  spoolEventId: string | null; paths: string[]; cloneRef: string | null;
}
export interface PinInput { reason: PinReason; task: string | null }
export interface Pin { reason: PinReason; task: string | null; until: number | null }

export interface SnapshotRow {
  v: 1; id: string; repoId: string; worktree: string; worktreePath: string; ref: string; commit: string; tree: string;
  reportRef: string; capturedAt: number; trigger: TriggerKind; session: { app: string; sessionId: string } | null;
  spoolEventId: string | null; head: string | null; branch: string | null; counts: CoverageCounts;
  status: 'ok' | 'partial' | 'failed'; integrity: 'ok' | 'unverified' | 'failed'; pins: Pin[];
  detail: string | null;     // e.g. `risky:git-reset-hard` for a risky-sync capture (v5)
}

export type Result<T, E extends string> = { ok: true; value: T } | { ok: false; error: E; detail: string };
export const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
export const err = <E extends string>(error: E, detail: string): { ok: false; error: E; detail: string } => ({ ok: false, error, detail });

/** RepoId = sha256 of realpath(git common dir). The caller passes the realpath. */
export function repoIdOf(commonDirRealpath: string): string {
  if (!commonDirRealpath.startsWith('/')) throw new Error('repoIdOf: absolute realpath required');
  return createHash('sha256').update(commonDirRealpath, 'utf8').digest('hex');
}

const HEX64 = /^[0-9a-f]{64}$/;
const isStr = (x: unknown): x is string => typeof x === 'string';
const isNullOr = <T>(x: unknown, f: (y: unknown) => y is T): boolean => x === null || f(x);
const isInt = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

/** Validates a CoverageReportV1 (unknown fields ignored, contract rule 3 for non-security contracts). */
export function parseCoverageReport(x: unknown): CoverageReportV1 | null {
  if (typeof x !== 'object' || x === null) return null;
  const r = x as Record<string, unknown>;
  if (r.v !== 1 || !isStr(r.snapshot) || !isStr(r.worktree) || !isInt(r.capturedAt)) return null;
  if (!Array.isArray(r.entries) || !Array.isArray(r.notes) || !r.notes.every(isStr)) return null;
  const c = r.counts as Record<string, unknown> | null;
  if (typeof c !== 'object' || c === null) return null;
  for (const k of ['protected', 'excluded', 'excluded-but-tracked', 'partial']) if (!isInt(c[k])) return null;
  if (!STANDING_NOTES.every((n) => (r.notes as string[]).includes(n))) return null;    // every standing note, always
  const reasons = new Set<string>([...EXCLUDED_REASONS, ...PARTIAL_REASONS]);
  const byClass: Record<string, number> = { excluded: 0, 'excluded-but-tracked': 0, partial: 0 };
  for (const e0 of r.entries) {
    if (typeof e0 !== 'object' || e0 === null) return null;
    const e = e0 as Record<string, unknown>;
    if (!isStr(e.path) || e.path === '' || e.path.startsWith('/')) return null;
    if (!['excluded', 'excluded-but-tracked', 'partial'].includes(e.class as string)) return null;
    if (!Array.isArray(e.reasons) || e.reasons.length === 0 || !e.reasons.every((y) => isStr(y) && reasons.has(y))) return null;
    if (typeof e.stored !== 'boolean') return null;
    if (!isNullOr(e.size, isInt) || !isNullOr(e.linkText, isStr) || !isNullOr(e.mode, isStr) || !isNullOr(e.note, isStr)) return null;
    if (!(e.sha256 === null || (isStr(e.sha256) && HEX64.test(e.sha256)))) return null;
    if (e.sha256 !== null && !(e.reasons as string[]).includes('too-large')) return null;      // hash only for too-large
    if ((e.reasons as string[]).includes('secret-pattern') && (e.sha256 !== null || e.stored)) return null;
    if (e.class === 'excluded-but-tracked' && e.note !== GIT_STILL_HAS_IT) return null;
    byClass[e.class as string]++;
  }
  for (const k of ['excluded', 'excluded-but-tracked', 'partial']) if (c[k] !== byClass[k]) return null;   // counts = entries
  return r as unknown as CoverageReportV1;
}

export function parseTriggerInput(x: unknown): TriggerInput | null {
  if (typeof x !== 'object' || x === null) return null;
  const t = x as Record<string, unknown>;
  if (!TRIGGER_KINDS.includes(t.kind as TriggerKind) || !isInt(t.at) || !isStr(t.worktree) || !HEX64.test(t.worktree)) return null;
  if (!isStr(t.worktreePath) || !t.worktreePath.startsWith('/')) return null;
  if (!Array.isArray(t.paths) || !t.paths.every(isStr) || !isNullOr(t.cloneRef, isStr) || !isNullOr(t.spoolEventId, isStr)) return null;
  if (t.session !== null) {
    const s = t.session as Record<string, unknown>;
    if (typeof s !== 'object' || !['claude', 'codex', 'cursor'].includes(s.app as string) || !isStr(s.sessionId)) return null;
  }
  return t as unknown as TriggerInput;
}
```

- [ ] **Step 5: Run — expect `ℹ pass 3`, `ℹ fail 0`.**
- [ ] **Step 6: Commit.**
  `git add packages/core/src/contracts/snapshot.ts packages/core/test/contracts/snapshot.contract.test.ts testdata/contracts/snapshot/v1 && git commit -m "feat(core): M6 snapshot contract types, validators and goldens"` (+ trailer)

---

## Task 6.2: Primitives — git runner, secret patterns, store, scan, config, bundle

**Files:** create `packages/daemon/src/snapshots/{git,secret-match,store,scan,config,bundle,lock}.ts`,
`packages/daemon/test/snapshots/config-secret.test.ts`. (`config.ts` imports two constants from `engine.ts`, written
in Task 6.3; its test runs at the end of Task 6.3.)

**Interfaces:** `gitSync/gitText/gitStream/splitZ/fastImportPath/subcommand`, `SOURCE_FLAGS`, `STORE_ENV`,
`cleanEnv`; `secretMatcher(patterns)`, `DEFAULT_SECRET_PATTERNS`; `repoInfo(path, env)`, `ensureStore(dir, repoId)`,
`checkStore`, `storePath`, `storeGit`, `dirBytes`, `StoreRefusedError`; `listWorktree(root, env)`, `attrFlags(paths)`,
`IGNORED_XATTRS`; `parseSnapshotConfig`, `loadSnapshotConfig`, `SnapshotConfigError`; `exportCatalog`, `readCatalogExport`,
`backupStore`, `pruneBundles`, `verifyBundle`, `storeFromBundle`, `CATALOG_REF`; `acquireStoreLock(file, {signal, timeoutMs})`, `storeLockFile`, `LockTimeoutError`.

- [ ] **Step 1: Write the failing test** (secret patterns + config).

**File: `packages/daemon/test/snapshots/config-secret.test.ts`**

```ts
// packages/daemon/test/snapshots/config-secret.test.ts — secret-pattern matching (M2 §3 floor list, case-insensitive,
// '/' patterns on the whole path) and the strict config/snapshots.json reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { DEFAULT_SECRET_PATTERNS, secretMatcher } from '../../src/snapshots/secret-match.ts';
import { DEFAULT_SNAPSHOT_CONFIG, SnapshotConfigError, loadSnapshotConfig, parseSnapshotConfig } from '../../src/snapshots/config.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';

test('secret patterns: built-in floor list always applies; basename vs whole-path patterns; case-insensitive', () => {
  const m = secretMatcher(['*.secret']);
  const yes = ['.env', 'a/.env.local', '.ENV', 'k/x.pem', 'id.key', 'id_rsa', 'id_ed25519.pub', 'credentials', 'aws/credentials.json',
    '.netrc', 'terraform.tfstate.backup', 'home/.docker/config.json', '.kube/config', 'x.SECRET', 'service-account-prod.json', 'a/.git-credentials'];
  const no = ['env', 'src/environment.ts', 'pem.txt', 'keys/readme.md', 'docker/config.json', 'kube/config', 'credentialsx', 'notes.secrets'];
  for (const p of yes) assert.equal(m(p, `/Users/fake/dev/lab-repo/${p}`), true, p);
  for (const p of no) assert.equal(m(p, `/Users/fake/dev/lab-repo/${p}`), false, p);
  assert.ok(DEFAULT_SECRET_PATTERNS.length >= 25);
});

test('config/snapshots.json: missing → defaults; strict on unknown keys, types and version', () => {
  const dir = makeTempRoot('snapcfg');
  assert.deepEqual(loadSnapshotConfig(join(dir, 'none.json')), DEFAULT_SNAPSHOT_CONFIG);
  writeFileSync(join(dir, 'ok.json'), JSON.stringify({ v: 1, quotaRepoBytes: 1000, quotaTotalBytes: 4000, backupDir: '/Volumes/backup' }));
  assert.deepEqual(loadSnapshotConfig(join(dir, 'ok.json')), { quotaRepoBytes: 1000, quotaTotalBytes: 4000, backupDir: '/Volumes/backup' });
  for (const bad of ['[]', 'nope', '{"v":2}', '{"v":1,"extra":1}', '{"v":1,"quotaRepoBytes":-1}', '{"v":1,"backupDir":"rel"}',
    '{"v":1,"quotaRepoBytes":5000,"quotaTotalBytes":10}']) {
    assert.throws(() => parseSnapshotConfig(bad), SnapshotConfigError, bad);
  }
});
```

- [ ] **Step 2: Implement.**

**File: `packages/daemon/src/snapshots/git.ts`**

```ts
// packages/daemon/src/snapshots/git.ts — run git with a clean environment. Source-repo commands keep the user's git
// config (so ignore rules match what the user sees) but never run fsmonitor or hooks and never take optional locks;
// store commands ignore global and system config entirely.
import { execFileSync, spawn } from 'node:child_process';

export class GitError extends Error {
  readonly code: number | null;
  readonly stderr: string;
  constructor(message: string, code: number | null, stderr: string) { super(message); this.code = code; this.stderr = stderr; }
}

export interface GitEnv { [k: string]: string }

/** process.env without any GIT_* variable (a daemon started from a git hook must not inherit GIT_DIR etc.). */
export function cleanEnv(extra: GitEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_') && v !== undefined) env[k] = v;
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';
  return { ...env, ...extra };
}

export const SOURCE_FLAGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false'];
export const STORE_ENV: GitEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

export interface GitOpts { cwd?: string; env?: GitEnv; input?: string | Buffer; maxBuffer?: number; timeoutMs?: number }

/** The git subcommand of an argument list (skips `-c k=v`, `--git-dir X`, `--work-tree X`, `-C X`). */
export function subcommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (['-c', '--git-dir', '--work-tree', '-C'].includes(args[i])) { i++; continue; }
    if (!args[i].startsWith('-')) return args[i];
  }
  return '?';
}

export function gitSync(args: string[], o: GitOpts = {}): Buffer {
  try {
    return execFileSync('git', args, { cwd: o.cwd, env: cleanEnv(o.env), input: o.input, maxBuffer: o.maxBuffer ?? 1 << 30,
      stdio: ['pipe', 'pipe', 'pipe'], timeout: o.timeoutMs, killSignal: 'SIGKILL' });
  } catch (e) {
    const x = e as { status?: number; stderr?: Buffer; message: string };
    const stderr = x.stderr?.toString('utf8') ?? '';
    throw new GitError(`git ${subcommand(args)} failed: ${stderr.trim().slice(0, 300)}`, x.status ?? null, stderr);
  }
}

export const gitText = (args: string[], o: GitOpts = {}): string => gitSync(args, o).toString('utf8');

/** Splits NUL-terminated output; drops the trailing empty element. */
export function splitZ(b: Buffer | string): string[] {
  const s = typeof b === 'string' ? b : b.toString('utf8');
  const parts = s.split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

export interface StreamingGit {
  write(chunk: string | Buffer): Promise<void>;
  end(): Promise<{ stdout: Buffer; stderr: string }>;
  kill(): void;
}

/** A git process fed through stdin with backpressure (used for fast-import). `signal` aborts it (deadline). */
export function gitStream(args: string[], o: GitOpts & { signal?: AbortSignal } = {}): StreamingGit {
  const child = spawn('git', args, { cwd: o.cwd, env: cleanEnv(o.env), stdio: ['pipe', 'pipe', 'pipe'], signal: o.signal });
  const out: Buffer[] = [];
  const errb: Buffer[] = [];
  child.stdout.on('data', (d: Buffer) => out.push(d));
  child.stderr.on('data', (d: Buffer) => errb.push(d));
  let failure: Error | null = null;
  child.on('error', (e) => { failure = e; });
  child.stdin.on('error', (e) => { failure ??= e; });
  const done = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return {
    write(chunk) {
      if (failure) return Promise.reject(failure);
      if (child.stdin.write(chunk)) return Promise.resolve();
      return new Promise((res, rej) => {
        const onDrain = () => { cleanup(); res(); };
        const onClose = () => { cleanup(); rej(failure ?? new GitError('git exited while writing', null, Buffer.concat(errb).toString('utf8'))); };
        const cleanup = () => { child.stdin.off('drain', onDrain); child.off('close', onClose); };
        child.stdin.once('drain', onDrain);
        child.once('close', onClose);
      });
    },
    async end() {
      child.stdin.end();
      const code = await done;
      const stderr = Buffer.concat(errb).toString('utf8');
      if (failure) throw failure;
      if (code !== 0) throw new GitError(`git ${subcommand(args)} exited ${code}: ${stderr.trim().slice(0, 300)}`, code, stderr);
      return { stdout: Buffer.concat(out), stderr };
    },
    kill() { child.kill('SIGKILL'); },
  };
}

/** Quote a path for fast-import (C-style, always quoted). */
export function fastImportPath(p: string): string {
  let s = '"';
  for (const b of Buffer.from(p, 'utf8')) {
    if (b === 0x22) s += '\\"';
    else if (b === 0x5c) s += '\\\\';
    else if (b === 0x0a) s += '\\n';
    else if (b < 0x20 || b >= 0x7f) s += '\\' + b.toString(8).padStart(3, '0');
    else s += String.fromCharCode(b);
  }
  return s + '"';
}
```

**File: `packages/daemon/src/snapshots/secret-match.ts`**

```ts
// packages/daemon/src/snapshots/secret-match.ts — secret-pattern matching for snapshot exclusion (spec §5.1).
// Patterns are M2 policy `secretPatterns` (m2-formats §3): basename globs; a pattern containing '/' matches the whole
// path. Matching is case-insensitive (excludes more, never less). The built-in floor list is always included.
export const DEFAULT_SECRET_PATTERNS: readonly string[] = Object.freeze([
  '.env*', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', 'credentials',
  'credentials.*', '.netrc', '.pgpass', '.npmrc', '.pypirc', '.git-credentials', '**/.docker/config.json',
  '**/.kube/config', 'terraform.tfstate*', '*.keystore', '*.jks', '*.ppk', '.htpasswd', '**/.config/gh/hosts.yml',
  'service-account*.json',
]);

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'is');
}

export interface SecretMatcher { (relPath: string, absPath: string): boolean }

export function secretMatcher(patterns: readonly string[] = []): SecretMatcher {
  const all = [...new Set([...DEFAULT_SECRET_PATTERNS, ...patterns])];
  const base = all.filter((p) => !p.includes('/')).map(globToRegExp);
  const whole = all.filter((p) => p.includes('/')).map(globToRegExp);
  return (rel, abs) => {
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    if (base.some((r) => r.test(name))) return true;
    return whole.some((r) => r.test(rel) || r.test(abs) || r.test(abs.replace(/^\//, '')));
  };
}
```

**File: `packages/daemon/src/snapshots/store.ts`**

```ts
// packages/daemon/src/snapshots/store.ts — one standalone bare store per source repo, no alternates (spec §5, 6.1, 6.8).
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { repoIdOf } from '../../../core/src/contracts/snapshot.ts';
import { STORE_ENV, SOURCE_FLAGS, gitSync, gitText } from './git.ts';

export class StoreRefusedError extends Error {}

export interface RepoInfo { repoId: string; commonDir: string; worktreePath: string; head: string | null; branch: string | null }

/** Worktree root (canonical) and repo identity. Throws GitError if `path` is not inside a git worktree. */
export function repoInfo(path: string, env: Record<string, string> = {}): RepoInfo {
  const real = realpathSync.native(path);
  const top = gitText([...SOURCE_FLAGS, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
    { cwd: real, env }).split('\n');
  const worktreePath = realpathSync.native(top[0]);
  const commonDir = realpathSync.native(top[1]);
  let head: string | null = null;
  let branch: string | null = null;
  try { head = gitText([...SOURCE_FLAGS, 'rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: worktreePath, env }).trim() || null; } catch { head = null; }
  try { branch = gitText([...SOURCE_FLAGS, 'symbolic-ref', '-q', '--short', 'HEAD'], { cwd: worktreePath, env }).trim() || null; } catch { branch = null; }
  return { repoId: repoIdOf(commonDir), commonDir, worktreePath, head, branch };
}

export const storePath = (snapshotsDir: string, repoId: string): string => join(snapshotsDir, `${repoId}.git`);

/** Create (if needed) and check the store. Never has alternates; config pinned. */
export function ensureStore(snapshotsDir: string, repoId: string): string {
  if (!/^[0-9a-f]{64}$/.test(repoId)) throw new Error('ensureStore: bad repoId');
  mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });
  const dir = storePath(snapshotsDir, repoId);
  if (!existsSync(dir)) {
    gitSync(['init', '-q', '--bare', '--object-format=sha1', dir], { env: STORE_ENV });
    for (const [k, v] of [['gc.auto', '0'], ['core.logAllRefUpdates', 'false'], ['core.precomposeUnicode', 'true'],
      ['receive.denyDeletes', 'false'], ['gc.reflogExpire', 'now']]) {
      gitSync(['--git-dir', dir, 'config', k, v], { env: STORE_ENV });
    }
  }
  checkStore(dir);
  return dir;
}

export function checkStore(dir: string): void {
  if (existsSync(join(dir, 'objects', 'info', 'alternates'))) throw new StoreRefusedError(`store has alternates: ${dir}`);
  if (gitText(['--git-dir', dir, 'rev-parse', '--is-bare-repository'], { env: STORE_ENV }).trim() !== 'true') {
    throw new StoreRefusedError(`store is not bare: ${dir}`);
  }
}

/** Bytes used by a store directory (lstat sizes, no symlink following). */
export function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else n += lstatSync(p).size;
    }
  };
  walk(dir);
  return n;
}

export const storeGit = (dir: string, args: string[], input?: string | Buffer): Buffer =>
  gitSync(['--git-dir', dir, ...args], { env: STORE_ENV, input });
```

**File: `packages/daemon/src/snapshots/scan.ts`**

```ts
// packages/daemon/src/snapshots/scan.ts — list a worktree the way git sees it (never writing the source repo or its
// index) and probe what git cannot store: extended attributes, resource forks, ACLs.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SOURCE_FLAGS, cleanEnv, gitSync, splitZ } from './git.ts';

export interface Listing {
  tracked: Map<string, { mode: string; sha: string }>;   // index entries (stage 0 or first stage seen)
  untracked: string[];                                     // non-ignored untracked files; nested repos end with '/'
  ignored: string[];                                       // collapsed ignored paths (dirs end with '/')
  emptyDirs: string[];                                     // untracked dirs with no file below them (end with '/')
}

export function listWorktree(root: string, env: Record<string, string> = {}, timeoutMs?: number): Listing {
  const g = (args: string[]) => splitZ(gitSync([...SOURCE_FLAGS, 'ls-files', '-z', ...args], { cwd: root, env, timeoutMs }));
  const tracked = new Map<string, { mode: string; sha: string }>();
  for (const line of g(['--cached', '-s'])) {
    const tab = line.indexOf('\t');
    const [mode, sha] = line.slice(0, tab).split(' ');
    const path = line.slice(tab + 1);
    if (!tracked.has(path)) tracked.set(path, { mode, sha });
  }
  const untracked = g(['--others', '--exclude-standard']);
  const ignored = g(['--others', '--ignored', '--exclude-standard', '--directory']);
  const emptyDirs: string[] = [];
  for (const d of g(['--others', '--exclude-standard', '--directory'])) {
    if (!d.endsWith('/')) continue;
    const abs = join(root, d);
    if (existsSync(join(abs, '.git'))) continue;          // nested repo or linked worktree: reported via `untracked`
    if (!hasFileBelow(abs)) emptyDirs.push(d);
  }
  return { tracked, untracked, ignored, emptyDirs };
}

function hasFileBelow(dir: string): boolean {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const e of entries) {
    if (!e.isDirectory()) return true;
    if (hasFileBelow(join(dir, e.name))) return true;
  }
  return false;
}

export interface AttrFlags { xattr: boolean; resourceFork: boolean; acl: boolean }
export const IGNORED_XATTRS: readonly string[] = Object.freeze(['com.apple.provenance']);
const BATCH = 200;

/** xattr names per absolute path via /usr/bin/xattr (batched; ≥ 2 args so every line is prefixed with its path). */
export function probeXattrs(paths: string[], timeoutMs?: number): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const plain = paths.filter((p) => !p.includes('\n'));
  for (const p of paths.filter((p) => p.includes('\n'))) out.set(p, xattrNames([p], timeoutMs).get(p) ?? []);
  for (let i = 0; i < plain.length; i += BATCH) for (const [k, v] of xattrNames(plain.slice(i, i + BATCH), timeoutMs)) out.set(k, v);
  return out;
}

function xattrNames(batch: string[], timeoutMs?: number): Map<string, string[]> {
  const res = new Map<string, string[]>(batch.map((p) => [p, []]));
  if (batch.length === 0) return res;
  const args = batch.length === 1 ? ['--', batch[0], batch[0]] : ['--', ...batch];
  let text: string;
  try { text = execFileSync('/usr/bin/xattr', args, { env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs }).toString('utf8'); }
  catch (e) {
    if ((e as { code?: string }).code === 'ETIMEDOUT') throw e;                 // deadline: surface, never treat as "no xattrs"
    text = ((e as { stdout?: Buffer }).stdout ?? Buffer.alloc(0)).toString('utf8');   // vanished files → exit 1
  }
  // Output is in argument order: "<path>: <name>". Walk the batch in order to resolve paths containing ": ".
  let i = 0;
  const lines = batch.length === 1 && !batch[0].includes('\n') ? text.split('\n') : text.split('\n');
  for (const line of lines) {
    if (line === '') continue;
    let j = i;
    while (j < batch.length && !line.startsWith(batch[j] + ': ')) j++;
    if (j === batch.length) continue;
    i = j;
    const name = line.slice(batch[j].length + 2);
    const list = res.get(batch[j])!;
    if (!list.includes(name)) list.push(name);
  }
  return res;
}

/** Paths that carry an ACL, via /bin/ls -ldef (argument order kept; ACL lines start with " <n>: "). */
export function probeAcls(paths: string[], timeoutMs?: number): Set<string> {
  const out = new Set<string>();
  const plain = paths.filter((p) => !p.includes('\n'));
  for (let i = 0; i < plain.length; i += BATCH) {
    const batch = plain.slice(i, i + BATCH);
    let text: string;
    try { text = execFileSync('/bin/ls', ['-ldef', '--', ...batch], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs }).toString('utf8'); }
    catch (e) {
      if ((e as { code?: string }).code === 'ETIMEDOUT') throw e;
      text = ((e as { stdout?: Buffer }).stdout ?? Buffer.alloc(0)).toString('utf8');
    }
    let idx = -1;
    const present = batch.filter((p) => { try { lstatSync(p); return true; } catch { return false; } });
    for (const line of text.split('\n')) {
      if (line === '') continue;
      if (/^ \d+: /.test(line)) { if (idx >= 0) out.add(present[idx]); } else idx++;
    }
  }
  return out;
}

export function attrFlags(paths: string[], timeoutMs?: number): Map<string, AttrFlags> {
  const x = probeXattrs(paths, timeoutMs);
  const acl = probeAcls(paths, timeoutMs);
  const res = new Map<string, AttrFlags>();
  for (const p of paths) {
    const names = (x.get(p) ?? []).filter((n) => !IGNORED_XATTRS.includes(n));
    res.set(p, { xattr: names.some((n) => n !== 'com.apple.ResourceFork'), resourceFork: names.includes('com.apple.ResourceFork'), acl: acl.has(p) });
  }
  return res;
}
```

**File: `packages/daemon/src/snapshots/config.ts`**

```ts
// packages/daemon/src/snapshots/config.ts — optional `config/snapshots.json` (contract §0). Strict: unknown key, wrong
// type or version → the snapshot component does not start (the daemon logs why; nothing else is affected).
import { readFileSync } from 'node:fs';
import { DEFAULT_QUOTA_REPO_BYTES, DEFAULT_QUOTA_TOTAL_BYTES } from './engine.ts';

export interface SnapshotConfig { quotaRepoBytes: number; quotaTotalBytes: number; backupDir: string | null }
export const DEFAULT_SNAPSHOT_CONFIG: SnapshotConfig = Object.freeze({ quotaRepoBytes: DEFAULT_QUOTA_REPO_BYTES, quotaTotalBytes: DEFAULT_QUOTA_TOTAL_BYTES, backupDir: null });
export class SnapshotConfigError extends Error {}

export function parseSnapshotConfig(text: string): SnapshotConfig {
  let x: unknown;
  try { x = JSON.parse(text); } catch { throw new SnapshotConfigError('config/snapshots.json is not JSON'); }
  if (typeof x !== 'object' || x === null || Array.isArray(x)) throw new SnapshotConfigError('config/snapshots.json must be an object');
  const o = x as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !['v', 'quotaRepoBytes', 'quotaTotalBytes', 'backupDir'].includes(k));
  if (unknown.length > 0) throw new SnapshotConfigError(`config/snapshots.json: ${unknown.length} unknown key(s)`);
  if (o.v !== 1) throw new SnapshotConfigError('config/snapshots.json: v must be 1');
  const c: SnapshotConfig = { ...DEFAULT_SNAPSHOT_CONFIG };
  for (const k of ['quotaRepoBytes', 'quotaTotalBytes'] as const) {
    if (o[k] === undefined) continue;
    if (!Number.isSafeInteger(o[k]) || (o[k] as number) <= 0) throw new SnapshotConfigError(`config/snapshots.json: ${k} must be a positive integer`);
    c[k] = o[k] as number;
  }
  if (o.backupDir !== undefined && o.backupDir !== null) {
    if (typeof o.backupDir !== 'string' || !o.backupDir.startsWith('/')) throw new SnapshotConfigError('config/snapshots.json: backupDir must be an absolute path or null');
    c.backupDir = o.backupDir;
  }
  if (c.quotaRepoBytes > c.quotaTotalBytes) throw new SnapshotConfigError('config/snapshots.json: quotaRepoBytes exceeds quotaTotalBytes');
  return c;
}

/** Missing file → defaults; anything invalid → throws SnapshotConfigError. */
export function loadSnapshotConfig(file: string): SnapshotConfig {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_SNAPSHOT_CONFIG };
    throw new SnapshotConfigError(`config/snapshots.json unreadable: ${(e as NodeJS.ErrnoException).code}`);
  }
  return parseSnapshotConfig(text);
}
```

**File: `packages/daemon/src/snapshots/bundle.ts`**

```ts
// packages/daemon/src/snapshots/bundle.ts — optional nightly `git bundle` backup of a store (master plan 6.7). Off unless
// `config/snapshots.json` names a `backupDir`. Before bundling, the catalog rows of the repo are written into the store
// as `refs/snap-catalog` (catalog.json), so a bundle alone can rebuild a store AND its catalog after hub-home loss
// (review I7). The bundle is written under a temp name, verified, then renamed; the last `keep` bundles per repo are kept.
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { STORE_ENV, gitSync } from './git.ts';
import { checkStore, storeGit } from './store.ts';

export const CATALOG_REF = 'refs/snap-catalog';
export interface CatalogExportV1 { v: 1; repoId: string; exportedAt: number; rows: SnapshotRow[] }
const IDENT = { GIT_AUTHOR_NAME: 'aihub', GIT_AUTHOR_EMAIL: 'aihub@localhost', GIT_COMMITTER_NAME: 'aihub', GIT_COMMITTER_EMAIL: 'aihub@localhost' };

/** Write the catalog rows into the store (one parentless commit at refs/snap-catalog). Caller holds the store lock. */
export function exportCatalog(storeDir: string, repoId: string, rows: SnapshotRow[], now: number): string {
  const body = JSON.stringify({ v: 1, repoId, exportedAt: now, rows } satisfies CatalogExportV1);
  const blob = storeGit(storeDir, ['hash-object', '-w', '--stdin'], body).toString('utf8').trim();
  const tree = storeGit(storeDir, ['mktree'], `100644 blob ${blob}\tcatalog.json\n`).toString('utf8').trim();
  const sec = Math.floor(now / 1000);
  const commit = gitSync(['--git-dir', storeDir, 'commit-tree', tree, '-m', 'aihub snapshot catalog export'],
    { env: { ...STORE_ENV, ...IDENT, GIT_AUTHOR_DATE: `${sec} +0000`, GIT_COMMITTER_DATE: `${sec} +0000` } }).toString('utf8').trim();
  storeGit(storeDir, ['update-ref', CATALOG_REF, commit]);
  return commit;
}

export function readCatalogExport(storeDir: string): CatalogExportV1 | null {
  try {
    const x = JSON.parse(storeGit(storeDir, ['cat-file', 'blob', `${CATALOG_REF}:catalog.json`]).toString('utf8')) as CatalogExportV1;
    return x && x.v === 1 && Array.isArray(x.rows) && typeof x.repoId === 'string' ? x : null;
  } catch { return null; }
}

/** Caller holds the store lock (engine.backup). */
export function backupStore(storeDir: string, destDir: string, repoId: string, now: number, keep = 7): string {
  if (!destDir.startsWith('/')) throw new Error('backupDir must be absolute');
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const day = new Date(now).toISOString().slice(0, 10).replaceAll('-', '');
  const final = join(destDir, `${repoId}-${day}.bundle`);
  const tmp = `${final}.tmp-${process.pid}`;
  gitSync(['--git-dir', storeDir, 'bundle', 'create', '--quiet', tmp, '--all'], { env: STORE_ENV });
  verifyBundle(tmp);
  renameSync(tmp, final);
  pruneBundles(destDir, repoId, keep);
  return final;
}

/** Keep the newest `keep` bundles of one repo (names `<repoId>-YYYYMMDD.bundle` only; nothing else is touched). */
export function pruneBundles(destDir: string, repoId: string, keep: number): string[] {
  const re = new RegExp(`^${repoId}-\\d{8}\\.bundle$`);
  const mine = readdirSync(destDir).filter((f) => re.test(f)).sort();
  const old = mine.slice(0, Math.max(0, mine.length - keep));
  for (const f of old) rmSync(join(destDir, f));
  return old;
}

export function verifyBundle(path: string): void {
  gitSync(['bundle', 'verify', '--quiet', path], { env: STORE_ENV });
}

/** Disaster recovery: a fresh bare store from a bundle, with the store config of ensureStore and its checks (review M9). */
export function storeFromBundle(bundle: string, newStoreDir: string): void {
  gitSync(['init', '-q', '--bare', '--object-format=sha1', newStoreDir], { env: STORE_ENV });
  for (const [k, v] of [['gc.auto', '0'], ['core.logAllRefUpdates', 'false'], ['core.precomposeUnicode', 'true'],
    ['receive.denyDeletes', 'false'], ['gc.reflogExpire', 'now']]) {
    gitSync(['--git-dir', newStoreDir, 'config', k, v], { env: STORE_ENV });
  }
  gitSync(['--git-dir', newStoreDir, 'fetch', '--quiet', bundle, 'refs/*:refs/*'], { env: STORE_ENV });
  checkStore(newStoreDir);
}
```

**File: `packages/daemon/src/snapshots/lock.ts`**

```ts
// packages/daemon/src/snapshots/lock.ts — cross-process store lock. Human-only actions (restore, pin, unpin) run in the
// `aihub` CLI process, not in aihubd (m10-functions §5), so captures, restores and gc of one store must exclude each
// other across processes. Same pattern as M3's daemon lock: an exclusive SQLite transaction on a lock file, released
// by COMMIT or by the kernel when the process dies. Acquisition polls (never blocks the event loop).
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class LockTimeoutError extends Error {}

export interface StoreLock { release(): void }

export async function acquireStoreLock(file: string, o: { signal?: AbortSignal; timeoutMs?: number; pollMs?: number } = {}): Promise<StoreLock> {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { timeout: 0 });
  const until = Date.now() + (o.timeoutMs ?? 10 * 60_000);
  for (;;) {
    try {
      db.exec('BEGIN EXCLUSIVE');
      let done = false;
      return { release() { if (done) return; done = true; try { db.exec('COMMIT'); } finally { db.close(); } } };
    } catch (e) {
      const busy = /locked|busy/i.test((e as Error).message);
      if (!busy) { db.close(); throw e; }
      if (o.signal?.aborted || Date.now() >= until) { db.close(); throw new LockTimeoutError('store is locked by another process'); }
      await new Promise((r) => setTimeout(r, o.pollMs ?? 25));
    }
  }
}

export const storeLockFile = (storeDir: string): string => `${storeDir}.lock`;
```

- [ ] **Step 3: Commit** (the test goes green after Task 6.3): `feat(daemon): M6 snapshot primitives (git runner, store, scan, secret patterns, config, bundle)`.

---

## Task 6.3: Engine — capture, catalog, retention, integrity, restore

The engine modules depend on each other (`engine.ts` imports capture, catalog, retention, integrity, restore), so they
land together; their behaviour is pinned by this task's tests plus the acceptance suites of Tasks 6.4–6.9. Those later
suites are written against existing code, so their "red" step is a **mutation check** (break one line, see the named
test fail, restore it).

**Files:** create `packages/daemon/src/snapshots/{capture,catalog,retention,integrity,restore,engine}.ts`,
`packages/daemon/test/snapshots/{helpers,tree-hash,capture.test,catalog.test}.ts`.

**Interfaces:** `SnapshotEngine` (contract §4): `capture`, `list`, `report`, `pin`, `unpin`, `releaseTaskPins`, `thin`,
`verify`, `fsck` (+ `orphans`), `orphanRefs`, `allRepoIds`, `backup`, `importBundle`, `syncPinsToday`, `preview`,
`restore`, `quotaUsage`, `refreshUsage`, `storeDir`, `withStore`, `storeBytesOf`, `PolicyInvalidError`; `policySecretPatterns(configDir, validate)`;
and for M7 `blobsOf(worktree, relPath)` / `pendingRestore(worktree, relPath)`; `M6_MIGRATION_SQL`,
`m6Migration(version)`, `Catalog`; `planRetention`, `pinActive`, `NORMAL_SCHEDULE`, `THIN_SCHEDULE`;
`verifySnapshot`, `fsckStore`, `restoreCompare`; `previewRestore`, `applyRestore`, `RestoreTarget`, `RestorePreview`.

- [ ] **Step 1: Write the test helpers and the failing tests.**

**File: `packages/daemon/test/snapshots/helpers.ts`**

```ts
// packages/daemon/test/snapshots/helpers.ts — engine on a temp hub home with the M3 schema + the M6 migration.
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { MIGRATIONS } from '../../src/schema.ts';
import { m6Migration } from '../../src/snapshots/catalog.ts';
import { SnapshotEngine } from '../../src/snapshots/engine.ts';
import type { EngineOptions } from '../../src/snapshots/engine.ts';
import { worktreeId } from '../../../core/src/ids.ts';
import type { TriggerInput, TriggerKind } from '../../../core/src/contracts/snapshot.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { testGitEnv } from '../../../fixtures/src/git-trees.ts';

export const M6_MIGRATIONS = [...MIGRATIONS, m6Migration(MIGRATIONS[MIGRATIONS.length - 1].version + 1)];

export function makeEngine(o: Partial<EngineOptions> = {}): { engine: SnapshotEngine; hub: string } {
  const hub = makeTempRoot('hub');
  const db = openDb(join(hub, 'db', 'aihub.sqlite'), M6_MIGRATIONS);
  const engine = new SnapshotEngine({ db, snapshotsDir: join(hub, 'snapshots'), hubHome: hub, gitEnv: testGitEnv(), ...o });
  return { engine, hub };
}

export function trig(root: string, kind: TriggerKind = 'user', at = Date.now()): TriggerInput {
  return { kind, at, worktree: worktreeId(root), worktreePath: root, session: null, spoolEventId: null, paths: [], cloneRef: null };
}

export function must<T>(r: { ok: true; value: T } | { ok: false; error: string; detail: string }): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.error}: ${r.detail}`);
  return r.value;
}
```

**File: `packages/daemon/test/snapshots/tree-hash.ts`**

```ts
// packages/daemon/test/snapshots/tree-hash.ts — thin wrapper so tests can switch to fixtures-lib `hashTree` (§5) once M4
// Task 4.0 lands; same semantics: lstat walk, never follows symlinks, 'f:<sha256>:<mode>' | 'l:<text>' | 'd'.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
export function hashTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name); const r = rel ? `${rel}/${name}` : name; const st = lstatSync(abs);
      if (st.isSymbolicLink()) out[r] = `l:${readlinkSync(abs)}`;
      else if (st.isDirectory()) { out[r] = 'd'; walk(abs, r); }
      else out[r] = `f:${createHash('sha256').update(readFileSync(abs)).digest('hex')}:${(st.mode & 0o7777).toString(8)}`;
    }
  };
  walk(root, '');
  return out;
}
```

**File: `packages/daemon/test/snapshots/capture.test.ts`**

```ts
// packages/daemon/test/snapshots/capture.test.ts — basic capture, store shape, dedupe, source repo untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, initRepo } from '../../../fixtures/src/git-trees.ts';
import { hashTree } from './tree-hash.ts';
import { makeEngine, must, trig } from './helpers.ts';
import { storeGit } from '../../src/snapshots/store.ts';

test('capture: parentless commit + report ref in a bare store without alternates; source .git untouched', async () => {
  const { engine } = makeEngine();
  const root = initRepo('cap');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  git(root, ['add', 'a.txt']); git(root, ['commit', '-q', '-m', 'c1']);
  writeFileSync(join(root, 'b.txt'), 'untracked\n');
  const before = hashTree(join(root, '.git'));
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.deepEqual(hashTree(join(root, '.git')), before, 'source .git unchanged');
  assert.equal(r.unchanged, false);
  assert.equal(r.row.counts.protected, 2);
  const store = engine.storeDir(r.row.repoId);
  assert.equal(existsSync(join(store, 'objects', 'info', 'alternates')), false);
  assert.equal(storeGit(store, ['rev-parse', '--is-bare-repository']).toString().trim(), 'true');
  assert.equal(storeGit(store, ['rev-list', '--parents', '-n', '1', r.row.commit]).toString().trim(), r.row.commit, 'parentless');
  assert.match(r.row.ref, new RegExp(`^refs/snap/${r.row.worktree}/${r.row.id}$`));
  const rep = await engine.report(r.row.id);
  assert.equal(rep?.v, 1);
  assert.equal(rep?.snapshot, r.row.id);
});

test('capture: identical tree is not recorded twice; a pin on an unchanged capture lands on the previous row', async () => {
  const { engine } = makeEngine();
  const root = initRepo('dedupe');
  writeFileSync(join(root, 'a.txt'), 'x\n');
  const a = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  const b = must(await engine.capture({ trigger: trig(root), pin: { reason: 'user', task: null }, deadlineMs: null }));
  assert.equal(b.unchanged, true);
  assert.equal(b.row.id, a.row.id);
  assert.deepEqual(b.row.pins.map((p) => p.reason), ['user']);
  assert.equal(engine.list({ worktree: a.row.worktree }).length, 1);
  writeFileSync(join(root, 'a.txt'), 'y\n');
  const c = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(c.unchanged, false);
  assert.equal(engine.list({ worktree: a.row.worktree }).length, 2);
});

test('capture: errors for a missing path and a non-repo dir', async () => {
  const { engine, hub } = makeEngine();
  const r1 = await engine.capture({ trigger: { ...trig(hub), worktreePath: join(hub, 'nope') }, pin: null, deadlineMs: null });
  assert.equal(r1.ok, false); assert.equal(!r1.ok && r1.error, 'worktree-missing');
  const r2 = await engine.capture({ trigger: trig(hub), pin: null, deadlineMs: null });
  assert.equal(r2.ok, false); assert.equal(!r2.ok && r2.error, 'not-a-repo');
});
```

**File: `packages/daemon/test/snapshots/catalog.test.ts`**

```ts
// packages/daemon/test/snapshots/catalog.test.ts — the M6 migration on top of M3 schema v1; pins and task release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openDb, userVersion } from '../../src/db.ts';
import { MIGRATIONS } from '../../src/schema.ts';
import { Catalog } from '../../src/snapshots/catalog.ts';
import type { SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { M6_MIGRATIONS } from './helpers.ts';

const row = (id: string, at: number): SnapshotRow => ({ v: 1, id, repoId: 'r'.repeat(64), worktree: 'w'.repeat(64), worktreePath: '/w',
  ref: `refs/snap/${'w'.repeat(64)}/${id}`, commit: 'c'.repeat(40), tree: 't'.repeat(40), reportRef: `refs/snap-report/${'w'.repeat(64)}/${id}`,
  capturedAt: at, trigger: 'user', session: { app: 'claude', sessionId: 's' }, spoolEventId: null, head: null, branch: 'main',
  counts: { protected: 1, excluded: 0, 'excluded-but-tracked': 0, partial: 0 }, status: 'ok', integrity: 'ok', pins: [] });

test('catalog: migration upgrades an existing v1 database in place; schema version advances by one', () => {
  const file = join(makeTempRoot('cat'), 'aihub.sqlite');
  const v1 = openDb(file, MIGRATIONS);
  v1.prepare("INSERT INTO snapshots (id, worktree, ref, at, trigger, status) VALUES ('OLD', 'w', 'refs/x', 1, 'user', 'ok')").run();
  v1.close();
  const db = openDb(file, M6_MIGRATIONS);
  assert.equal(userVersion(db), MIGRATIONS.length + 1);
  const old = db.prepare("SELECT integrity, counts FROM snapshots WHERE id = 'OLD'").get() as { integrity: string; counts: string };
  assert.deepEqual({ ...old }, { integrity: 'unverified', counts: '{}' });
});

test('catalog: insert/get round trip, pins keep `pinned` in sync, one pin row per (reason, task), task release sets until', () => {
  const db = openDb(join(makeTempRoot('cat2'), 'aihub.sqlite'), M6_MIGRATIONS);
  const c = new Catalog(db);
  c.insert({ ...row('A', 10), pins: [{ reason: 'handoff', task: 'T1', until: null }] }, 10);
  c.insert(row('B', 20), 20);
  assert.deepEqual(c.get('A')!.pins, [{ reason: 'handoff', task: 'T1', until: null }]);
  assert.equal(c.latest('w'.repeat(64))!.id, 'B');
  assert.equal(c.pin('B', 'user', null, 30), true);
  assert.equal(c.pin('B', 'user', null, 31), true);
  assert.equal(c.get('B')!.pins.length, 1, 'NULL task ids do not duplicate');
  assert.equal((db.prepare("SELECT pinned FROM snapshots WHERE id = 'B'").get() as { pinned: number }).pinned, 1);
  c.unpin('B', 'user', null);
  assert.equal((db.prepare("SELECT pinned FROM snapshots WHERE id = 'B'").get() as { pinned: number }).pinned, 0);
  assert.equal(c.releaseTaskPins('T1', 999), 1);
  assert.equal(c.get('A')!.pins[0].until, 999);
  assert.equal(c.pin('NOPE', 'user', null, 1), false);
  c.remove(['A']);
  assert.equal(c.get('A'), null);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM snapshot_pins').get() as { n: number }).n, 0);
});
```

- [ ] **Step 2: Run — expect failure** (missing modules):
  `node --test packages/daemon/test/snapshots/capture.test.ts packages/daemon/test/snapshots/catalog.test.ts`

- [ ] **Step 3: Implement.**

**File: `packages/daemon/src/snapshots/capture.ts`**

```ts
// packages/daemon/src/snapshots/capture.ts — build one snapshot: list the worktree, classify every path (spec §5.1),
// stream new blobs and two parentless commits into the store with one `git fast-import`, verify what was written.
// The source repo and its index are never written (no `git add`, no `git status`).
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readlinkSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import {
  GIT_STILL_HAS_IT, LFS_POINTER_PREFIX, MAX_STORED_BYTES, STANDING_NOTES,
} from '../../../core/src/contracts/snapshot.ts';
import type { CoverageCounts, CoverageEntry, CoverageReason, CoverageReportV1 } from '../../../core/src/contracts/snapshot.ts';
import { STORE_ENV, fastImportPath, gitStream, splitZ } from './git.ts';
import { attrFlags, listWorktree } from './scan.ts';
import type { AttrFlags } from './scan.ts';
import type { SecretMatcher } from './secret-match.ts';
import { storeGit } from './store.ts';

export interface StatKey { ino: string; size: string; mtimeNs: string; ctimeNs: string; mode: number }
export interface CacheEntry extends StatKey { sha1: string; sha256: string | null; lfs: boolean; attrs: AttrFlags; takenAt: number }
export type StatCache = Map<string, CacheEntry>;
const RACY_MS = 2000;

export interface PrevTree { paths: Map<string, string> }   // path → "<mode> <sha>"

export interface ScanResult {
  stored: { path: string; mode: string; sha: string }[];
  entries: CoverageEntry[];
  counts: CoverageCounts;
  bytesRead: number;
}

export interface CaptureCtx {
  worktreePath: string;
  storeDir: string;
  secret: SecretMatcher;
  gitEnv: Record<string, string>;
  cache: StatCache;
  prev: PrevTree | null;
  clonedPaths: Set<string> | null;   // worktree-relative paths covered by pre-edit clones since `prev`
  now: () => number;
  maxStoredBytes: number;
  signal: AbortSignal;
  /** Wall-clock deadline (epoch ms, Date.now()) checked inside every loop and passed as a timeout to every child
   *  process, so a deadline is enforced during synchronous work, not only between phases (review I3). */
  deadlineAt: number | null;
  /** Deadline-bound captures (risky-sync) do not hash files over the size limit: size only, noted (review I3). */
  hashTooLarge: boolean;
  /** Stat-cache entries of this capture; the engine merges them into `cache` only after a verified write (review M12). */
  staged: StatCache;
  /** Called once after the first pass with the bytes this capture would read (uncached files ≤ the limit); false →
   *  QuotaExceededError (review I5). */
  quotaCheck?: (estimatedBytes: number) => boolean;
  afterRead?: (rel: string) => void;   // test hook (unstable-file tests)
}

export class DeadlineError extends Error {}
export class QuotaExceededError extends Error {}
const YIELD_EVERY = 100;
export const TOO_LARGE_NOT_HASHED = 'not hashed (deadline-bound capture): size only';

function checkDeadline(ctx: CaptureCtx): void {
  if (ctx.signal.aborted || (ctx.deadlineAt !== null && Date.now() > ctx.deadlineAt)) throw new DeadlineError('deadline');
}
const remaining = (ctx: CaptureCtx): number | undefined => (ctx.deadlineAt === null ? undefined : Math.max(1, ctx.deadlineAt - Date.now()));
const tick = () => new Promise<void>((r) => setImmediate(r));

const keyOf = (s: BigIntStats): StatKey => ({ ino: String(s.ino), size: String(s.size), mtimeNs: String(s.mtimeNs),
  ctimeNs: String(s.ctimeNs), mode: Number(s.mode) });
const sameKey = (a: StatKey, b: StatKey) => a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.mode === b.mode;
export const blobSha1 = (b: Buffer) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');

function readOnce(abs: string, during?: () => void): { content: Buffer; post: BigIntStats } {
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const pre = fstatSync(fd, { bigint: true });
    const size = Number(pre.size);
    const buf = Buffer.allocUnsafe(size);
    let off = 0;
    while (off < size) { const n = readSync(fd, buf, off, size - off, off); if (n === 0) break; off += n; }
    during?.();                              // test hook: a writer racing the read
    const extra = Buffer.allocUnsafe(1);
    const grew = readSync(fd, extra, 0, 1, off) > 0;
    const post = fstatSync(fd, { bigint: true });
    if (grew) post.size = post.size + 1n;   // force "changed" if the file grew past the size we read
    return { content: buf.subarray(0, off), post };
  } finally { closeSync(fd); }
}

function sha256File(abs: string): string {
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 20);
  try { for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n)); }
  finally { closeSync(fd); }
  return h.digest('hex');
}

const lower = (s: string) => s.toLowerCase();

function entry(path: string, cls: CoverageEntry['class'], reasons: CoverageReason[], stored: boolean, extra: Partial<CoverageEntry> = {}): CoverageEntry {
  return { path, class: cls, reasons: [...new Set(reasons)].sort(), stored, size: null, sha256: null, linkText: null, mode: null, note: null, ...extra };
}

/** Scan the worktree and stream new blobs into `fi` (fast-import). Returns stored entries and the coverage report. */
export async function scanInto(ctx: CaptureCtx, fi: { write(c: string | Buffer): Promise<void> }): Promise<ScanResult> {
  const root = ctx.worktreePath;
  checkDeadline(ctx);
  const listing = listWorktree(root, ctx.gitEnv, remaining(ctx));
  checkDeadline(ctx);
  const entries: CoverageEntry[] = [];
  const stored: ScanResult['stored'] = [];
  let bytesRead = 0;
  const prevLower = new Map<string, string>();
  if (ctx.prev) for (const p of ctx.prev.paths.keys()) prevLower.set(lower(p), p);

  for (const ig of listing.ignored) {
    let size: number | null = null;
    if (!ig.endsWith('/')) { try { const s = lstatSync(join(root, ig)); if (s.isFile()) size = s.size; } catch { /* vanished */ } }
    entries.push(entry(ig, 'excluded', ['gitignored'], false, { size }));
  }
  for (const d of listing.emptyDirs) entries.push(entry(d, 'partial', ['empty-dir'], false));

  type Cand = { rel: string; tracked: { mode: string; sha: string } | null };
  const cands: Cand[] = [];
  for (const [rel, t] of listing.tracked) cands.push({ rel, tracked: t });
  for (const rel of listing.untracked) cands.push({ rel, tracked: null });

  // First pass: lstat, decide, collect files whose attrs must be probed (not a trusted cache hit).
  type Plan = { rel: string; abs: string; st: BigIntStats; tracked: boolean; hit: CacheEntry | null };
  const files: Plan[] = [];
  let n = 0;
  for (const c of cands) {
    checkDeadline(ctx);
    if (++n % YIELD_EVERY === 0) await tick();          // keep aihubd's event loop responsive (review I3)
    const abs = join(root, c.rel);
    if (c.rel.endsWith('/')) {      // nested repo or in-tree linked worktree (git does not descend)
      let gitIsFile = false;
      try { gitIsFile = lstatSync(join(abs, '.git')).isFile(); } catch { /* none */ }
      entries.push(entry(c.rel, 'excluded', [gitIsFile ? 'other-worktree' : 'nested-repo'], false));
      continue;
    }
    if (c.tracked?.mode === '160000') {
      stored.push({ path: c.rel, mode: '160000', sha: c.tracked.sha });
      entries.push(entry(c.rel, 'partial', ['submodule'], true));
      continue;
    }
    let st: BigIntStats;
    try { st = lstatSync(abs, { bigint: true }); } catch { continue; }    // deleted in the worktree: not part of it
    if (ctx.secret(c.rel, abs)) {
      entries.push(c.tracked
        ? entry(c.rel, 'excluded-but-tracked', ['secret-pattern'], false, { size: st.isFile() ? Number(st.size) : null, note: GIT_STILL_HAS_IT })
        : entry(c.rel, 'excluded', ['secret-pattern'], false, { size: st.isFile() ? Number(st.size) : null }));
      continue;
    }
    if (st.isDirectory()) continue;                                        // type change; its files are listed separately
    if (st.isSymbolicLink()) {
      const link = readlinkSync(abs, { encoding: 'buffer' });
      const sha = blobSha1(link);
      await fi.write(`blob\ndata ${link.length}\n`); await fi.write(link); await fi.write('\n');
      stored.push({ path: c.rel, mode: '120000', sha });
      entries.push(entry(c.rel, 'partial', ['symlink'], true, { linkText: link.toString('utf8') }));
      continue;
    }
    if (!st.isFile()) { entries.push(entry(c.rel, 'excluded', ['special-file'], false)); continue; }
    const cached = ctx.cache.get(c.rel);
    const k = keyOf(st);
    const hit = cached && sameKey(cached, k) && Number(st.mtimeNs / 1_000_000n) < cached.takenAt - RACY_MS ? cached : null;
    files.push({ rel: c.rel, abs, st, tracked: c.tracked !== null, hit });
  }

  if (ctx.quotaCheck) {
    const est = files.filter((f) => !f.hit && Number(f.st.size) <= ctx.maxStoredBytes).reduce((a, f) => a + Number(f.st.size), 0);
    if (!ctx.quotaCheck(est)) throw new QuotaExceededError(`capture would add up to ${est} bytes past the quota`);
  }
  checkDeadline(ctx);
  const probe = attrFlags(files.filter((f) => !f.hit).map((f) => f.abs), remaining(ctx));
  checkDeadline(ctx);

  for (const f of files) {
    checkDeadline(ctx);
    if (++n % YIELD_EVERY === 0) await tick();
    const reasons: CoverageReason[] = [];
    const perms = Number(f.st.mode) & 0o7777;
    const exec = (perms & 0o100) !== 0;
    const extra: Partial<CoverageEntry> = {};
    if (perms !== 0o644 && perms !== 0o755) { reasons.push('mode-not-exec'); extra.mode = perms.toString(8); }
    let ce: CacheEntry | null = f.hit;
    const size = Number(f.st.size);
    if (size > ctx.maxStoredBytes) {
      const attrs = ce?.attrs ?? probe.get(f.abs) ?? { xattr: false, resourceFork: false, acl: false };
      const sha256 = ce?.sha256 ?? (ctx.hashTooLarge ? sha256File(f.abs) : null);
      if (sha256 !== null) ctx.staged.set(f.rel, { ...keyOf(f.st), sha1: '', sha256, lfs: false, attrs, takenAt: ctx.now() });
      if (attrs.xattr) reasons.push('xattr');            // keep every reason, not only too-large (review M3)
      if (attrs.resourceFork) reasons.push('resource-fork');
      if (attrs.acl) reasons.push('acl');
      entries.push(entry(f.rel, 'partial', ['too-large', ...reasons], false,
        { size, sha256, ...extra, note: sha256 === null ? TOO_LARGE_NOT_HASHED : null }));
      continue;
    }
    if (!ce) {
      let pre = f.st;
      const during = ctx.afterRead ? () => ctx.afterRead!(f.rel) : undefined;
      let got = readOnce(f.abs, during);
      let unstable = !sameKey(keyOf(pre), keyOf(got.post));
      if (unstable) {                       // re-capture once (spec §5.1 / master plan 6.1)
        pre = lstatSync(f.abs, { bigint: true });
        got = readOnce(f.abs, during);
        unstable = !sameKey(keyOf(pre), keyOf(got.post));
      }
      bytesRead += got.content.length;
      const sha1 = blobSha1(got.content);
      await fi.write(`blob\ndata ${got.content.length}\n`); await fi.write(got.content); await fi.write('\n');
      const lfs = got.content.subarray(0, LFS_POINTER_PREFIX.length).toString('latin1') === LFS_POINTER_PREFIX;
      ce = { ...keyOf(got.post), sha1, sha256: null, lfs, attrs: probe.get(f.abs) ?? { xattr: false, resourceFork: false, acl: false }, takenAt: ctx.now() };
      if (unstable) reasons.push('unstable'); else ctx.staged.set(f.rel, ce);
    }
    if (ce.lfs) reasons.push('lfs-pointer');
    if (ce.attrs.xattr) reasons.push('xattr');
    if (ce.attrs.resourceFork) reasons.push('resource-fork');
    if (ce.attrs.acl) reasons.push('acl');
    const mode = exec ? '100755' : '100644';
    if (ctx.prev) {
      const before = ctx.prev.paths.get(f.rel);
      const twin = prevLower.get(lower(f.rel));
      if (before === undefined && twin !== undefined && twin !== f.rel) reasons.push('case-only-rename');
      if (ctx.clonedPaths && before !== `${mode} ${ce.sha1}` && !ctx.clonedPaths.has(f.rel)) reasons.push('no-pre-edit-clone');
    }
    stored.push({ path: f.rel, mode, sha: ce.sha1 });
    if (reasons.length > 0) entries.push(entry(f.rel, 'partial', reasons, true, { size, ...extra }));
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  stored.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const partialStored = new Set(entries.filter((e) => e.stored).map((e) => e.path));
  const counts: CoverageCounts = {
    protected: stored.filter((s) => !partialStored.has(s.path)).length,
    excluded: entries.filter((e) => e.class === 'excluded').length,
    'excluded-but-tracked': entries.filter((e) => e.class === 'excluded-but-tracked').length,
    partial: entries.filter((e) => e.class === 'partial').length,
  };
  return { stored, entries, counts, bytesRead };
}

export function buildReport(id: string, worktree: string, at: number, scan: ScanResult): CoverageReportV1 {
  return { v: 1, snapshot: id, worktree, capturedAt: at, counts: scan.counts, entries: scan.entries, notes: [...STANDING_NOTES] };
}

export interface WriteResult { commit: string; tree: string; reportCommit: string }

/** Full capture write: one fast-import run creates refs/snap/<wt>/<id> and refs/snap-report/<wt>/<id>. */
export async function writeSnapshot(ctx: CaptureCtx, id: string, worktree: string, kind: string, at: number):
  Promise<{ write: WriteResult; scan: ScanResult; report: CoverageReportV1 }> {
  const fi = gitStream(['--git-dir', ctx.storeDir, 'fast-import', '--quiet', '--done'], { env: STORE_ENV, signal: ctx.signal });
  let scan: ScanResult;
  let report: CoverageReportV1;
  try {
    scan = await scanInto(ctx, fi);
    report = buildReport(id, worktree, at, scan);
    const sec = Math.floor(at / 1000);
    const msg = `aihub snapshot ${id}\n\ntrigger: ${kind}\nworktree: ${worktree}\n`;
    const ref = `refs/snap/${worktree}/${id}`;
    let cmd = `commit ${ref}\ncommitter aihub <aihub@localhost> ${sec} +0000\ndata ${Buffer.byteLength(msg)}\n${msg}deleteall\n`;
    await fi.write(cmd);
    for (const s of scan.stored) await fi.write(`M ${s.mode} ${s.sha} ${fastImportPath(s.path)}\n`);
    const rep = Buffer.from(JSON.stringify(report), 'utf8');
    const rmsg = `aihub snapshot report ${id}\n`;
    cmd = `\nblob\nmark :1\ndata ${rep.length}\n`;
    await fi.write(cmd); await fi.write(rep);
    await fi.write(`\ncommit refs/snap-report/${worktree}/${id}\ncommitter aihub <aihub@localhost> ${sec} +0000\ndata ${Buffer.byteLength(rmsg)}\n${rmsg}M 100644 :1 "report.json"\n\ndone\n`);
    await fi.end();
  } catch (e) { fi.kill(); throw e; }
  const [commit, tree, reportCommit] = storeGit(ctx.storeDir, ['rev-parse', `refs/snap/${worktree}/${id}`,
    `refs/snap/${worktree}/${id}^{tree}`, `refs/snap-report/${worktree}/${id}`]).toString('utf8').trim().split('\n');
  return { write: { commit, tree, reportCommit }, scan: scan!, report: report! };
}

/** Verify on write: the stored tree lists exactly the expected (mode, sha, path) triples. */
export function verifyTree(storeDir: string, commit: string, expected: ScanResult['stored']): boolean {
  const got = splitZ(storeGit(storeDir, ['ls-tree', '-r', '-z', '--full-tree', commit]));
  if (got.length !== expected.length) return false;
  const want = new Map(expected.map((s) => [s.path, `${s.mode} ${s.sha}`]));
  for (const line of got) {
    const tab = line.indexOf('\t');
    const [mode, , sha] = line.slice(0, tab).split(' ');
    if (want.get(line.slice(tab + 1)) !== `${mode} ${sha}`) return false;
  }
  return true;
}

/** path → "<mode> <sha>" of a stored snapshot commit. */
export function treeMap(storeDir: string, commit: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of splitZ(storeGit(storeDir, ['ls-tree', '-r', '-z', '--full-tree', commit]))) {
    const tab = line.indexOf('\t');
    const [mode, , sha] = line.slice(0, tab).split(' ');
    m.set(line.slice(tab + 1), `${mode} ${sha}`);
  }
  return m;
}
```

**File: `packages/daemon/src/snapshots/catalog.ts`**

```ts
// packages/daemon/src/snapshots/catalog.ts — the snapshot catalog in the hub database (M3 schema v1 `snapshots` plus the
// M6 migration). Writes are single statements or one `BEGIN IMMEDIATE` transaction; never awaited inside.
import type { DatabaseSync } from 'node:sqlite';
import type { CoverageCounts, Pin, PinReason, SnapshotRow, TriggerKind } from '../../../core/src/contracts/snapshot.ts';
import type { RetentionRow } from './retention.ts';

export const M6_MIGRATION_SQL = `
ALTER TABLE snapshots ADD COLUMN repo_id TEXT;
ALTER TABLE snapshots ADD COLUMN worktree_path TEXT;
ALTER TABLE snapshots ADD COLUMN session_app TEXT;
ALTER TABLE snapshots ADD COLUMN session_id TEXT;
ALTER TABLE snapshots ADD COLUMN spool_event_id TEXT;
ALTER TABLE snapshots ADD COLUMN head TEXT;
ALTER TABLE snapshots ADD COLUMN branch TEXT;
ALTER TABLE snapshots ADD COLUMN tree_sha TEXT;
ALTER TABLE snapshots ADD COLUMN report_ref TEXT;
ALTER TABLE snapshots ADD COLUMN counts TEXT NOT NULL DEFAULT '{}';
ALTER TABLE snapshots ADD COLUMN integrity TEXT NOT NULL DEFAULT 'unverified' CHECK (integrity IN ('ok','unverified','failed'));
ALTER TABLE snapshots ADD COLUMN trigger_detail TEXT;
CREATE INDEX snapshots_worktree_at ON snapshots (worktree, at);
CREATE TABLE snapshot_pins (
  id INTEGER PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES snapshots (id),
  reason TEXT NOT NULL CHECK (reason IN ('handoff','pre-risky-command','user','pre-restore','interrupted')),
  task_id TEXT,
  until INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (snapshot_id, reason, task_id)
) STRICT;
CREATE TABLE snapshot_restore_marks (
  worktree TEXT NOT NULL,
  path TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  until INTEGER NOT NULL,
  PRIMARY KEY (worktree, path)
) STRICT;
`;

/** The M6 migration as an M3 `Migration`; its version is the next free number when M6 merges (plan: 2). */
export const m6Migration = (version: number) => ({ version, sql: M6_MIGRATION_SQL });

interface DbRow {
  id: string; worktree: string; ref: string; commit_sha: string | null; at: number; trigger: string; pinned: number;
  status: string; repo_id: string; worktree_path: string; session_app: string | null; session_id: string | null;
  spool_event_id: string | null; head: string | null; branch: string | null; tree_sha: string; report_ref: string;
  counts: string; integrity: string; trigger_detail: string | null;
}
interface PinRow { snapshot_id: string; reason: string; task_id: string | null; until: number | null; created_at: number }

function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch { /* keep the original error */ } } throw e; }
}

export class Catalog {
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  insert(row: SnapshotRow, pinCreatedAt: number): void {
    tx(this.db, () => {
      this.db.prepare(`INSERT INTO snapshots (id, worktree, ref, commit_sha, at, trigger, pinned, status, repo_id,
        worktree_path, session_app, session_id, spool_event_id, head, branch, tree_sha, report_ref, counts, integrity, trigger_detail)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.worktree, row.ref, row.commit, row.capturedAt,
        row.trigger, row.pins.length > 0 ? 1 : 0, row.status, row.repoId, row.worktreePath, row.session?.app ?? null,
        row.session?.sessionId ?? null, row.spoolEventId, row.head, row.branch, row.tree, row.reportRef,
        JSON.stringify(row.counts), row.integrity, row.detail ?? null);
      for (const p of row.pins) this.insertPin(row.id, p.reason, p.task, p.until, pinCreatedAt);
    });
  }

  private insertPin(id: string, reason: PinReason, task: string | null, until: number | null, at: number): void {
    // UNIQUE treats NULL task ids as distinct, so check first to keep one row per (snapshot, reason, task).
    const exists = this.db.prepare('SELECT 1 FROM snapshot_pins WHERE snapshot_id = ? AND reason = ? AND task_id IS ?').get(id, reason, task);
    if (!exists) this.db.prepare('INSERT INTO snapshot_pins (snapshot_id, reason, task_id, until, created_at) VALUES (?,?,?,?,?)').run(id, reason, task, until, at);
    this.db.prepare('UPDATE snapshots SET pinned = 1 WHERE id = ?').run(id);
  }

  pin(id: string, reason: PinReason, task: string | null, at: number): boolean {
    if (!this.get(id)) return false;
    tx(this.db, () => this.insertPin(id, reason, task, null, at));
    return true;
  }

  unpin(id: string, reason: PinReason, task: string | null): boolean {
    if (!this.get(id)) return false;
    tx(this.db, () => {
      this.db.prepare('DELETE FROM snapshot_pins WHERE snapshot_id = ? AND reason = ? AND task_id IS ?').run(id, reason, task);
      const left = this.db.prepare('SELECT COUNT(*) AS n FROM snapshot_pins WHERE snapshot_id = ?').get(id) as { n: number };
      this.db.prepare('UPDATE snapshots SET pinned = ? WHERE id = ?').run(left.n > 0 ? 1 : 0, id);
    });
    return true;
  }

  releaseTaskPins(task: string, until: number): number {
    return Number(this.db.prepare('UPDATE snapshot_pins SET until = ? WHERE task_id = ? AND until IS NULL').run(until, task).changes);
  }

  setIntegrity(id: string, v: 'ok' | 'unverified' | 'failed'): void {
    this.db.prepare('UPDATE snapshots SET integrity = ? WHERE id = ?').run(v, id);
  }

  remove(ids: string[]): void {
    tx(this.db, () => {
      for (const id of ids) {
        this.db.prepare('DELETE FROM snapshot_pins WHERE snapshot_id = ?').run(id);
        this.db.prepare('DELETE FROM snapshots WHERE id = ?').run(id);
      }
    });
  }

  /** Delete the rows that STILL have no active pin, re-checked inside one write transaction, so a pin committed by
   *  another process after the retention plan was made is never deleted with its snapshot (review I1). */
  removeIfUnpinned(ids: string[], active: (p: { reason: PinReason; task: string | null; until: number | null; createdAt: number }) => boolean):
    { id: string; ref: string; reportRef: string }[] {
    return tx(this.db, () => {
      const out: { id: string; ref: string; reportRef: string }[] = [];
      for (const id of ids) {
        const pins = this.pinsOf(id).map((p) => ({ reason: p.reason as PinReason, task: p.task_id, until: p.until, createdAt: p.created_at }));
        if (pins.some(active)) continue;
        const r = this.db.prepare('SELECT ref, report_ref FROM snapshots WHERE id = ?').get(id) as { ref: string; report_ref: string } | undefined;
        if (!r) continue;
        this.db.prepare('DELETE FROM snapshot_pins WHERE snapshot_id = ?').run(id);
        this.db.prepare('DELETE FROM snapshots WHERE id = ?').run(id);
        out.push({ id, ref: r.ref, reportRef: r.report_ref });
      }
      return out;
    });
  }

  private pinsOf(id: string): PinRow[] {
    return this.db.prepare('SELECT snapshot_id, reason, task_id, until, created_at FROM snapshot_pins WHERE snapshot_id = ? ORDER BY id').all(id) as unknown as PinRow[];
  }

  private toRow(r: DbRow): SnapshotRow {
    const pins: Pin[] = this.pinsOf(r.id).map((p) => ({ reason: p.reason as PinReason, task: p.task_id, until: p.until }));
    return { v: 1, id: r.id, repoId: r.repo_id, worktree: r.worktree, worktreePath: r.worktree_path, ref: r.ref,
      commit: r.commit_sha ?? '', tree: r.tree_sha, reportRef: r.report_ref, capturedAt: r.at, trigger: r.trigger as TriggerKind,
      session: r.session_app && r.session_id ? { app: r.session_app, sessionId: r.session_id } : null,
      spoolEventId: r.spool_event_id, head: r.head, branch: r.branch, counts: JSON.parse(r.counts) as CoverageCounts,
      status: r.status as SnapshotRow['status'], integrity: r.integrity as SnapshotRow['integrity'], pins, detail: r.trigger_detail };
  }

  get(id: string): SnapshotRow | null {
    const r = this.db.prepare('SELECT * FROM snapshots WHERE id = ?').get(id) as unknown as DbRow | undefined;
    return r ? this.toRow(r) : null;
  }

  latest(worktree: string): SnapshotRow | null {
    const r = this.db.prepare("SELECT * FROM snapshots WHERE worktree = ? AND status != 'failed' ORDER BY at DESC, id DESC LIMIT 1").get(worktree) as unknown as DbRow | undefined;
    return r ? this.toRow(r) : null;
  }

  list(q: { worktree?: string; repoId?: string; since?: number; limit?: number } = {}): SnapshotRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.worktree) { where.push('worktree = ?'); args.push(q.worktree); }
    if (q.repoId) { where.push('repo_id = ?'); args.push(q.repoId); }
    if (q.since !== undefined) { where.push('at >= ?'); args.push(q.since); }
    const sql = `SELECT * FROM snapshots ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at DESC, id DESC LIMIT ?`;
    args.push(q.limit ?? 1000);
    return (this.db.prepare(sql).all(...args) as unknown as DbRow[]).map((r) => this.toRow(r));
  }

  retentionRows(repoId: string): RetentionRow[] {
    const rows = this.db.prepare('SELECT id, worktree, at FROM snapshots WHERE repo_id = ?').all(repoId) as { id: string; worktree: string; at: number }[];
    return rows.map((r) => ({ id: r.id, worktree: r.worktree, capturedAt: r.at,
      pins: this.pinsOf(r.id).map((p) => ({ reason: p.reason as PinReason, task: p.task_id, until: p.until, createdAt: p.created_at })) }));
  }

  /** Restore marks (M7 attribution of restore writes). Written by the restoring process, read by aihubd. */
  markRestore(worktree: string, paths: string[], snapshotId: string, until: number): void {
    tx(this.db, () => {
      for (const p of paths) {
        this.db.prepare(`INSERT INTO snapshot_restore_marks (worktree, path, snapshot_id, until) VALUES (?,?,?,?)
          ON CONFLICT (worktree, path) DO UPDATE SET snapshot_id = excluded.snapshot_id, until = excluded.until`).run(worktree, p, snapshotId, until);
      }
    });
  }

  restoreMark(worktree: string, path: string, now: number): string | null {
    const r = this.db.prepare('SELECT snapshot_id FROM snapshot_restore_marks WHERE worktree = ? AND path = ? AND until > ?').get(worktree, path, now) as { snapshot_id: string } | undefined;
    return r?.snapshot_id ?? null;
  }

  /** Expired marks are removed at thinning. */
  dropExpiredMarks(now: number): number {
    return Number(this.db.prepare('DELETE FROM snapshot_restore_marks WHERE until <= ?').run(now).changes);
  }

  pinsSince(repoId: string, reason: PinReason, since: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM snapshot_pins p JOIN snapshots s ON s.id = p.snapshot_id
      WHERE s.repo_id = ? AND p.reason = ? AND p.created_at >= ?`).get(repoId, reason, since) as { n: number }).n;
  }

  repoIds(): string[] {
    return (this.db.prepare('SELECT DISTINCT repo_id FROM snapshots WHERE repo_id IS NOT NULL').all() as { repo_id: string }[]).map((r) => r.repo_id);
  }
}
```

**File: `packages/daemon/src/snapshots/retention.ts`**

```ts
// packages/daemon/src/snapshots/retention.ts — which snapshots survive thinning (spec §5). Pure.
import type { Pin, PinReason } from '../../../core/src/contracts/snapshot.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const PIN_GRACE_MS = 30 * DAY;

export interface Schedule { allMs: number; hourlyMs: number; dailyMs: number }
export const NORMAL_SCHEDULE: Schedule = Object.freeze({ allMs: DAY, hourlyMs: 7 * DAY, dailyMs: 30 * DAY });
export const THIN_SCHEDULE: Schedule = Object.freeze({ allMs: 6 * HOUR, hourlyMs: 2 * DAY, dailyMs: 7 * DAY });

export interface RetentionPin { reason: PinReason; task: string | null; until: number | null; createdAt: number }
export interface RetentionRow { id: string; worktree: string; capturedAt: number; pins: RetentionPin[] }
export interface TaskState { closedAt: number | null }   // open task → closedAt null

/** A pin is active: with a task → until the task closed + 30 d (open → active; `until` set by releaseTaskPins wins);
 *  `user` without a task → forever; any other reason without a task → created + 30 d. */
export function pinActive(p: RetentionPin, now: number, tasks: (id: string) => TaskState | undefined = () => undefined): boolean {
  if (p.until !== null) return now < p.until;
  if (p.task !== null) {
    const t = tasks(p.task);
    if (t === undefined || t.closedAt === null) return true;
    return now < t.closedAt + PIN_GRACE_MS;
  }
  if (p.reason === 'user') return true;
  return now < p.createdAt + PIN_GRACE_MS;
}

/** Keep set per worktree: all younger than allMs; newest per UTC hour below hourlyMs; newest per UTC day below
 *  dailyMs; plus every snapshot with an active pin. Future-dated rows (clock steps) are kept. */
export function planRetention(rows: RetentionRow[], now: number, schedule: Schedule = NORMAL_SCHEDULE,
  tasks?: (id: string) => TaskState | undefined): { keep: string[]; drop: string[] } {
  const keep = new Set<string>();
  const byWt = new Map<string, RetentionRow[]>();
  for (const r of rows) { const l = byWt.get(r.worktree) ?? []; l.push(r); byWt.set(r.worktree, l); }
  for (const list of byWt.values()) {
    const seen = new Set<string>();
    for (const r of [...list].sort((a, b) => b.capturedAt - a.capturedAt || (a.id < b.id ? 1 : -1))) {
      const age = now - r.capturedAt;
      if (r.pins.some((p) => pinActive(p, now, tasks))) { keep.add(r.id); continue; }
      if (age < schedule.allMs) { keep.add(r.id); continue; }
      let bucket: string | null = null;
      if (age < schedule.hourlyMs) bucket = `h${Math.floor(r.capturedAt / HOUR)}`;
      else if (age < schedule.dailyMs) bucket = `d${Math.floor(r.capturedAt / DAY)}`;
      if (bucket !== null && !seen.has(bucket)) { seen.add(bucket); keep.add(r.id); }
    }
  }
  return { keep: rows.filter((r) => keep.has(r.id)).map((r) => r.id), drop: rows.filter((r) => !keep.has(r.id)).map((r) => r.id) };
}

export const toPin = (p: RetentionPin): Pin => ({ reason: p.reason, task: p.task, until: p.until });
```

**File: `packages/daemon/src/snapshots/integrity.ts`**

```ts
// packages/daemon/src/snapshots/integrity.ts — integrity checks (master plan 6.5): verify every object of a snapshot by
// re-hashing it, `git fsck` of the whole store, and a random restore-compare.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseCoverageReport } from '../../../core/src/contracts/snapshot.ts';
import type { SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { STORE_ENV, gitSync, splitZ } from './git.ts';
import { checkStore, storeGit } from './store.ts';
import { blobSha1, treeMap } from './capture.ts';

/** Parse `git cat-file --batch` output into sha → content. */
function catBatch(storeDir: string, shas: string[]): Map<string, Buffer> {
  const out = storeGit(storeDir, ['cat-file', '--batch'], shas.join('\n') + '\n');
  const res = new Map<string, Buffer>();
  let i = 0;
  while (i < out.length) {
    const nl = out.indexOf(0x0a, i);
    const [sha, type, size] = out.subarray(i, nl).toString('latin1').split(' ');
    if (type === 'missing' || size === undefined) throw new Error(`object missing: ${sha}`);
    const n = Number(size);
    res.set(sha, out.subarray(nl + 1, nl + 1 + n));
    i = nl + 1 + n + 1;
  }
  return res;
}

/** Re-read every object of one snapshot and re-hash each blob. `seen` (shared across one fsck run) skips blobs already
 *  verified, so shared content is hashed once per run, not once per snapshot (review I4). */
export function verifySnapshot(storeDir: string, row: SnapshotRow, seen: Set<string> = new Set()): 'ok' | 'failed' {
  try {
    checkStore(storeDir);
    const tree = treeMap(storeDir, row.commit);
    if (storeGit(storeDir, ['rev-parse', `${row.commit}^{tree}`]).toString('utf8').trim() !== row.tree) return 'failed';
    const shas = [...new Set([...tree.values()].filter((v) => !v.startsWith('160000')).map((v) => v.split(' ')[1]))].filter((x) => !seen.has(x));
    for (let k = 0; k < shas.length; k += 500) {
      const chunk = shas.slice(k, k + 500);
      const got = catBatch(storeDir, chunk);
      for (const sha of chunk) { if (blobSha1(got.get(sha)!) !== sha) return 'failed'; seen.add(sha); }
    }
    const rep = storeGit(storeDir, ['cat-file', 'blob', `${row.reportRef}:report.json`]).toString('utf8');
    return parseCoverageReport(JSON.parse(rep)) ? 'ok' : 'failed';
  } catch { return 'failed'; }
}

export function fsckStore(storeDir: string): boolean {
  try { checkStore(storeDir); gitSync(['--git-dir', storeDir, 'fsck', '--full', '--strict', '--no-dangling', '--no-progress'], { env: STORE_ENV }); return true; }
  catch { return false; }
}

/** Random restore-compare without materialising a checkout (review I9: nothing is written to $TMPDIR): load the tree
 *  into a temp index held in the store directory (one fixed file, reused under the store lock), list it back with
 *  `ls-files -s`, and re-hash every blob through git's object reader. Proves the tree → index → blob round trip
 *  that `checkout-index` uses. Callers hold the store lock. */
export function restoreCompare(storeDir: string, row: SnapshotRow): boolean {
  const env = { ...STORE_ENV, GIT_INDEX_FILE: join(storeDir, 'aihub-check.index') };
  try {
    gitSync(['--git-dir', storeDir, 'read-tree', row.commit], { env });
    const staged = new Map<string, string>();
    for (const line of splitZ(gitSync(['--git-dir', storeDir, 'ls-files', '-s', '-z'], { env }))) {
      const tab = line.indexOf('\t');
      const [mode, sha] = line.slice(0, tab).split(' ');
      staged.set(line.slice(tab + 1), `${mode} ${sha}`);
    }
    const tree = treeMap(storeDir, row.commit);
    if (staged.size !== tree.size) return false;
    for (const [p, v] of tree) if (staged.get(p) !== v) return false;
    const shas = [...new Set([...tree.values()].filter((v) => !v.startsWith('160000')).map((v) => v.split(' ')[1]))];
    for (let k = 0; k < shas.length; k += 500) {
      const chunk = shas.slice(k, k + 500);
      const got = catBatch(storeDir, chunk);
      for (const sha of chunk) if (blobSha1(got.get(sha)!) !== sha) return false;
    }
    return true;
  } catch { return false; }
}

export const sha256Hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
```

**File: `packages/daemon/src/snapshots/restore.ts`**

```ts
// packages/daemon/src/snapshots/restore.ts — preview and restore (master plan 6.6). Every affected file is shown with its
// coverage class before anything is written; restore runs only from a fresh preview token, re-checked under the store
// lock. A pre-restore snapshot is taken only when the restore writes the source worktree (`files`); a restore into a new
// directory needs nothing from the source repo, so it works when that repo is gone (independence, review C1).
// Targets: files into the source worktree, a new directory, or a new branch. Called only from human.ts (CLI process).
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { err, ok } from '../../../core/src/contracts/snapshot.ts';
import type { CoverageClass, CoverageEntry, CoverageReason, Result, SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { blobSha1, treeMap } from './capture.ts';
import { SOURCE_FLAGS, STORE_ENV, gitSync, gitText } from './git.ts';
import { storeGit } from './store.ts';
import type { SnapshotEngine } from './engine.ts';

export type RestoreTarget = { kind: 'files'; paths: string[] } | { kind: 'new-worktree'; path: string } | { kind: 'new-branch'; name: string };
/** `blocked`: the current path (or one of its parent directories) is not something a file can be written to — a
 *  directory, a symlinked parent, a special file. Never written; listed (review I10). */
export type RestoreAction = 'restore' | 'create' | 'unchanged' | 'not-restorable' | 'report-only' | 'blocked';
export interface PreviewFile { path: string; class: CoverageClass; reasons: CoverageReason[]; action: RestoreAction; diff: { added: number; removed: number } | null }
export interface RestorePreview { token: string; snapshot: string; target: RestoreTarget; expiresAt: number; files: PreviewFile[] }
/** `reported`: every non-protected path the restore touched or listed (stored partials included, review I12).
 *  `preRestoreSnapshot`: null when the target does not write the source worktree; `note` says why. */
export interface RestoreResult { preRestoreSnapshot: string | null; note: string | null; restored: string[]; blocked: string[];
  reported: CoverageEntry[]; branch: string | null }
type PreviewError = 'not-found' | 'integrity-failed' | 'target-exists' | 'target-outside-allowed' | 'git-failed';

export const PREVIEW_TTL_MS = 10 * 60_000;
export const RESTORE_MARK_MS = 15_000;   // ≥ M7's FS batch latency (debounce 2 s, ≤ 10 s)
export const NO_PRE_RESTORE_NOTE = 'target does not write the source worktree: no pre-restore snapshot taken';
const DIFF_MAX = 1 << 20;

function inside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

function lineDelta(a: Buffer, b: Buffer): { added: number; removed: number } | null {
  if (a.length > DIFF_MAX || b.length > DIFF_MAX || a.includes(0) || b.includes(0)) return null;
  const count = (buf: Buffer) => { const m = new Map<string, number>(); for (const l of buf.toString('utf8').split('\n')) m.set(l, (m.get(l) ?? 0) + 1); return m; };
  const ca = count(a); const cb = count(b);
  let added = 0; let removed = 0;
  for (const [l, n] of cb) added += Math.max(0, n - (ca.get(l) ?? 0));
  for (const [l, n] of ca) removed += Math.max(0, n - (cb.get(l) ?? 0));
  return { added, removed };
}

/** Every existing ancestor of `rel` below `root` must be a real directory (never a symlink); missing ones are fine. */
function parentsOk(root: string, rel: string): boolean {
  const parts = rel.split('/').slice(0, -1);
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { return true; }          // missing from here on: created one by one at write time
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

function currentState(root: string, rel: string): { sha: string | null; content: Buffer | null } {
  if (!parentsOk(root, rel)) return { sha: 'other', content: null };
  const abs = join(root, rel);
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) { const l = readlinkSync(abs, { encoding: 'buffer' }); return { sha: `120000 ${blobSha1(l)}`, content: l }; }
    if (st.isFile()) { const c = readFileSync(abs); return { sha: `${(st.mode & 0o100) ? '100755' : '100644'} ${blobSha1(c)}`, content: c }; }
    return { sha: 'other', content: null };
  } catch { return { sha: null, content: null }; }
}

/** Worktree-relative; a trailing '/' names a directory entry of the report (empty dir, ignored or nested tree). */
function validRel(p0: string): boolean {
  const p = p0.endsWith('/') ? p0.slice(0, -1) : p0;
  return p !== '' && !isAbsolute(p) && !p.split('/').some((s) => s === '..' || s === '' || s === '.' || s === '.git');
}

export async function previewRestore(engine: SnapshotEngine, req: { snapshot: string; target: RestoreTarget }):
  Promise<Result<RestorePreview, PreviewError>> {
  const row = engine.catalog.get(req.snapshot);
  if (!row) return err('not-found', 'no such snapshot');
  if (row.integrity === 'failed') return err('integrity-failed', 'snapshot failed its integrity check');
  const report = await engine.report(row.id);
  if (!report) return err('integrity-failed', 'coverage report unreadable');
  const store = engine.storeDir(row.repoId);
  let tree: Map<string, string>;
  try { tree = treeMap(store, row.commit); } catch { return err('integrity-failed', 'snapshot tree unreadable'); }
  const byPath = new Map(report.entries.map((e) => [e.path, e]));
  const files: PreviewFile[] = [];
  const state: unknown[] = [];
  const classOf = (p: string): { class: CoverageClass; reasons: CoverageReason[] } => {
    const e = byPath.get(p); return e ? { class: e.class, reasons: e.reasons } : { class: 'protected', reasons: [] };
  };
  const unstored = report.entries.filter((e) => !e.stored);
  const reportOnly = (e: CoverageEntry): PreviewFile => ({ path: e.path, class: e.class, reasons: e.reasons,
    action: e.reasons.includes('too-large') ? 'not-restorable' : 'report-only', diff: null });
  const gitEnv = engine.o.gitEnv ?? {};

  const t = req.target;
  if (t.kind === 'files') {
    if (t.paths.length === 0 || !t.paths.every(validRel)) return err('target-outside-allowed', 'paths must be worktree-relative');
    for (const p of [...new Set(t.paths)].sort()) {
      const stored = tree.get(p);
      if (stored === undefined) {
        const e = byPath.get(p);
        if (!e) return err('not-found', `path not in snapshot: ${p}`);
        files.push(reportOnly(e));
        continue;
      }
      const cur = currentState(row.worktreePath, p);
      state.push([p, cur.sha]);
      const c = classOf(p);
      if (stored.startsWith('160000')) { files.push({ path: p, ...c, action: 'report-only', diff: null }); continue; }
      const action: RestoreAction = cur.sha === 'other' ? 'blocked' : cur.sha === null ? 'create' : cur.sha === stored ? 'unchanged' : 'restore';
      let diff = null;
      if ((action === 'restore' || action === 'create') && !stored.startsWith('120000')) {
        const blob = storeGit(store, ['cat-file', 'blob', stored.split(' ')[1]]);
        diff = lineDelta(cur.content ?? Buffer.alloc(0), blob);
      }
      files.push({ path: p, ...c, action, diff });
    }
  } else if (t.kind === 'new-worktree') {
    if (!isAbsolute(t.path)) return err('target-outside-allowed', 'path must be absolute');
    if (existsSync(t.path)) return err('target-exists', 'target path exists');
    let parent: string;
    try { parent = realpathSync.native(dirname(t.path)); } catch { return err('target-outside-allowed', 'parent directory does not exist'); }
    const hub = existsSync(engine.o.hubHome) ? realpathSync.native(engine.o.hubHome) : engine.o.hubHome;
    if (inside(parent, row.worktreePath) || inside(parent, hub)) return err('target-outside-allowed', 'target is inside the worktree or the hub home');
    state.push(['target', t.path, false]);
    for (const [p, v] of tree) files.push({ path: p, ...classOf(p), action: v.startsWith('160000') ? 'report-only' : 'create', diff: null });
    for (const e of unstored) files.push(reportOnly(e));
  } else {
    if (!existsSync(row.worktreePath)) return err('not-found', 'source worktree is gone: restore to a new directory instead');
    try { gitSync([...SOURCE_FLAGS, 'check-ref-format', '--branch', t.name], { cwd: row.worktreePath, env: gitEnv }); }
    catch { return err('target-outside-allowed', 'invalid branch name'); }
    let exists = true;
    try { gitSync([...SOURCE_FLAGS, 'rev-parse', '--verify', '-q', `refs/heads/${t.name}`], { cwd: row.worktreePath, env: gitEnv }); } catch { exists = false; }
    if (exists) return err('target-exists', 'branch exists');
    state.push(['branch', t.name, false]);
    for (const [p] of tree) files.push({ path: p, ...classOf(p), action: 'restore', diff: null });
    for (const e of unstored) files.push(reportOnly(e));
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const token = createHash('sha256').update(JSON.stringify({ s: row.id, t, files, state })).digest('hex');
  const preview: RestorePreview = { token, snapshot: row.id, target: t, expiresAt: engine.time + PREVIEW_TTL_MS, files };
  engine.previews.set(token, { preview, worktreePath: row.worktreePath });
  return ok(preview);
}

/** Create the missing directories of `rel` one component at a time, never through a symlink, never outside `root`
 *  (review I10: no directory is ever created before its parent was checked). */
function mkdirInside(root: string, rel: string): void {
  let cur = root;
  for (const part of rel.split('/').slice(0, -1)) {
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { mkdirSync(cur); continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`not a directory: ${relative(root, cur)}`);
  }
}

function writeAtomic(root: string, rel: string, mode: string, data: Buffer): void {
  mkdirInside(root, rel);
  const abs = join(root, rel);
  if (!inside(realpathSync.native(dirname(abs)), realpathSync.native(root))) throw new Error('restore target escapes the worktree');
  try { if (lstatSync(abs).isDirectory()) throw new Error('a directory is in the way'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const tmp = join(dirname(abs), `.aihub-restore-${process.pid}-${Date.now()}`);
  if (mode === '120000') symlinkSync(data, tmp);
  else { writeFileSync(tmp, data, { flag: 'wx' }); chmodSync(tmp, mode === '100755' ? 0o755 : 0o644); }
  renameSync(tmp, abs);
}

type ApplyError = 'preview-stale' | 'not-found' | 'io-error' | 'target-exists' | 'git-failed';

async function recheck(engine: SnapshotEngine, token: string, snapshot: string, target: RestoreTarget):
  Promise<Result<RestorePreview, ApplyError>> {
  const again = await previewRestore(engine, { snapshot, target });
  if (!again.ok) return again.error === 'target-exists' || again.error === 'not-found' ? err(again.error, again.detail) : err('preview-stale', again.detail);
  engine.previews.delete(again.value.token);
  if (again.value.token !== token) return err('preview-stale', 'the target changed since the preview');
  return again;
}

export async function applyRestore(engine: SnapshotEngine, req: { previewToken: string }): Promise<Result<RestoreResult, ApplyError>> {
  const held = engine.previews.get(req.previewToken);
  if (!held || held.preview.expiresAt <= engine.time) return err('preview-stale', 'unknown or expired preview token');
  const t = held.preview.target;
  const first = await recheck(engine, req.previewToken, held.preview.snapshot, t);
  if (!first.ok) { engine.previews.delete(req.previewToken); return first; }
  engine.previews.delete(req.previewToken);
  const row = engine.catalog.get(held.preview.snapshot) as SnapshotRow;
  const writesWorktree = t.kind === 'files' && first.value.files.some((f) => f.action === 'restore' || f.action === 'create');
  let preRestore: string | null = null;
  if (writesWorktree) {
    const pre = await engine.capture({ trigger: { kind: 'pre-restore', at: engine.time, worktree: row.worktree, worktreePath: row.worktreePath,
      session: null, spoolEventId: null, paths: [], cloneRef: null }, pin: { reason: 'pre-restore', task: null }, deadlineMs: null });
    if (!pre.ok) return err('io-error', `pre-restore snapshot failed (${pre.error}); nothing written`);
    preRestore = pre.value.row.id;
  }
  const store = engine.storeDir(row.repoId);
  const report = (await engine.report(row.id))!;
  const note = writesWorktree ? null : NO_PRE_RESTORE_NOTE;
  // under the store lock: no capture or gc of this store interleaves, and the target is re-checked against the preview
  // right before writing (review M10)
  return engine.withStore(row.repoId, async () => {
    const cur = await recheck(engine, req.previewToken, row.id, t);
    if (!cur.ok) return cur;
    const tree = treeMap(store, row.commit);
    const restored: string[] = [];
    const blocked = cur.value.files.filter((f) => f.action === 'blocked').map((f) => f.path);
    const gitEnv = engine.o.gitEnv ?? {};
    if (t.kind === 'files') {
      const affected = new Set(t.paths);
      const reported = report.entries.filter((e) => affected.has(e.path));
      const writing = cur.value.files.filter((f) => f.action === 'restore' || f.action === 'create');
      engine.catalog.markRestore(row.worktree, writing.map((f) => f.path), row.id, engine.time + RESTORE_MARK_MS);
      for (const f of writing) {
        try {
          const [mode, sha] = tree.get(f.path)!.split(' ');
          writeAtomic(row.worktreePath, f.path, mode, storeGit(store, ['cat-file', 'blob', sha]));
          restored.push(f.path);
        } catch (e) {
          return err('io-error', `failed at ${f.path}: ${(e as Error).message.slice(0, 120)}; already written: ${JSON.stringify(restored)}; ` +
            `pre-restore snapshot ${preRestore}`);
        }
      }
      engine.catalog.markRestore(row.worktree, writing.map((f) => f.path), row.id, engine.time + RESTORE_MARK_MS);
      return ok({ preRestoreSnapshot: preRestore, note, restored, blocked, reported, branch: null });
    }
    const reported = report.entries;
    try {
      if (t.kind === 'new-worktree') {
        mkdirSync(t.path, { mode: 0o755 });
        const env = { ...STORE_ENV, GIT_INDEX_FILE: join(store, 'aihub-restore.index') };   // one reused file, under the lock (review I9)
        gitSync(['--git-dir', store, 'read-tree', row.commit], { env });
        gitSync(['--git-dir', store, '--work-tree', t.path, 'checkout-index', '-a', '-f'], { env });
        for (const [p, v] of tree) if (!v.startsWith('160000')) restored.push(p);
        return ok({ preRestoreSnapshot: preRestore, note, restored, blocked, reported, branch: null });
      }
      // new-branch: objects + one new branch in the source repo; head's version kept for excluded-but-tracked and
      // too-large paths. No auto-gc / maintenance in the user's repo (review M5).
      const wt = row.worktreePath;
      const noMaint = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
      gitSync([...SOURCE_FLAGS, ...noMaint, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', store, row.ref], { cwd: wt, env: gitEnv });
      const env = { ...gitEnv, GIT_INDEX_FILE: join(store, 'aihub-branch.index') };      // never the repo's own index
      gitSync([...SOURCE_FLAGS, 'read-tree', row.tree], { cwd: wt, env });
      let head = row.head ?? '';                // parent = the HEAD the snapshot was taken on (fallback: current HEAD)
      try { if (head) gitSync([...SOURCE_FLAGS, 'cat-file', '-e', `${head}^{commit}`], { cwd: wt, env: gitEnv }); } catch { head = ''; }
      if (!head) { try { head = gitText([...SOURCE_FLAGS, 'rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: wt, env: gitEnv }).trim(); } catch { head = ''; } }
      for (const e of report.entries) {
        if (!head || !(e.class === 'excluded-but-tracked' || e.reasons.includes('too-large'))) continue;
        const ls = gitText([...SOURCE_FLAGS, 'ls-tree', '-z', head, '--', e.path], { cwd: wt, env: gitEnv });
        if (!ls) continue;
        const [meta] = ls.split('\t');
        const [m, , s] = meta.split(' ');
        gitSync([...SOURCE_FLAGS, 'update-index', '--add', '--cacheinfo', `${m},${s},${e.path}`], { cwd: wt, env });
      }
      const newTree = gitText([...SOURCE_FLAGS, 'write-tree'], { cwd: wt, env }).trim();
      const ident = { ...gitEnv, GIT_AUTHOR_NAME: 'aihub restore', GIT_AUTHOR_EMAIL: 'aihub@localhost', GIT_COMMITTER_NAME: 'aihub restore', GIT_COMMITTER_EMAIL: 'aihub@localhost' };
      const commit = gitText([...SOURCE_FLAGS, '-c', 'commit.gpgSign=false', 'commit-tree', newTree, ...(head ? ['-p', head] : []), '-m', `aihub: restore snapshot ${row.id}`], { cwd: wt, env: ident }).trim();
      gitSync([...SOURCE_FLAGS, 'update-ref', `refs/heads/${t.name}`, commit, ''], { cwd: wt, env: gitEnv });
      for (const [p, v] of tree) if (!v.startsWith('160000')) restored.push(p);
      return ok({ preRestoreSnapshot: preRestore, note, restored, blocked, reported, branch: t.name });
    } catch (e) {
      return err(t.kind === 'new-branch' ? 'git-failed' : 'io-error', (e as Error).message.slice(0, 200));
    }
  });
}
```

**File: `packages/daemon/src/snapshots/engine.ts`**

```ts
// packages/daemon/src/snapshots/engine.ts — the snapshot engine (contract m6-snapshots.md §4): capture with deadlines,
// disk modes and quotas, catalog, pins, retention thinning, integrity, restore. One capture at a time per store.
import type { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { err, ok } from '../../../core/src/contracts/snapshot.ts';
import type {
  CoverageReportV1, PinInput, PinReason, Result, SnapshotRow, TriggerInput,
} from '../../../core/src/contracts/snapshot.ts';
import { MAX_STORED_BYTES, parseCoverageReport } from '../../../core/src/contracts/snapshot.ts';
import { ulid } from '../../../core/src/ids.ts';
import { Catalog } from './catalog.ts';
import { DeadlineError, QuotaExceededError, treeMap, verifyTree, writeSnapshot } from './capture.ts';
import type { StatCache } from './capture.ts';
import { GitError } from './git.ts';
import { DAY, NORMAL_SCHEDULE, PIN_GRACE_MS, THIN_SCHEDULE, pinActive, planRetention } from './retention.ts';
import type { TaskState } from './retention.ts';
import { secretMatcher } from './secret-match.ts';
import { StoreRefusedError, ensureStore, repoInfo, storeGit, storePath } from './store.ts';
import { fsckStore, verifySnapshot } from './integrity.ts';
import { LockTimeoutError, acquireStoreLock, storeLockFile } from './lock.ts';
import { previewRestore, applyRestore } from './restore.ts';
import { backupStore, exportCatalog, readCatalogExport, storeFromBundle } from './bundle.ts';
import type { RestorePreview, RestoreResult, RestoreTarget } from './restore.ts';

export type DiskMode = 'normal' | 'thin' | 'pinned-only' | 'read-only';
export type CaptureError = 'timeout' | 'degraded-paused' | 'pinned-only' | 'quota' | 'worktree-missing' | 'not-a-repo'
  | 'git-failed' | 'store-refused' | 'policy-invalid';
export interface CaptureResult { row: SnapshotRow; report: CoverageReportV1; unchanged: boolean; durationMs: number }
export interface CaptureRequest {
  trigger: TriggerInput; pin: PinInput | null; deadlineMs: number | null; clonedPaths?: string[];
  /** Wall-clock start of the deadline (e.g. RPC receipt); default: now (review I3). */
  startedAt?: number;
  /** Agent-originated (socket): quota-bounded even when pinned (review I5). */
  agent?: boolean;
  /** Free-form detail kept on the row, e.g. `risky:git-reset-hard` (review I6). */
  detail?: string | null;
}
export class PolicyInvalidError extends Error {}

export const DEFAULT_QUOTA_REPO_BYTES = 5 * 1024 ** 3;
export const DEFAULT_QUOTA_TOTAL_BYTES = 20 * 1024 ** 3;

export interface EngineOptions {
  db: DatabaseSync;
  snapshotsDir: string;
  hubHome: string;
  now?: () => number;
  diskMode?: () => DiskMode;
  secretPatterns?: () => readonly string[];
  gitEnv?: Record<string, string>;            // extra env for source-repo git commands (tests pin global config)
  quotaRepoBytes?: number;
  quotaTotalBytes?: number;
  maxStoredBytes?: number;
  tasks?: (id: string) => TaskState | undefined;
  bytesOf?: (dir: string) => number;          // store size source (tests inject); default: `git count-objects -v`
  log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  afterRead?: (rel: string) => void;          // test hook
  beforeThinRemove?: (repoId: string) => void;   // test hook (pin vs thinning race, review I1)
}

/** Store size without walking every object file (review I4): loose + packed + garbage, from `git count-objects -v`. */
export function storeBytesOf(dir: string): number {
  if (!existsSync(dir)) return 0;
  const kv = new Map(storeGit(dir, ['count-objects', '-v']).toString('utf8').trim().split('\n').map((l) => l.split(': ') as [string, string]));
  return (Number(kv.get('size') ?? 0) + Number(kv.get('size-pack') ?? 0) + Number(kv.get('size-garbage') ?? 0)) * 1024;
}

export const ORPHAN_GRACE_MS = 10 * 60_000;

/** Absolute path (possibly via a symlinked prefix such as /var → /private/var) → worktree-relative; relative kept. */
function relToRoot(p: string, root: string): string {
  if (!p.startsWith('/')) return p;
  let abs = p;
  try { abs = join(realpathSync.native(dirname(p)), basename(p)); } catch { /* keep as given */ }
  return abs.startsWith(root + '/') ? abs.slice(root.length + 1) : p;
}

const worktreeIdOf = (canonicalRoot: string) => createHash('sha256').update(canonicalRoot, 'utf8').digest('hex');

export class SnapshotEngine {
  readonly catalog: Catalog;
  private readonly now: () => number;
  private readonly caches = new Map<string, StatCache>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly sizes = new Map<string, number>();
  readonly previews = new Map<string, { preview: RestorePreview; worktreePath: string }>();

  readonly o: EngineOptions;
  constructor(o: EngineOptions) {
    this.o = o;
    this.catalog = new Catalog(o.db);
    this.now = o.now ?? Date.now;
  }

  get time(): number { return this.now(); }
  log(level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>): void { this.o.log?.(level, msg, fields); }

  /** Serialise work per store (captures, thinning, gc, restore): in this process by a promise chain, across processes
   *  (aihubd vs the `aihub` CLI running a human-only action) by the store lock file. */
  withStore<T>(repoId: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = async () => {
      const lock = await acquireStoreLock(storeLockFile(this.storeDir(repoId)), { signal });
      try { return await fn(); } finally { lock.release(); }
    };
    const prev = this.locks.get(repoId) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.locks.set(repoId, next.catch(() => undefined));
    return next;
  }

  storeDir(repoId: string): string { return storePath(this.o.snapshotsDir, repoId); }

  /** Every repo with catalog rows or a store directory (a store whose rows are all gone still holds orphans/bytes). */
  allRepoIds(): string[] {
    const ids = new Set(this.catalog.repoIds());
    try { for (const f of readdirSync(this.o.snapshotsDir)) { const m = /^([0-9a-f]{64})\.git$/.exec(f); if (m) ids.add(m[1]); } } catch { /* none yet */ }
    return [...ids].sort();
  }

  private storeBytes(repoId: string): number {
    const v = this.sizes.get(repoId);
    if (v !== undefined) return v;
    const n = (this.o.bytesOf ?? storeBytesOf)(this.storeDir(repoId));
    this.sizes.set(repoId, n);
    return n;
  }

  /** Forget cached store sizes (after an external change; tests). */
  refreshUsage(): void { this.sizes.clear(); }

  /** Percent of the tighter quota in use (M3 disk monitor `quotaUsage`). */
  quotaUsage(): number {
    let total = 0;
    let worst = 0;
    for (const id of this.allRepoIds()) {
      const b = this.storeBytes(id);
      total += b;
      worst = Math.max(worst, (b / (this.o.quotaRepoBytes ?? DEFAULT_QUOTA_REPO_BYTES)) * 100);
    }
    return Math.max(worst, (total / (this.o.quotaTotalBytes ?? DEFAULT_QUOTA_TOTAL_BYTES)) * 100);
  }

  private repoQuotaPct(repoId: string): number {
    return Math.max((this.storeBytes(repoId) / (this.o.quotaRepoBytes ?? DEFAULT_QUOTA_REPO_BYTES)) * 100, this.quotaUsage());
  }

  private quotaFits(repoId: string, addBytes: number): boolean {
    const repoMax = this.o.quotaRepoBytes ?? DEFAULT_QUOTA_REPO_BYTES;
    const totalMax = this.o.quotaTotalBytes ?? DEFAULT_QUOTA_TOTAL_BYTES;
    let total = 0;
    for (const id of new Set([...this.allRepoIds(), repoId])) total += this.storeBytes(id);
    return this.storeBytes(repoId) + addBytes < repoMax && total + addBytes < totalMax;
  }

  async capture(req: CaptureRequest): Promise<Result<CaptureResult, CaptureError>> {
    const t0 = this.now();
    const started = req.startedAt ?? Date.now();
    const deadlineAt = req.deadlineMs === null ? null : started + req.deadlineMs;
    const late = () => deadlineAt !== null && Date.now() > deadlineAt;
    const mode = this.o.diskMode?.() ?? 'normal';
    if (mode === 'read-only') return err('degraded-paused', 'disk mode read-only: captures paused');
    if (mode === 'pinned-only' && !req.pin) return err('pinned-only', 'disk mode pinned-only: unpinned capture skipped');
    let patterns: readonly string[];
    try { patterns = this.o.secretPatterns?.() ?? []; }
    catch (e) {                         // fail closed: never fall back silently to the floor list (review C2)
      this.log('error', 'secret patterns unavailable; capture refused', { error: (e as Error).message.slice(0, 200) });
      return err('policy-invalid', 'policy secretPatterns unreadable or invalid');
    }
    let info;
    try { info = repoInfo(req.trigger.worktreePath, this.o.gitEnv); }
    catch (e) {
      try { realpathSync.native(req.trigger.worktreePath); } catch { return err('worktree-missing', 'worktree path does not exist'); }
      return err('not-a-repo', e instanceof GitError ? 'not a git worktree' : String((e as Error).message).slice(0, 200));
    }
    const quotaBounded = !req.pin || req.agent === true;
    if (quotaBounded && this.repoQuotaPct(info.repoId) >= 100) return err('quota', 'snapshot quota reached');
    if (late()) return err('timeout', `deadline of ${req.deadlineMs} ms passed before the capture started`);
    const ac = new AbortController();
    const timer = deadlineAt !== null ? setTimeout(() => ac.abort(), Math.max(0, deadlineAt - Date.now())) : null;
    try {
      return await this.withStore(info.repoId, async () => {
        if (ac.signal.aborted || late()) return err('timeout', 'deadline passed before the store was free');
        let storeDir: string;
        try { storeDir = ensureStore(this.o.snapshotsDir, info.repoId); }
        catch (e) { return err(e instanceof StoreRefusedError ? 'store-refused' : 'git-failed', (e as Error).message.slice(0, 200)); }
        const worktree = worktreeIdOf(info.worktreePath);
        if (worktree !== req.trigger.worktree) this.log('warn', 'trigger worktree id differs from the canonical root; using the root', { worktree });
        const { row: prevRow, tree: prevTree } = this.newestReadable(storeDir, worktree);   // review I2
        const cache = this.caches.get(worktree) ?? new Map();
        this.caches.set(worktree, cache);
        const staged = new Map(cache);
        const id = ulid(this.now());
        const at = this.now();
        let w;
        try {
          w = await writeSnapshot({ worktreePath: info.worktreePath, storeDir, secret: secretMatcher(patterns),
            gitEnv: this.o.gitEnv ?? {}, cache, staged, prev: prevTree ? { paths: prevTree } : null, now: this.now,
            maxStoredBytes: this.o.maxStoredBytes ?? MAX_STORED_BYTES, signal: ac.signal, deadlineAt,
            hashTooLarge: deadlineAt === null, afterRead: this.o.afterRead,
            quotaCheck: quotaBounded ? (est) => this.quotaFits(info.repoId, est) : undefined,
            clonedPaths: req.clonedPaths ? new Set(req.clonedPaths.map((p) => relToRoot(p, info.worktreePath))) : null,
          }, id, worktree, req.trigger.kind, at);
        } catch (e) {
          if (e instanceof QuotaExceededError) return err('quota', e.message);
          if (e instanceof DeadlineError || ac.signal.aborted || late()) return err('timeout', `capture exceeded ${req.deadlineMs} ms`);
          return err('git-failed', (e as Error).message.slice(0, 200));
        }
        const refs = [`refs/snap/${worktree}/${id}`, `refs/snap-report/${worktree}/${id}`];
        if (late()) { this.dropRefs(storeDir, refs); return err('timeout', `capture exceeded ${req.deadlineMs} ms`); }
        if (!verifyTree(storeDir, w.write.commit, w.scan.stored)) {
          this.dropRefs(storeDir, refs);
          return err('git-failed', 'verify on write failed: stored tree differs from the scan');
        }
        this.caches.set(worktree, staged);                   // stat cache only from verified writes (review M12)
        this.sizes.delete(info.repoId);
        const pinRows = req.pin ? [{ reason: req.pin.reason, task: req.pin.task, until: null }] : [];
        if (prevRow && prevRow.tree === w.write.tree) {       // identical content: keep one row, add the pin to it
          this.dropRefs(storeDir, refs);
          if (req.pin) this.catalog.pin(prevRow.id, req.pin.reason, req.pin.task, at);
          return ok({ row: this.catalog.get(prevRow.id)!, report: (await this.report(prevRow.id)) ?? w.report, unchanged: true, durationMs: this.now() - t0 });
        }
        const row: SnapshotRow = { v: 1, id, repoId: info.repoId, worktree, worktreePath: info.worktreePath, ref: refs[0],
          commit: w.write.commit, tree: w.write.tree, reportRef: refs[1], capturedAt: at, trigger: req.trigger.kind,
          session: req.trigger.session, spoolEventId: req.trigger.spoolEventId, head: info.head, branch: info.branch,
          counts: w.report.counts, status: w.report.counts.partial > 0 ? 'partial' : 'ok', integrity: 'ok', pins: pinRows,
          detail: req.detail ?? null };
        this.catalog.insert(row, at);
        return ok({ row: this.catalog.get(id)!, report: w.report, unchanged: false, durationMs: this.now() - t0 });
      }, ac.signal);
    } catch (e) {
      if (e instanceof LockTimeoutError) return err('timeout', 'store locked by another process (restore or maintenance in progress)');
      throw e;
    } finally { if (timer) clearTimeout(timer); }
  }

  /** The newest snapshot of a worktree whose tree can still be read; unreadable ones are marked `failed` and skipped,
   *  so one corrupt or missing object never stops later captures (review I2). */
  private newestReadable(storeDir: string, worktree: string): { row: SnapshotRow | null; tree: Map<string, string> | null } {
    for (const r of this.catalog.list({ worktree, limit: 20 })) {
      if (r.integrity === 'failed') continue;
      try { return { row: r, tree: treeMap(storeDir, r.commit) }; }
      catch (e) {
        this.catalog.setIntegrity(r.id, 'failed');
        this.log('error', 'snapshot unreadable; marked failed', { id: r.id, error: (e as Error).message.slice(0, 200) });
      }
    }
    return { row: null, tree: null };
  }

  private dropRefs(storeDir: string, refs: string[]): void {
    storeGit(storeDir, ['update-ref', '--stdin'], refs.map((r) => `delete ${r}\n`).join(''));
  }

  /** M7 revert detection: the blob id of one path in every snapshot of a worktree, oldest first (null = absent or not
   *  stored). Read-only `git ls-tree`; synchronous, so it never interleaves with a gc in this process. */
  blobsOf(worktree: string, relPath: string): { snapshot: string; capturedAt: number; blob: string | null }[] {
    const rows = this.catalog.list({ worktree, limit: 1_000_000 }).reverse();
    return rows.map((r) => {
      let blob: string | null = null;
      try {
        const out = storeGit(this.storeDir(r.repoId), ['ls-tree', '-z', '--full-tree', r.commit, '--', relPath]).toString('utf8');
        if (out) { const meta = out.slice(0, out.indexOf('\t')).split(' '); if (meta[1] === 'blob') blob = meta[2]; }
      } catch { blob = null; }
      return { snapshot: r.id, capturedAt: r.capturedAt, blob };
    });
  }

  /** M7: the snapshot a `files` restore is writing (or wrote < RESTORE_MARK_MS ago) to this path, else null. The marks
   *  live in the catalog because restores run in the `aihub` CLI process, not in aihubd. */
  pendingRestore(worktree: string, relPath: string): string | null {
    return this.catalog.restoreMark(worktree, relPath, this.now());
  }

  list(q: { worktree?: string; repoId?: string; since?: number; limit?: number } = {}): SnapshotRow[] { return this.catalog.list(q); }

  async report(id: string): Promise<CoverageReportV1 | null> {
    const row = this.catalog.get(id);
    if (!row) return null;
    try {
      const raw = storeGit(this.storeDir(row.repoId), ['cat-file', 'blob', `${row.reportRef}:report.json`]).toString('utf8');
      return parseCoverageReport(JSON.parse(raw));
    } catch { return null; }
  }

  pin(id: string, p: PinInput): Result<SnapshotRow, 'not-found'> {
    return this.catalog.pin(id, p.reason, p.task, this.now()) ? ok(this.catalog.get(id)!) : err('not-found', 'no such snapshot');
  }

  unpin(id: string, reason: PinReason, task: string | null): Result<SnapshotRow, 'not-found'> {
    return this.catalog.unpin(id, reason, task) ? ok(this.catalog.get(id)!) : err('not-found', 'no such snapshot');
  }

  releaseTaskPins(task: string, closedAt: number): number { return this.catalog.releaseTaskPins(task, closedAt + PIN_GRACE_MS); }

  /** Refs under refs/snap* with no catalog row, older than ORPHAN_GRACE_MS (a crash between fast-import and the
   *  catalog insert). Listed by fsck, dropped by thin (review I11). */
  orphanRefs(repoId: string, now: number = this.now()): string[] {
    const dir = this.storeDir(repoId);
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    const lines = storeGit(dir, ['for-each-ref', '--format=%(refname) %(committerdate:unix)', 'refs/snap/', 'refs/snap-report/']).toString('utf8').trim();
    for (const line of lines ? lines.split('\n') : []) {
      const [ref, sec] = line.split(' ');
      const id = ref.slice(ref.lastIndexOf('/') + 1);
      if (!this.catalog.get(id) && now - Number(sec) * 1000 > ORPHAN_GRACE_MS) out.push(ref);
    }
    return out;
  }

  /** Retention thinning (spec §5); thin schedule in disk mode `thin`. Never drops a snapshot with an active pin: the
   *  plan is re-checked inside the delete transaction (review I1). Maintenance is incremental (geometric repack + prune
   *  of unreachable loose objects); `full: true` (nightly) repacks everything (review I4). */
  async thin(now: number = this.now(), o: { full?: boolean } = {}): Promise<{ dropped: number; kept: number; orphans: number }> {
    const schedule = (this.o.diskMode?.() ?? 'normal') === 'thin' ? THIN_SCHEDULE : NORMAL_SCHEDULE;
    let dropped = 0;
    let kept = 0;
    let orphans = 0;
    this.catalog.dropExpiredMarks(now);
    for (const repoId of this.allRepoIds()) {
      await this.withStore(repoId, async () => {
        const plan = planRetention(this.catalog.retentionRows(repoId), now, schedule, this.o.tasks);
        this.o.beforeThinRemove?.(repoId);
        const dir = this.storeDir(repoId);
        const removed = plan.drop.length === 0 ? [] : this.catalog.removeIfUnpinned(plan.drop, (p) => pinActive(p, now, this.o.tasks));
        kept += plan.keep.length + (plan.drop.length - removed.length);
        const refs = removed.flatMap((r) => [r.ref, r.reportRef]);
        const orphanList = this.orphanRefs(repoId, now).filter((r) => !refs.includes(r));
        if (refs.length + orphanList.length > 0) this.dropRefs(dir, [...refs, ...orphanList]);
        if (refs.length + orphanList.length > 0 || o.full) {
          if (o.full) storeGit(dir, ['repack', '-a', '-d', '-q']);
          else storeGit(dir, ['repack', '-d', '-q', '--geometric=2']);
          storeGit(dir, ['prune', '--expire=now']);
          for (const c of this.caches.values()) c.clear();      // cached blob ids may have been pruned
          this.sizes.delete(repoId);
        }
        dropped += removed.length;
        orphans += orphanList.length;
      });
    }
    return { dropped, kept, orphans };
  }

  async verify(id: string): Promise<'ok' | 'failed'> {
    const row = this.catalog.get(id);
    if (!row) return 'failed';
    const v = await this.withStore(row.repoId, async () => verifySnapshot(this.storeDir(row.repoId), row));
    this.catalog.setIntegrity(id, v);
    return v;
  }

  /** git fsck, then every snapshot; each unique blob is re-hashed once, and the store lock is released between
   *  snapshots so captures interleave (review I4). */
  async fsck(repoId: string): Promise<{ ok: boolean; failed: string[]; orphans: string[] }> {
    const ok0 = await this.withStore(repoId, async () => fsckStore(this.storeDir(repoId)));
    const failed: string[] = [];
    const seen = new Set<string>();
    for (const r of this.catalog.list({ repoId, limit: 1_000_000 })) {
      const v = await this.withStore(repoId, async () => verifySnapshot(this.storeDir(repoId), r, seen));
      this.catalog.setIntegrity(r.id, v);
      if (v === 'failed') failed.push(r.id);
    }
    const orphans = this.orphanRefs(repoId);
    return { ok: ok0 && failed.length === 0, failed, orphans };
  }

  /** Nightly bundle backup under the store lock (review I7): catalog export into the store, bundle, verify, keep N. */
  async backup(repoId: string, destDir: string, keep = 7): Promise<string> {
    return this.withStore(repoId, async () => {
      const dir = this.storeDir(repoId);
      exportCatalog(dir, repoId, this.catalog.list({ repoId, limit: 1_000_000 }), this.now());
      return backupStore(dir, destDir, repoId, this.now(), keep);
    });
  }

  /** Disaster recovery (fresh hub home): rebuild the store of `repoId` from a bundle and import its catalog rows.
   *  Rows already present are kept. Returns the number of rows imported. */
  async importBundle(bundle: string, repoId: string): Promise<number> {
    return this.withStore(repoId, async () => {
      const dir = this.storeDir(repoId);
      if (!existsSync(dir)) storeFromBundle(bundle, dir);
      const exp = readCatalogExport(dir);
      if (!exp || exp.repoId !== repoId) throw new Error('bundle has no catalog export for this repo');
      let n = 0;
      for (const r of exp.rows) { if (!this.catalog.get(r.id)) { this.catalog.insert({ ...r, integrity: 'unverified' }, this.now()); n++; } }
      return n;
    });
  }

  /** Pins taken through the agent-reachable `snapshots.sync` in the last 24 h for one repo (review I5). */
  syncPinsToday(repoId: string): number { return this.catalog.pinsSince(repoId, 'pre-risky-command', this.now() - DAY); }

  preview(req: { snapshot: string; target: RestoreTarget }) { return previewRestore(this, req); }
  restore(req: { previewToken: string }): Promise<Result<RestoreResult, 'preview-stale' | 'not-found' | 'io-error' | 'target-exists' | 'git-failed'>> {
    return applyRestore(this, req);
  }
}

export { DAY };
```

**File: `packages/daemon/src/snapshots/policy.ts`**

```ts
// packages/daemon/src/snapshots/policy.ts — the policy's `secretPatterns` for snapshot exclusion (review C2). The format
// is M2's (`config/policy.compiled.json`, m2-formats §3); validation is M5's TS mirror of the M2 strict reader
// (`validateCompiledPolicy`, packages/core/src/security/policy.ts), injected so M6 never redefines the format.
// Missing file → [] (M2's documented built-in default = the floor list, which secretMatcher always adds).
// Unreadable or invalid file → PolicyInvalidError: captures are refused (`policy-invalid`), never a silent floor-only run.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PolicyInvalidError } from './engine.ts';

export type CompiledPolicyValidator = (x: unknown) => { ok: true; value: { secretPatterns: readonly string[] } } | { ok: false; [k: string]: unknown };
export const POLICY_FILE = 'policy.compiled.json';
const MAX_POLICY_BYTES = 1 << 20;     // M2 §3: read with a 1 MiB cap

export function policySecretPatterns(configDir: string, validate: CompiledPolicyValidator): () => readonly string[] {
  const file = join(configDir, POLICY_FILE);
  let key = '';
  let cached: readonly string[] = [];
  return () => {
    let st;
    try { st = statSync(file); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') { key = 'absent'; cached = []; return cached; }
      throw new PolicyInvalidError(`policy unreadable: ${(e as NodeJS.ErrnoException).code}`);
    }
    if (!st.isFile() || st.size > MAX_POLICY_BYTES) throw new PolicyInvalidError('policy is not a regular file under 1 MiB');
    const k = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (k === key) return cached;
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new PolicyInvalidError('policy is not JSON'); }
    const v = validate(parsed);
    if (!v.ok) throw new PolicyInvalidError('policy failed validation');
    key = k; cached = [...v.value.secretPatterns];
    return cached;
  };
}
```

- [ ] **Step 4: Run — expect `ℹ pass 5` for capture + catalog, and `ℹ pass 2` for**
  `node --test packages/daemon/test/snapshots/config-secret.test.ts` (Task 6.2's test).
- [ ] **Step 5: Commit:** `feat(daemon): M6 snapshot engine (capture via fast-import, catalog migration, retention, integrity, restore)`.

---

## Task 6.4: Coverage — one test per §5.1 row, and 500 random trees (master plan 6.1, 6.6 "500/500")

**Files:** create `packages/fixtures/src/git-trees.ts` (add it to fixtures-lib's child_process exemption list in
`packages/fixtures/test/*structural*`, as fixtures-lib §0 says), `packages/daemon/test/snapshots/coverage-rows.test.ts`,
`packages/daemon/test/snapshots/random-trees.test.ts`.

Expected coverage comes from the generator's choices (`ExpectedTree`), never from the code under test. Default run: 25
seeds, files ≤ 64 KiB. `AIHUB_LONG=1`: 500 seeds, files ≤ 2 MiB (≈ 6.6 min on this Mac).

**File: `packages/fixtures/src/git-trees.ts`**

```ts
// packages/fixtures/src/git-trees.ts — M6 synthetic git trees (fixtures-lib.md §0: the one fixtures module allowed to
// import node:child_process; it runs `git` only inside temp roots it created). Every tree records its own EXPECTED
// coverage from the generator's choices, never from the code under test.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrng } from './prng.ts';
import type { Prng } from './prng.ts';
import { makeTempRoot, writeInside } from './tree.ts';

/** Env for every git call in tests: no user/system config, fixed identity, no hooks, no fsmonitor. */
export function testGitEnv(): Record<string, string> {
  // GIT_CEILING_DIRECTORIES: repo discovery never walks above the temp dir, so a test can never reach a real repo
  // even if $TMPDIR were inside one (review M4).
  return { GIT_CEILING_DIRECTORIES: realpathSync.native(tmpdir()), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '1700000000 +0000',
    GIT_COMMITTER_DATE: '1700000000 +0000' };
}

export function git(cwd: string, args: string[], input?: string): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_') && v !== undefined) env[k] = v;
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', ...args],
    { cwd, env: { ...env, ...testGitEnv() }, input, stdio: ['pipe', 'pipe', 'pipe'] }).toString('utf8');
}

export function initRepo(label: string): string {
  const root = makeTempRoot(label);
  git(root, ['init', '-q', '-b', 'main']);
  return root;
}

export const blobSha1 = (b: Buffer | string) => {
  const buf = typeof b === 'string' ? Buffer.from(b, 'utf8') : b;
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
};

export interface ExpectedFile { sha1: string; exec: boolean; content: Buffer }
export interface ExpectedTree {
  root: string; seed: number;
  protected: Map<string, ExpectedFile>;            // NFC rel → content (stored, no reason)
  symlinks: Map<string, string>;                   // NFC rel → link text (stored, partial symlink)
  ignored: Set<string>;                            // NFC rel of every ignored file (report: entry or under an entry dir)
  secrets: Map<string, { tracked: boolean; content: Buffer }>;   // never stored
  emptyDirs: Set<string>;                          // NFC rel + '/'
}

const NAME_PARTS = ['a', 'b', 'src', 'lib', 'Doc', 'x y', '-dash', 'q"t', 'été', 'naïve', '日本', 'data.v2', 'z_9', 'tab\tname'];
const nfc = (s: string) => s.normalize('NFC');

function content(p: Prng, maxBytes: number): Buffer {
  const size = Math.min(maxBytes, Math.floor(Math.exp(p.float() * Math.log(maxBytes + 1))) - 1);
  if (p.float() < 0.7) {                                            // text
    let s = '';
    while (s.length < size) s += `line ${p.int(0, 9999)} ${p.hex(8)}\n`;
    return Buffer.from(s.slice(0, Math.max(0, size)), 'utf8');
  }
  const b = Buffer.alloc(Math.max(0, size));
  for (let i = 0; i < b.length; i++) b[i] = p.int(0, 255);
  return b;
}

/** One random tree (fixtures plan §6.1). `maxBytes` defaults to 64 KiB (the long run uses 2 MiB). */
export function randomTree(seed: number, opts: { maxFiles?: number; maxBytes?: number; canary?: (n: number) => string } = {}): ExpectedTree {
  const p = createPrng(seed).fork('git-trees');
  const root = initRepo(`tree${seed}`);
  const exp: ExpectedTree = { root, seed, protected: new Map(), symlinks: new Map(), ignored: new Set(), secrets: new Map(), emptyDirs: new Set() };
  const canary = opts.canary ?? ((n: number) => `LAB_CANARY_${seed < 0 ? 'm' + -seed : seed}_${n}`);
  writeInside(root, '.gitignore', 'ign/\n*.tmp\nnode_modules/\n');
  writeInside(root, 'sub/.gitignore', '*.log\n');
  const nFiles = p.int(1, opts.maxFiles ?? 120);
  const used = new Set<string>(['.gitignore', 'sub/.gitignore']);
  const files: { rel: string; data: Buffer; exec: boolean; ignored: boolean; secret: boolean }[] = [];
  for (let i = 0; i < nFiles; i++) {
    const depth = p.int(0, 5);
    const dirs = Array.from({ length: depth }, () => p.pick(NAME_PARTS));
    const roll = p.float();
    let name = `${p.pick(NAME_PARTS)}-${i}`;
    let ignored = false; let secret = false;
    if (roll < 0.06) { dirs.unshift(p.pick(['ign', 'node_modules'])); ignored = true; }
    else if (roll < 0.10) { name += '.tmp'; ignored = true; }
    else if (roll < 0.13) { dirs.splice(0, dirs.length, 'sub'); name += '.log'; ignored = true; }
    else if (roll < 0.17) {
      const kind = p.pick(['.env', '.env.local', 'pem', 'key', 'credentials']);
      name = kind === 'pem' ? `x-${i}.pem` : kind === 'key' ? `id-${i}.key` : kind === 'credentials' ? 'credentials' : `${kind}-${i}`;
      secret = true;
    }
    if (p.float() < 0.3 && !ignored) name = name.normalize('NFD');
    const rel = [...dirs, name].join('/');
    if (used.has(nfc(rel).toLowerCase()) || [...used].some((u) => nfc(rel).toLowerCase().startsWith(u + '/') || u.startsWith(nfc(rel).toLowerCase() + '/'))) continue;
    used.add(nfc(rel).toLowerCase());
    const data = secret ? Buffer.from(`TOKEN=${canary(i)}\n`) : content(p, opts.maxBytes ?? 65536);
    files.push({ rel, data, exec: !secret && p.float() < 0.1, ignored, secret });
  }
  for (const f of files) { const abs = writeInside(root, f.rel, f.data); chmodSync(abs, f.exec ? 0o755 : 0o644); }
  // track a random subset (never ignored files), commit, then modify some tracked files
  const toTrack = files.filter((f) => !f.ignored && p.float() < 0.6);
  if (toTrack.length > 0) {
    git(root, ['add', '--', '.gitignore', 'sub/.gitignore', ...toTrack.map((f) => f.rel)]);
    git(root, ['commit', '-q', '-m', 'fixture']);
  }
  const tracked = new Set(toTrack.map((f) => f.rel));
  for (const f of files) {
    if (tracked.has(f.rel) && !f.secret && p.float() < 0.2) { f.data = Buffer.concat([f.data, Buffer.from('edited\n')]); writeFileSync(join(root, f.rel), f.data); }
  }
  for (const f of files) {
    const key = nfc(f.rel);
    if (f.ignored) exp.ignored.add(key);
    else if (f.secret) exp.secrets.set(key, { tracked: tracked.has(f.rel), content: f.data });
    else exp.protected.set(key, { sha1: blobSha1(f.data), exec: f.exec, content: f.data });
  }
  exp.protected.set('.gitignore', { sha1: blobSha1('ign/\n*.tmp\nnode_modules/\n'), exec: false, content: Buffer.from('ign/\n*.tmp\nnode_modules/\n') });
  exp.protected.set('sub/.gitignore', { sha1: blobSha1('*.log\n'), exec: false, content: Buffer.from('*.log\n') });
  // symlinks: in-tree, dangling, outside
  const nLinks = p.int(0, 3);
  for (let i = 0; i < nLinks; i++) {
    const rel = `link-${i}`;
    const target = p.pick(['.gitignore', 'does/not/exist', '/etc/hosts', '../outside']);
    symlinkSync(target, join(root, rel));
    exp.symlinks.set(rel, target);
  }
  // empty dirs
  const nEmpty = p.int(0, 2);
  for (let i = 0; i < nEmpty; i++) { mkdirSync(join(root, `empty-${i}`, 'inner'), { recursive: true }); exp.emptyDirs.add(`empty-${i}/`); }
  return exp;
}

/** A sparse file of `bytes` (no real disk use), e.g. the > 50 MiB row. */
export function sparseFile(abs: string, bytes: number): void {
  execFileSync('/usr/bin/truncate', ['-s', String(bytes), abs]);
}

/** macOS metadata builders for the §5.1 partial rows (no elevated permission needed). */
export function setXattr(abs: string, name: string, value: string): void { execFileSync('/usr/bin/xattr', ['-w', name, value, abs]); }
export function addAcl(abs: string): void { execFileSync('/bin/chmod', ['+a', 'everyone deny delete', abs]); }
export function mkfifo(abs: string): void { execFileSync('/usr/bin/mkfifo', [abs]); }
```

**File: `packages/daemon/test/snapshots/coverage-rows.test.ts`**

```ts
// packages/daemon/test/snapshots/coverage-rows.test.ts — one test per spec §5.1 row (master plan 6.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GIT_STILL_HAS_IT, STANDING_NOTES } from '../../../core/src/contracts/snapshot.ts';
import type { CoverageEntry } from '../../../core/src/contracts/snapshot.ts';
import { addAcl, git, initRepo, mkfifo, setXattr, sparseFile } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { treeMap } from '../../src/snapshots/capture.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import type { SnapshotEngine } from '../../src/snapshots/engine.ts';
import { makeEngine, must, trig } from './helpers.ts';

async function snap(engine: SnapshotEngine, root: string, extra: { clonedPaths?: string[] } = {}) {
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null, ...extra }));
  const report = (await engine.report(r.row.id))!;
  const tree = treeMap(engine.storeDir(r.row.repoId), r.row.commit);
  const entry = (p: string): CoverageEntry | undefined => report.entries.find((e) => e.path === p);
  return { r, report, tree, entry, store: engine.storeDir(r.row.repoId) };
}

/** Restore-report side of a row (master plan 6.1 "reported in the restore report", review I12): the preview row carries
 *  the class and reasons of the coverage entry, the apply result lists the entry in `reported`. */
async function restoreRow(engine: SnapshotEngine, id: string, rel: string, action: string) {
  const report = (await engine.report(id))!;
  const entry = report.entries.find((e) => e.path === rel)!;
  const pv = must(await engine.preview({ snapshot: id, target: { kind: 'files', paths: [rel] } }));
  assert.deepEqual({ class: pv.files[0].class, reasons: pv.files[0].reasons, action: pv.files[0].action },
    { class: entry.class, reasons: entry.reasons, action }, `preview row of ${rel}`);
  const res = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(res.reported.map((e) => e.path), [rel], `restore report lists ${rel}`);
  return res;
}

async function restoreFiles(engine: SnapshotEngine, id: string, paths: string[]) {
  const pv = must(await engine.preview({ snapshot: id, target: { kind: 'files', paths } }));
  return { pv, res: must(await engine.restore({ previewToken: pv.token })) };
}

test('row protected: tracked file restored exactly with its exec bit', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-tracked');
  writeFileSync(join(root, 'run.sh'), '#!/bin/sh\necho hi\n'); chmodSync(join(root, 'run.sh'), 0o755);
  git(root, ['add', 'run.sh']); git(root, ['commit', '-q', '-m', 'c']);
  const s = await snap(engine, root);
  assert.equal(s.entry('run.sh'), undefined, 'protected files have no report entry');
  assert.match(s.tree.get('run.sh')!, /^100755 /);
  writeFileSync(join(root, 'run.sh'), 'broken\n'); chmodSync(join(root, 'run.sh'), 0o644);
  const { pv, res } = await restoreFiles(engine, s.r.row.id, ['run.sh']);
  assert.equal(pv.files[0].action, 'restore');
  assert.deepEqual(pv.files[0].diff, { added: 2, removed: 1 });   // line multiset delta
  assert.deepEqual(res.restored, ['run.sh']);
  assert.equal(readFileSync(join(root, 'run.sh'), 'utf8'), '#!/bin/sh\necho hi\n');
  assert.equal(lstatSync(join(root, 'run.sh')).mode & 0o777, 0o755);
});

test('row protected: untracked non-ignored file is stored', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-untracked');
  writeFileSync(join(root, 'notes.md'), 'draft\n');
  const s = await snap(engine, root);
  assert.ok(s.tree.has('notes.md'));
  assert.equal(s.r.row.counts.protected, 1);
});

test('row excluded: gitignored file and node_modules-style tree are reported, never stored', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-ignored');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n*.log\n');
  writeFileSync(join(root, 'debug.log'), 'IGNORED-CONTENT-1\n');
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'IGNORED-CONTENT-2\n');
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('debug.log')?.reasons, ['gitignored']);
  assert.equal(s.entry('debug.log')?.size, 18);
  assert.deepEqual(s.entry('node_modules/')?.reasons, ['gitignored']);
  assert.deepEqual([...s.tree.keys()], ['.gitignore']);
  const all = storeGit(s.store, ['cat-file', '--batch-all-objects', '--batch']);
  assert.equal(all.includes('IGNORED-CONTENT'), false);
});

test('row excluded: untracked .env, x.pem, id.key — size only, no hash, no content in the store', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-secret');
  const secret = (n: number) => `LAB_CANARY_6_${n}`;
  writeFileSync(join(root, '.env'), `TOKEN=${secret(1)}\n`);
  writeFileSync(join(root, 'x.pem'), `${secret(2)}\n`);
  writeFileSync(join(root, 'id.key'), `${secret(3)}\n`);
  const s = await snap(engine, root);
  for (const p of ['.env', 'x.pem', 'id.key']) {
    const e = s.entry(p)!;
    assert.equal(e.class, 'excluded'); assert.deepEqual(e.reasons, ['secret-pattern']);
    assert.equal(e.sha256, null); assert.equal(e.stored, false); assert.equal(e.size, readFileSync(join(root, p)).length);
  }
  const all = storeGit(s.store, ['cat-file', '--batch-all-objects', '--batch']);
  for (let n = 1; n <= 3; n++) assert.equal(all.includes(secret(n)), false);
});

test('row excluded-but-tracked: a tracked .env.example is not stored and is listed with "git still has this file"', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-ebt');
  writeFileSync(join(root, '.env.example'), 'KEY=placeholder\n');
  git(root, ['add', '.env.example']); git(root, ['commit', '-q', '-m', 'c']);
  const s = await snap(engine, root);
  const e = s.entry('.env.example')!;
  assert.equal(e.class, 'excluded-but-tracked'); assert.equal(e.note, GIT_STILL_HAS_IT); assert.equal(e.stored, false);
  assert.equal(s.tree.has('.env.example'), false);
  const pv = must(await engine.preview({ snapshot: s.r.row.id, target: { kind: 'files', paths: ['.env.example'] } }));
  assert.equal(pv.files[0].action, 'report-only');
});

test('row excluded: .git internals never captured; standing notes in every report', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-gitint');
  writeFileSync(join(root, 'a'), 'a\n');
  git(root, ['add', 'a']); git(root, ['commit', '-q', '-m', 'c']); git(root, ['stash', 'list']);
  const s = await snap(engine, root);
  assert.equal([...s.tree.keys()].some((p) => p === '.git' || p.startsWith('.git/')), false);
  assert.deepEqual(s.report.notes, [...STANDING_NOTES]);
});

test('row excluded: other worktrees and nested repos; files outside the worktree never captured', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-wt');
  writeFileSync(join(root, 'a'), 'a\n');
  git(root, ['add', 'a']); git(root, ['commit', '-q', '-m', 'c']);
  const outside = join(makeTempRoot('row-wt-out'), 'linked');
  git(root, ['worktree', 'add', '-q', outside]);
  writeFileSync(join(outside, 'only-in-linked.txt'), 'x\n');
  git(root, ['worktree', 'add', '-q', join(root, 'inner-wt')]);
  mkdirSync(join(root, 'nested')); git(join(root, 'nested'), ['init', '-q']);
  writeFileSync(join(root, 'nested', 'n.txt'), 'n\n');
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('inner-wt/')?.reasons, ['other-worktree']);
  assert.deepEqual(s.entry('nested/')?.reasons, ['nested-repo']);
  assert.deepEqual([...s.tree.keys()].sort(), ['a']);
  const s2 = await snap(engine, outside);           // the linked worktree gets its own snapshots in the same store
  assert.equal(s2.r.row.repoId, s.r.row.repoId);
  assert.notEqual(s2.r.row.worktree, s.r.row.worktree);
  assert.deepEqual([...s2.tree.keys()].sort(), ['a', 'only-in-linked.txt']);
});

test('row excluded: FIFO (git never lists special files) is not stored; standing note covers it', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-fifo');
  mkfifo(join(root, 'pipe'));
  writeFileSync(join(root, 'f'), 'f\n');
  const s = await snap(engine, root);
  assert.deepEqual([...s.tree.keys()], ['f']);
  assert.ok(s.report.notes.some((n) => n.startsWith('special-files')));
});

test('row partial: > 50 MiB file — hash + size only, "not restorable"', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-large');
  const size = 50 * 1024 * 1024 + 1;
  sparseFile(join(root, 'big.bin'), size);
  const h = createHash('sha256'); const z = Buffer.alloc(1 << 20);
  let left = size; while (left > 0) { const n = Math.min(left, z.length); h.update(z.subarray(0, n)); left -= n; }
  const s = await snap(engine, root);
  const e = s.entry('big.bin')!;
  assert.deepEqual(e.reasons, ['too-large']); assert.equal(e.stored, false); assert.equal(e.size, size);
  assert.equal(e.sha256, h.digest('hex'));
  await restoreRow(engine, s.r.row.id, 'big.bin', 'not-restorable');
});

test('row partial: a file changing during capture is re-captured once, then marked unstable (stored)', async () => {
  const root = initRepo('row-unstable');
  writeFileSync(join(root, 'grow.txt'), 'start\n');
  writeFileSync(join(root, 'once.txt'), 'start\n');
  let onceDone = false;
  let racing = true;
  const { engine } = makeEngine({ afterRead: (rel) => {
    if (rel === 'grow.txt' && racing) appendFileSync(join(root, 'grow.txt'), 'more\n');     // changes on every read
    if (rel === 'once.txt' && !onceDone) { onceDone = true; appendFileSync(join(root, 'once.txt'), 'late\n'); }
  } });
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('grow.txt')?.reasons, ['unstable']);
  assert.equal(s.entry('grow.txt')?.stored, true);
  assert.equal(s.entry('once.txt'), undefined, 're-captured once, then stable');
  assert.ok(s.tree.has('once.txt'));
  const storedContent = storeGit(s.store, ['cat-file', 'blob', s.tree.get('grow.txt')!.split(' ')[1]]);
  racing = false;                                              // the writer stops; restore the stored version
  writeFileSync(join(root, 'grow.txt'), 'replaced\n');
  await restoreRow(engine, s.r.row.id, 'grow.txt', 'restore');
  assert.ok(readFileSync(join(root, 'grow.txt')).equals(storedContent), 'the stored (last read) content comes back');
});

test('row partial: symlink stored as link text and restored as a link', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-link');
  symlinkSync('../somewhere/else', join(root, 'ln'));
  const s = await snap(engine, root);
  assert.equal(s.entry('ln')?.linkText, '../somewhere/else');
  writeFileSync(join(root, 'ln.tmp'), 'x'); renameSync(join(root, 'ln.tmp'), join(root, 'ln'));   // replace link by a file
  await restoreFiles(engine, s.r.row.id, ['ln']);
  assert.equal(readlinkSync(join(root, 'ln')), '../somewhere/else');
});

test('row partial: mode other than 644/755 reported; exec bit only kept', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-mode');
  writeFileSync(join(root, 'secretish.txt'), 'x\n'); chmodSync(join(root, 'secretish.txt'), 0o640);
  writeFileSync(join(root, 'tool'), 'x\n'); chmodSync(join(root, 'tool'), 0o750);
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('secretish.txt')?.reasons, ['mode-not-exec']); assert.equal(s.entry('secretish.txt')?.mode, '640');
  assert.match(s.tree.get('secretish.txt')!, /^100644 /);
  assert.match(s.tree.get('tool')!, /^100755 /);
  writeFileSync(join(root, 'secretish.txt'), 'changed\n');
  await restoreRow(engine, s.r.row.id, 'secretish.txt', 'restore');
  assert.equal(readFileSync(join(root, 'secretish.txt'), 'utf8'), 'x\n');
  assert.equal(lstatSync(join(root, 'secretish.txt')).mode & 0o777, 0o644, 'exec bit only: 640 comes back as 644 (reported)');
});

test('row partial: empty directory reported, not stored', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-empty');
  mkdirSync(join(root, 'e1', 'e2'), { recursive: true });
  writeFileSync(join(root, 'f'), 'f\n');
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('e1/')?.reasons, ['empty-dir']);
  assert.deepEqual([...s.tree.keys()], ['f']);
  await restoreRow(engine, s.r.row.id, 'e1/', 'report-only');
});

test('row partial: xattr, resource fork and ACL reported; content stored; com.apple.provenance ignored', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-xattr');
  for (const f of ['x.txt', 'rf.txt', 'acl.txt', 'plain.txt']) writeFileSync(join(root, f), `${f}\n`);
  setXattr(join(root, 'x.txt'), 'com.example.fake', 'v');
  setXattr(join(root, 'rf.txt'), 'com.apple.ResourceFork', 'fork');
  addAcl(join(root, 'acl.txt'));
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('x.txt')?.reasons, ['xattr']);
  assert.deepEqual(s.entry('rf.txt')?.reasons, ['resource-fork']);
  assert.deepEqual(s.entry('acl.txt')?.reasons, ['acl']);
  assert.equal(s.entry('plain.txt'), undefined);
  for (const f of ['x.txt', 'rf.txt', 'acl.txt']) assert.ok(s.tree.has(f));
  writeFileSync(join(root, 'x.txt'), 'changed\n');
  await restoreRow(engine, s.r.row.id, 'x.txt', 'restore');
  assert.equal(readFileSync(join(root, 'x.txt'), 'utf8'), 'x.txt\n', 'content restored; the attribute is reported, not restored');
});

test('row partial: case-only rename between captures is reported', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-case');
  writeFileSync(join(root, 'readme.txt'), 'r\n');
  await snap(engine, root);
  renameSync(join(root, 'readme.txt'), join(root, 'tmp-name')); renameSync(join(root, 'tmp-name'), join(root, 'README.txt'));
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('README.txt')?.reasons, ['case-only-rename']);
  await restoreRow(engine, s.r.row.id, 'README.txt', 'unchanged');
});

test('row partial: submodule stored as gitlink only', async () => {
  const { engine } = makeEngine();
  const sub = initRepo('row-sub-src');
  writeFileSync(join(sub, 's.txt'), 's\n'); git(sub, ['add', 's.txt']); git(sub, ['commit', '-q', '-m', 's']);
  const root = initRepo('row-sub');
  git(root, ['submodule', 'add', '-q', sub, 'mod']);
  git(root, ['commit', '-q', '-m', 'add sub']);
  const s = await snap(engine, root);
  const head = git(sub, ['rev-parse', 'HEAD']).trim();
  assert.equal(s.tree.get('mod'), `160000 ${head}`);
  assert.deepEqual(s.entry('mod')?.reasons, ['submodule']);
  assert.equal([...s.tree.keys()].some((p) => p.startsWith('mod/')), false);
  await restoreRow(engine, s.r.row.id, 'mod', 'report-only');
});

test('row partial: Git LFS pointer stored as the pointer', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-lfs');
  writeFileSync(join(root, 'asset.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 123\n`);
  const s = await snap(engine, root);
  assert.deepEqual(s.entry('asset.bin')?.reasons, ['lfs-pointer']);
  assert.ok(s.tree.has('asset.bin'));
  writeFileSync(join(root, 'asset.bin'), Buffer.alloc(64, 1));         // the real object replaced the pointer
  await restoreRow(engine, s.r.row.id, 'asset.bin', 'restore');
  assert.match(readFileSync(join(root, 'asset.bin'), 'utf8'), /^version https:\/\/git-lfs/, 'pointer only (reported)');
});

test('row partial: a change made and undone between captures is lost (documented)', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-between');
  writeFileSync(join(root, 'a'), 'v1\n');
  const s1 = await snap(engine, root);
  writeFileSync(join(root, 'a'), 'v2-never-captured\n');
  writeFileSync(join(root, 'a'), 'v1\n');
  const r2 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(r2.unchanged, true);
  assert.equal(r2.row.id, s1.r.row.id);
  assert.ok(s1.report.notes.some((n) => n.startsWith('between-captures')));
});

test('row partial: a change with no pre-edit clone is "as of this capture only"', async () => {
  const { engine } = makeEngine();
  const root = initRepo('row-noclone');
  writeFileSync(join(root, 'agent.ts'), 'a1\n'); writeFileSync(join(root, 'shell.ts'), 's1\n'); writeFileSync(join(root, 'same.ts'), 'x\n');
  await snap(engine, root, { clonedPaths: [] });
  writeFileSync(join(root, 'agent.ts'), 'a2\n'); writeFileSync(join(root, 'shell.ts'), 's2\n');
  const s = await snap(engine, root, { clonedPaths: [join(root, 'agent.ts')] });
  assert.deepEqual(s.entry('shell.ts')?.reasons, ['no-pre-edit-clone']);
  assert.equal(s.entry('agent.ts'), undefined);
  assert.equal(s.entry('same.ts'), undefined);
});
```

**File: `packages/daemon/test/snapshots/random-trees.test.ts`**

```ts
// packages/daemon/test/snapshots/random-trees.test.ts — master plan 6.1 + 6.6: for random trees, the captured tree equals
// the expected protected set (plus symlinks as link text), every excluded/partial path is in the report, no secret byte
// is in any store object, and a restore to a new directory is exact for protected files.
// Default 25 seeds; AIHUB_LONG=1 runs 500 seeds with files up to 2 MiB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomTree } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { treeMap } from '../../src/snapshots/capture.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { makeEngine, must, trig } from './helpers.ts';

const LONG = process.env.AIHUB_LONG === '1';
const SEEDS = LONG ? 500 : 25;
const MAX_BYTES = LONG ? 2 * 1024 * 1024 : 65536;

const coveredBy = (path: string, entries: { path: string }[]) =>
  entries.some((e) => e.path === path || (e.path.endsWith('/') && path.startsWith(e.path)));

test(`random trees: captured == protected set, report complete, no secret bytes stored, exact restore (${SEEDS} seeds)`, { timeout: 30 * 60_000 }, async () => {
  const { engine } = makeEngine();
  let restoredExact = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const exp = randomTree(seed, { maxBytes: MAX_BYTES });
    const r = must(await engine.capture({ trigger: trig(exp.root), pin: null, deadlineMs: null }));
    const store = engine.storeDir(r.row.repoId);
    const tree = treeMap(store, r.row.commit);
    const want = new Map<string, string>();
    for (const [p, f] of exp.protected) want.set(p, `${f.exec ? '100755' : '100644'} ${f.sha1}`);
    for (const [p] of exp.symlinks) want.set(p, tree.get(p) ?? 'missing-link');
    assert.deepEqual([...tree.keys()].sort(), [...want.keys()].sort(), `seed ${seed}: stored paths`);
    for (const [p, v] of want) assert.equal(tree.get(p), v, `seed ${seed}: ${p}`);
    const report = (await engine.report(r.row.id))!;
    for (const p of exp.ignored) assert.ok(coveredBy(p, report.entries.filter((e) => e.reasons.includes('gitignored'))), `seed ${seed}: ignored ${p} reported`);
    for (const [p, s] of exp.secrets) {
      const e = report.entries.find((x) => x.path === p);
      assert.ok(e, `seed ${seed}: secret ${p} reported`);
      assert.equal(e!.class, s.tracked ? 'excluded-but-tracked' : 'excluded');
      assert.equal(e!.sha256, null); assert.equal(e!.stored, false); assert.equal(e!.size, s.content.length);
    }
    for (const [p, t] of exp.symlinks) assert.equal(report.entries.find((e) => e.path === p)?.linkText, t, `seed ${seed}: link ${p}`);
    for (const d of exp.emptyDirs) assert.ok(report.entries.some((e) => e.path === d && e.reasons.includes('empty-dir')), `seed ${seed}: empty ${d}`);
    if (exp.secrets.size > 0) {
      const all = storeGit(store, ['cat-file', '--batch-all-objects', '--batch']);
      for (const [p, s] of exp.secrets) assert.equal(all.includes(s.content), false, `seed ${seed}: secret ${p} content in store`);
    }
    // exact restore of protected files into a new directory
    const target = join(makeTempRoot(`restore${seed}`), 'out');
    const pv = must(await engine.preview({ snapshot: r.row.id, target: { kind: 'new-worktree', path: target } }));
    must(await engine.restore({ previewToken: pv.token }));
    for (const [p, f] of exp.protected) {
      const abs = join(target, p);
      assert.ok(readFileSync(abs).equals(f.content), `seed ${seed}: restored ${p}`);
      assert.equal((lstatSync(abs).mode & 0o100) !== 0, f.exec, `seed ${seed}: exec bit ${p}`);
    }
    for (const [p, t] of exp.symlinks) assert.equal(readlinkSync(join(target, p)), t);
    restoredExact++;
  }
  assert.equal(restoredExact, SEEDS);
});
```

- [ ] **Step 1:** write the three files. **Mutation check:** in `capture.ts` change `if (ctx.secret(c.rel, abs))` to
  `if (false)` → 2 row tests fail (secret stored) — verified; the random-tree test fails too. Restore the line.
- [ ] **Step 2:** `node --test packages/daemon/test/snapshots/coverage-rows.test.ts` → `ℹ pass 19`.
- [ ] **Step 3:** `node --test packages/daemon/test/snapshots/random-trees.test.ts` → `ℹ pass 1` (25 seeds).
- [ ] **Step 4 (acceptance, background, > 2 min):** `AIHUB_LONG=1 node --test packages/daemon/test/snapshots/random-trees.test.ts`
  → `✔ random trees … (500 seeds)`.
- [ ] **Step 5: Commit:** `test(daemon): M6 §5.1 row tests and 500 random-tree capture/restore`.

Rows covered (spec §5.1 → test): tracked/untracked protected, exec bit; gitignored + `node_modules/`; untracked
`.env`/`x.pem`/`id.key` (size only, content absent from every store object); tracked `.env.example`
(excluded-but-tracked + note); `.git` internals (standing note); other worktree (in-tree → `other-worktree`, outside →
never listed), nested repo; FIFO (standing note); > 50 MiB sparse (sha256 + size, `not-restorable`); unstable
(re-captured once, then reported); symlink (link text, restored as link); mode 640 (`mode-not-exec`); empty dir; xattr,
resource fork, ACL; case-only rename; submodule (gitlink only); LFS pointer; change undone between captures (lost,
standing note); change without a pre-edit clone (`no-pre-edit-clone`). ACL and resource-fork builders need no elevated
permission, so they are fixture-tested (fixtures plan §6.2 allowed "reported, not fixture-tested" otherwise).

---

## Task 6.5: Triggers, scheduler and the `snapshots` component (master plan 6.2)

**Files:** create `packages/daemon/src/snapshots/{triggers,scheduler,service}.ts`,
`packages/daemon/test/snapshots/{triggers,scheduler,service}.test.ts`.

- [ ] **Step 1: Write the failing tests.**

**File: `packages/daemon/test/snapshots/triggers.test.ts`**

```ts
// packages/daemon/test/snapshots/triggers.test.ts — master plan 6.2 trigger matrix: M2 spool events (m2-formats §1,
// no command text) × tool classes → trigger kinds and pins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { worktreeId } from '../../../core/src/ids.ts';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { parseSpoolPayload, toolClass, triggersFromSpool, worktreeRootOf } from '../../src/snapshots/triggers.ts';
import type { SpoolEventView } from '../../src/snapshots/triggers.ts';

const WT = 'a'.repeat(64);
const ev = (o: Partial<SpoolEventView>): SpoolEventView => ({ id: 'e'.repeat(64), at: 1_700_000_000_000, app: 'claude',
  session: { app: 'claude', sessionId: 's-1' }, event: 'PreToolUse', worktree: WT, cwd: '/Users/fake/dev/lab-repo', tool: null,
  decision: 'allow', paths: [], clone: null, flags: [], ...o });

test('tool classes', () => {
  for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']) assert.equal(toolClass(t), 'edit');
  for (const t of ['Bash', 'shell', 'exec_command']) assert.equal(toolClass(t), 'shell');
  for (const t of ['Read', 'Grep', 'Glob', 'mcp__aihub__takeover_task', null]) assert.equal(toolClass(t), 'none');
});

test('trigger matrix: event × tool class × decision', () => {
  const kinds = (e: SpoolEventView) => triggersFromSpool(e, '/w').map((p) => p.trigger.kind);
  const cases: [Partial<SpoolEventView>, string[]][] = [
    [{ event: 'SessionStart' }, ['session-start']],
    [{ event: 'SessionEnd' }, ['session-end']],
    [{ event: 'Stop' }, ['turn-end']],
    [{ event: 'PreToolUse', tool: 'Edit', clone: 'clones/k/01ARZ3NDEKTSV4RRFFQ69G5FAV', paths: ['/w/a.ts'] }, ['pre-agent-edit']],
    [{ event: 'PostToolUse', tool: 'Edit' }, ['post-agent-edit']],
    [{ event: 'PostToolUse', tool: 'apply_patch', app: 'codex', session: { app: 'codex', sessionId: 'c' } }, ['post-agent-edit']],
    [{ event: 'PreToolUse', tool: 'Bash' }, ['pre-shell']],
    [{ event: 'PostToolUse', tool: 'Bash' }, ['post-shell']],
    [{ event: 'PreToolUse', tool: 'Read' }, []],
    [{ event: 'PostToolUse', tool: 'mcp__x__y' }, []],
    [{ event: 'UserPromptSubmit' }, []],
    [{ event: 'PreToolUse', tool: 'Edit', decision: 'deny' }, []],
    [{ event: 'PostToolUse', tool: 'Edit', worktree: null }, []],
  ];
  for (const [o, want] of cases) assert.deepEqual(kinds(ev(o)), want, JSON.stringify(o));
});

test('risky flag pins the pre-shell capture; secret path refs never reach a trigger', () => {
  const [p] = triggersFromSpool(ev({ tool: 'Bash', flags: ['risky:git-reset-hard', 'tainted'] }), '/w');
  assert.deepEqual(p.pin, { reason: 'pre-risky-command', task: null });
  const [q] = triggersFromSpool(ev({ tool: 'Write', clone: 'clones/k/u', paths: ['/w/a.ts', `secret:${'f'.repeat(64)}`] }), '/w');
  assert.deepEqual(q.trigger.paths, ['/w/a.ts']);
  assert.deepEqual(q.clonePaths, ['/w/a.ts']);
  assert.equal(q.trigger.cloneRef, 'clones/k/u');
  assert.deepEqual(q.trigger.session, { app: 'claude', sessionId: 's-1' });
});

test('worktreeRootOf: canonical root whose sha256 equals the event worktree; anything else null', () => {
  const root = realpathSync.native(initRepo('wtroot'));
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  assert.equal(worktreeRootOf(join(root, 'src', 'deep'), worktreeId(root)), root);
  assert.equal(worktreeRootOf(join(root, 'src'), 'b'.repeat(64)), null, 'id mismatch');
  assert.equal(worktreeRootOf('relative/dir', worktreeId(root)), null);
  assert.equal(worktreeRootOf(join(root, 'missing'), worktreeId(root)), null);
  const link = join(makeTempRoot('wtlink'), 'ln');
  symlinkSync(join(root, 'src'), link);
  assert.equal(worktreeRootOf(link, worktreeId(root)), root, 'symlinked cwd resolves to the real root');
});

test('parseSpoolPayload: the M2 example record parses; malformed payloads are null', () => {
  const line = '{"v":1,"id":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","at":1700000000123,"app":"claude","session":{"app":"claude","sessionId":"s-1","transcriptPath":"/Users/fake/transcripts/s-1.jsonl"},"event":"PreToolUse","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","cwd":"/Users/fake/dev/lab-repo","tool":"Edit","shape":["tool_input.file_path:string","tool_name:string"],"decision":"allow","reason":null,"paths":["/Users/fake/dev/lab-repo/src/ünïcode \\"q\\".ts"],"clone":"clones/0a0884c0cc0310db286cf608e2dcdd0a163123104f1978dda0e6cd7e390efdd3/01ARZ3NDEKTSV4RRFFQ69G5FAV","flags":["stale-stat-only"],"hook":{"pid":4242,"durMs":7}}';
  const e = parseSpoolPayload(line)!;
  assert.equal(e.tool, 'Edit'); assert.equal(e.paths[0], '/Users/fake/dev/lab-repo/src/ünïcode "q".ts');
  assert.equal(parseSpoolPayload('{"v":2}'), null);
  assert.equal(parseSpoolPayload('not json'), null);
  assert.equal(parseSpoolPayload(line.replace('"paths":[', '"paths":[1,')), null);
});
```

**File: `packages/daemon/test/snapshots/scheduler.test.ts`**

```ts
// packages/daemon/test/snapshots/scheduler.test.ts — one capture at a time per worktree, coalescing, pins unioned,
// FS debounce (2 s, ≤ 10 s late), periodic captures only for recently active worktrees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../../src/snapshots/scheduler.ts';
import type { TriggerInput } from '../../../core/src/contracts/snapshot.ts';

const t = (kind: TriggerInput['kind'], at: number, path = '/w'): TriggerInput =>
  ({ kind, at, worktree: 'a'.repeat(64), worktreePath: path, session: null, spoolEventId: null, paths: [], cloneRef: null });

function fakeEngine() {
  const calls: { kind: string; pin: string | null; cloned: string[] }[] = [];
  const gates: (() => void)[] = [];
  return {
    calls, release: () => gates.shift()?.(),
    engine: { capture: (req: { trigger: TriggerInput; pin: { reason: string } | null; clonedPaths?: string[] }) => {
      calls.push({ kind: req.trigger.kind, pin: req.pin?.reason ?? null, cloned: req.clonedPaths ?? [] });
      return new Promise((res) => gates.push(() => res({ ok: true, value: { unchanged: false } })));
    } },
  };
}
const flush = () => new Promise((r) => setImmediate(r));

test('scheduler: captures during a running capture coalesce into one follow-up; extra pins are applied', async () => {
  const f = fakeEngine();
  const s = createScheduler({ engine: f.engine as never });
  const a = s.submit(t('post-agent-edit', 1));
  const b = s.submit(t('post-shell', 2), { reason: 'pre-risky-command', task: null });
  const c = s.submit(t('turn-end', 3), { reason: 'handoff', task: 'T' });
  await flush();
  assert.equal(f.calls.length, 1);
  f.release(); await a; await flush();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1], { kind: 'turn-end', pin: 'pre-risky-command', cloned: [] });
  f.release(); await flush();
  assert.deepEqual(f.calls[2].pin, 'handoff', 'second pin applied by a follow-up capture (unchanged → pin lands on the row)');
  f.release(); await Promise.all([b, c]);
  assert.equal(s.stats().coalesced, 2);
});

test('scheduler: clone paths are passed to the next capture and cleared after success', async () => {
  const f = fakeEngine();
  const s = createScheduler({ engine: f.engine as never });
  s.noteClone(t('pre-agent-edit', 1), ['/w/a.ts']);
  const p = s.submit(t('post-agent-edit', 2));
  await flush(); f.release(); await p;
  const q = s.submit(t('post-shell', 3));
  await flush(); f.release(); await q;
  assert.deepEqual(f.calls.map((c) => c.cloned), [['/w/a.ts'], []]);
});

test('scheduler: FS changes debounce 2 s and never wait more than 10 s', async () => {
  let clock = 0;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let next = 1;
  const f = fakeEngine();
  const s = createScheduler({ engine: f.engine as never, now: () => clock,
    setTimer: (fn, ms) => { const id = next++; timers.push({ at: clock + ms, fn, id }); return id; },
    clearTimer: (h) => { const i = timers.findIndex((x) => x.id === h); if (i >= 0) timers.splice(i, 1); } });
  const advance = (ms: number) => { clock += ms; for (const x of [...timers].sort((a, b) => a.at - b.at)) if (x.at <= clock) { timers.splice(timers.indexOf(x), 1); x.fn(); } };
  for (let i = 0; i < 9; i++) { s.notifyFsChange(t('fsevents-debounce', clock)); advance(1500); }   // a change every 1.5 s
  assert.equal(f.calls.length, 1, 'fired by the 10 s cap even though changes kept coming');
  assert.equal(f.calls[0].kind, 'fsevents-debounce');
  f.release(); await flush();
  s.notifyFsChange(t('fsevents-debounce', clock)); advance(1999);
  assert.equal(f.calls.length, 1);
  advance(1);
  assert.equal(f.calls.length, 2, 'quiet 2 s → fires');
});

test('scheduler: periodic tick captures only worktrees active in the last 30 min, and does not keep itself alive', async () => {
  let clock = 0;
  const f = fakeEngine();
  const s = createScheduler({ engine: f.engine as never, now: () => clock });
  const p = s.submit(t('session-start', 0, '/active')); await flush(); f.release(); await p;
  clock = 10 * 60_000;
  const ticks = s.tick(); await flush();
  assert.equal(ticks.length, 1); assert.equal(f.calls.at(-1)!.kind, 'periodic-dirty');
  f.release(); await Promise.all(ticks);
  clock = 31 * 60_000;
  assert.equal(s.tick().length, 0, 'inactive for > 30 min (the periodic capture itself is not activity)');
});
```

**File: `packages/daemon/test/snapshots/service.test.ts`**

```ts
// packages/daemon/test/snapshots/service.test.ts — the `snapshots` component on the M3 schema: follows `events` by seq
// (offset in ingest_offsets), maps spool events to captures, serves the M6 RPC methods through M3's handleLine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { worktreeId } from '../../../core/src/ids.ts';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { handleLine } from '../../src/rpc.ts';
import { EVENTS_OFFSET_SOURCE, SNAPSHOT_SOCKET_METHODS, createSnapshotService } from '../../src/snapshots/service.ts';
import type { SnapshotCaller } from '../../src/snapshots/service.ts';
import { repoInfo } from '../../src/snapshots/store.ts';
import { makeEngine } from './helpers.ts';

function insertEvent(db: import('node:sqlite').DatabaseSync, n: number, o: Record<string, unknown>) {
  const payload = { v: 1, id: String(n).padStart(64, '0'), at: 1_700_000_000_000 + n, app: 'claude',
    session: { app: 'claude', sessionId: 's-1', transcriptPath: null }, event: 'PostToolUse', worktree: null, cwd: '/', tool: 'Edit',
    shape: [], decision: 'allow', reason: null, paths: [], clone: null, flags: [], hook: { pid: 1, durMs: 1 }, ...o };
  db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(payload.id, payload.at, 'claude', 's-1', payload.event as string, payload.worktree as string | null,
    payload.tool as string | null, JSON.stringify(payload), 'spool:events.ndjson', n * 100, payload.at);
}
const settle = async (svc: ReturnType<typeof createSnapshotService>) => {
  for (let i = 0; i < 200 && svc.scheduler.stats().captures < svc.scheduler.stats().submitted - svc.scheduler.stats().coalesced; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
};

test('service: spool events → captures; offset advances; skipped events counted; nothing re-read', async () => {
  const { engine } = makeEngine();
  const db = engine.catalog.db;
  const root = realpathSync.native(initRepo('svc'));
  writeFileSync(join(root, 'a.ts'), 'x\n');
  const wt = worktreeId(root);
  insertEvent(db, 1, { event: 'SessionStart', tool: null, worktree: wt, cwd: root });
  insertEvent(db, 2, { event: 'PreToolUse', tool: 'Edit', worktree: wt, cwd: root, paths: [join(root, 'a.ts')], clone: 'clones/k/u' });
  insertEvent(db, 3, { event: 'PostToolUse', tool: 'Edit', worktree: wt, cwd: root });
  insertEvent(db, 4, { event: 'PostToolUse', tool: 'Edit', worktree: 'b'.repeat(64), cwd: root });     // id mismatch → skipped
  insertEvent(db, 5, { event: 'PreToolUse', tool: 'Read', worktree: wt, cwd: root });
  const svc = createSnapshotService({ engine, db });
  assert.deepEqual(svc.pollOnce(), { events: 5, triggers: 3, skipped: 1 });
  await settle(svc);
  const row = db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(EVENTS_OFFSET_SOURCE) as { offset: number };
  assert.equal(row.offset, 5);
  assert.deepEqual(svc.pollOnce(), { events: 0, triggers: 0, skipped: 0 });
  const kinds = engine.list({ worktree: wt }).map((r) => r.trigger);
  assert.ok(kinds.includes('session-start'));
  assert.equal(engine.list({ worktree: wt }).length, 1, 'post-edit capture of an unchanged tree adds no row');
});

// m10-functions v5 §5a: M10's wrapComponentMethod calls every method as (params, ctx, caller). These tests play the
// wrapper: `ctx` is the m3 v6 context, `caller` the identity/project M10 derives from it.
const CTX = Object.freeze({ peer: null, connectionId: 1 });
const agent = (project: string | null, sessionId: string | null = 's-bound'): SnapshotCaller =>
  ({ identity: { app: 'codex', proven: true, sessionId }, callerProject: project });
const unproven = (project: string | null): SnapshotCaller => ({ identity: { app: 'unknown-agent', proven: false, sessionId: null }, callerProject: project });
async function codeOf(p: unknown | Promise<unknown>): Promise<string | null> {
  try { await p; return null; } catch (e) { return (e as { code?: string }).code ?? 'thrown'; }
}

test('socket surface = m10-functions v5 §5a: list, report, capture, sync are always registered; nothing else', () => {
  const { engine } = makeEngine();
  const svc = createSnapshotService({ engine, db: engine.catalog.db });
  assert.deepEqual(Object.keys(svc.rpc).sort(), [...SNAPSHOT_SOCKET_METHODS].sort());
  for (const name of Object.keys(svc.rpc)) assert.match(name, /^snapshots\.[a-z][a-zA-Z0-9-]*$/, name);
});

async function twoProjects() {
  const { engine } = makeEngine();
  const db = engine.catalog.db;
  const svc = createSnapshotService({ engine, db });
  const mine = realpathSync.native(initRepo('svc-mine'));
  const other = realpathSync.native(initRepo('svc-other'));
  for (const [n, r] of [[1, mine], [2, other]] as const) {
    writeFileSync(join(r, 'a.txt'), `${r}\n`);
    insertEvent(db, n, { event: 'SessionStart', tool: null, worktree: worktreeId(r), cwd: r });
  }
  const pm = repoInfo(mine).repoId; const po = repoInfo(other).repoId;
  const own = await svc.rpc['snapshots.capture']({ worktreePath: mine }, CTX, agent(pm)) as { snapshot: string };
  const foreign = await svc.rpc['snapshots.capture']({ worktreePath: other }, CTX, agent(po)) as { snapshot: string };
  return { engine, svc, mine, other, pm, po, own: own.snapshot, foreign: foreign.snapshot };
}

test('snapshots.list (agent-read): only the caller project\'s rows; another project\'s repoId → not-found; no caller → not-found', async () => {
  const { svc, mine, pm, po, own } = await twoProjects();
  const rows = await svc.rpc['snapshots.list']({}, CTX, agent(pm)) as { id: string; repoId: string; worktreePath: string }[];
  assert.deepEqual(rows.map((r) => r.id), [own]);
  assert.ok(rows.every((r) => r.repoId === pm && r.worktreePath === mine), 'no foreign repo or path in the result');
  assert.ok(!JSON.stringify(rows).includes('svc-other'), 'no foreign path anywhere in the result');
  assert.equal(await codeOf(svc.rpc['snapshots.list']({ repoId: po }, CTX, agent(pm))), 'not-found');
  assert.equal(await codeOf(svc.rpc['snapshots.list']({}, CTX, agent(null))), 'not-found', 'no caller project');
  assert.equal(await codeOf(svc.rpc['snapshots.list']({}, CTX)), 'not-found', 'unwrapped call fails closed');
  assert.equal(JSON.parse(await handleLine(JSON.stringify({ v: 1, id: 1, method: 'snapshots.list', params: {} }), svc.rpc as never)).error.code,
    'not-found', 'through M3 handleLine without the wrapper');
});

test('snapshots.report (agent-read): own snapshot → report; another project\'s id → not-found (no existence oracle)', async () => {
  const { svc, pm, own, foreign } = await twoProjects();
  const rep = await svc.rpc['snapshots.report']({ id: own }, CTX, agent(pm)) as { v: number; snapshot: string };
  assert.equal(rep.snapshot, own);
  assert.equal(await codeOf(svc.rpc['snapshots.report']({ id: foreign }, CTX, agent(pm))), 'not-found');
  assert.equal(await codeOf(svc.rpc['snapshots.report']({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }, CTX, agent(pm))), 'not-found');
});

test('snapshots.capture (agent-write): proven caller only; own project and seen worktrees only; attributed to the derived identity, never the claim; never pins', async () => {
  const { engine, svc, mine, other, pm, po } = await twoProjects();
  const stranger = realpathSync.native(initRepo('svc-stranger'));     // a repo no agent session has used
  writeFileSync(join(mine, 'b.txt'), 'b\n');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: mine }, CTX, unproven(pm))), 'policy-denied');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: mine }, CTX)), 'policy-denied', 'unwrapped call fails closed');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: other }, CTX, agent(pm))), 'not-found', 'another project');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: stranger }, CTX, agent(repoInfo(stranger).repoId))), 'not-found', 'never seen');
  assert.equal(await codeOf(svc.rpc['snapshots.capture']({ worktreePath: mine, worktreeId: 'b'.repeat(64) }, CTX, agent(pm))), 'not-found');
  const r = await svc.rpc['snapshots.capture']({ worktreePath: mine, session: { app: 'claude', sessionId: 'claimed' },
    pin: { reason: 'user', task: null } }, CTX, agent(pm, 's-bound')) as { snapshot: string; unchanged: boolean };
  assert.deepEqual(Object.keys(r).sort(), ['snapshot', 'unchanged']);
  const row = engine.catalog.get(r.snapshot)!;
  assert.deepEqual(row.session, { app: 'codex', sessionId: 's-bound' }, 'derived caller, not the claimed session');
  assert.equal(row.detail, 'by:codex');
  assert.deepEqual(row.pins, [], 'pin parameter ignored');
  assert.equal(engine.list({ repoId: po }).length, 1, 'other project untouched');
});

test('snapshots.sync (hub-internal): registered, refused policy-denied: not-enabled for every caller until the switch', async () => {
  const { engine, mine, pm } = await twoProjects();
  const off = createSnapshotService({ engine, db: engine.catalog.db });
  const params = { worktreePath: mine, worktreeId: worktreeId(mine), class: 'git-reset-hard' };
  for (const c of [agent(pm), unproven(pm), undefined]) {
    try { await off.rpc['snapshots.sync'](params, CTX, c); assert.fail('must refuse'); }
    catch (e) { assert.deepEqual([(e as { code: string }).code, (e as Error).message], ['policy-denied', 'not-enabled']); }
  }
  const res = JSON.parse(await handleLine(JSON.stringify({ v: 1, id: 1, method: 'snapshots.sync', params }), off.rpc as never));
  assert.equal(res.error.code, 'policy-denied', 'through M3 handleLine too');
  assert.equal(engine.list().filter((r) => r.trigger === 'risky-sync').length, 0);
});

test('snapshots.sync after the switch (riskySync): proven caller in its project; bound session; class recorded; quota and daily cap', async () => {
  let bytes = 0;
  const { engine } = makeEngine({ quotaRepoBytes: 1_000_000, quotaTotalBytes: 4_000_000, bytesOf: () => bytes });
  const db = engine.catalog.db;
  const svc = createSnapshotService({ engine, db, riskySync: true, syncPinsPerDay: 2 });
  const root = realpathSync.native(initRepo('svc-sync'));
  insertEvent(db, 1, { event: 'SessionStart', tool: null, worktree: worktreeId(root), cwd: root });
  const pm = repoInfo(root).repoId;
  const params = (n: number) => { writeFileSync(join(root, 'a.txt'), `v${n}\n`); return { worktreePath: root, worktreeId: worktreeId(root),
    session: { app: 'claude', sessionId: 'claimed' }, class: 'git-reset-hard' }; };
  assert.equal(await codeOf(svc.rpc['snapshots.sync'](params(0), CTX, unproven(pm))), 'policy-denied');
  const r1 = await svc.rpc['snapshots.sync'](params(1), CTX, agent(pm, 's-9')) as { snapshot: string };
  const row = engine.catalog.get(r1.snapshot)!;
  assert.deepEqual(row.session, { app: 'codex', sessionId: 's-9' });
  assert.equal(row.detail, 'risky:git-reset-hard');
  assert.deepEqual(row.pins.map((p) => p.reason), ['pre-risky-command']);
  assert.equal(await codeOf(svc.rpc['snapshots.sync']({ ...params(2), class: 'Bad Class' }, CTX, agent(pm))), 'bad-request');
  await svc.rpc['snapshots.sync'](params(3), CTX, agent(pm));
  assert.equal(await codeOf(svc.rpc['snapshots.sync'](params(4), CTX, agent(pm))), 'quota', 'daily cap of 2');
  const svc2 = createSnapshotService({ engine, db, riskySync: true, syncPinsPerDay: 100 });
  bytes = 1_000_000; engine.refreshUsage();
  assert.equal(await codeOf(svc2.rpc['snapshots.sync'](params(5), CTX, agent(pm))), 'quota', 'at 100 % quota');
});
```

- [ ] **Step 2: Run — expect failure** (missing modules).
- [ ] **Step 3: Implement.**

**File: `packages/daemon/src/snapshots/triggers.ts`**

```ts
// packages/daemon/src/snapshots/triggers.ts — map M2 spool events (m2-formats §1) to capture triggers (contract §7).
// The spool has no command text, so the edit/shell class comes from the tool name.
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PinInput, TriggerInput, TriggerKind } from '../../../core/src/contracts/snapshot.ts';

export interface SpoolEventView {
  id: string; at: number; app: 'claude' | 'codex' | 'cursor'; session: { app: string; sessionId: string };
  event: string; worktree: string | null; cwd: string; tool: string | null; decision: string;
  paths: string[]; clone: string | null; flags: string[];
}

export const EDIT_TOOLS: readonly string[] = Object.freeze(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'edit_file', 'write', 'search_replace']);
export const SHELL_TOOLS: readonly string[] = Object.freeze(['Bash', 'shell', 'local_shell', 'exec_command', 'run_terminal_cmd']);

export function toolClass(tool: string | null): 'edit' | 'shell' | 'none' {
  if (tool === null) return 'none';
  if (EDIT_TOOLS.includes(tool)) return 'edit';
  if (SHELL_TOOLS.includes(tool)) return 'shell';
  return 'none';
}

export interface PlannedTrigger { trigger: TriggerInput; pin: PinInput | null; clonePaths: string[] }

/** Pure mapping. `worktreePath` is the canonical root whose id equals `e.worktree` (see `worktreeRootOf`). */
export function triggersFromSpool(e: SpoolEventView, worktreePath: string): PlannedTrigger[] {
  if (e.worktree === null || e.decision === 'deny') return [];
  const cls = toolClass(e.tool);
  const ev = e.event;
  let kind: TriggerKind | null = null;
  let pin: PinInput | null = null;
  let clonePaths: string[] = [];
  if (ev === 'SessionStart' || ev === 'sessionStart') kind = 'session-start';
  else if (ev === 'SessionEnd' || ev === 'sessionEnd') kind = 'session-end';
  else if (ev === 'Stop' || ev === 'stop') kind = 'turn-end';
  else if (ev === 'PreToolUse' || ev === 'preToolUse') {
    if (cls === 'edit') { kind = 'pre-agent-edit'; if (e.clone !== null) clonePaths = e.paths.filter((p) => !p.startsWith('secret:')); }
    else if (cls === 'shell') {
      kind = 'pre-shell';
      if (e.flags.some((f) => f.startsWith('risky:'))) pin = { reason: 'pre-risky-command', task: null };
    }
  } else if (ev === 'PostToolUse' || ev === 'postToolUse') {
    if (cls === 'edit') kind = 'post-agent-edit';
    else if (cls === 'shell') kind = 'post-shell';
  }
  if (kind === null) return [];
  const app = e.session.app as 'claude' | 'codex' | 'cursor';
  return [{
    trigger: { kind, at: e.at, worktree: e.worktree, worktreePath, session: { app, sessionId: e.session.sessionId },
      spoolEventId: e.id, paths: e.paths.filter((p) => !p.startsWith('secret:')), cloneRef: e.clone },
    pin, clonePaths,
  }];
}

/** Canonical worktree root for a spool event: realpath(cwd), nearest ancestor holding `.git`, and its sha256 must equal
 *  the event's worktree id (M2 rule). Anything else → null (the event is skipped and counted). */
export function worktreeRootOf(cwd: string, worktreeId: string | null): string | null {
  if (worktreeId === null || !cwd.startsWith('/')) return null;
  let d: string;
  try { d = realpathSync.native(cwd); } catch { return null; }
  for (;;) {
    if (existsSync(join(d, '.git'))) {
      return createHash('sha256').update(d, 'utf8').digest('hex') === worktreeId ? d : null;
    }
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** Parse the M3 `events.payload` (allow-listed spool projection) into a view; null if a needed field is malformed. */
export function parseSpoolPayload(json: string): SpoolEventView | null {
  let x: Record<string, unknown>;
  try { x = JSON.parse(json) as Record<string, unknown>; } catch { return null; }
  if (typeof x !== 'object' || x === null || x.v !== 1) return null;
  const s = x.session as Record<string, unknown> | undefined;
  const strs = (v: unknown) => Array.isArray(v) && v.every((y) => typeof y === 'string');
  if (typeof x.id !== 'string' || typeof x.at !== 'number' || typeof x.event !== 'string' || typeof x.cwd !== 'string') return null;
  if (!s || typeof s.app !== 'string' || typeof s.sessionId !== 'string') return null;
  if (!(x.worktree === null || typeof x.worktree === 'string') || !(x.tool === null || typeof x.tool === 'string')) return null;
  if (typeof x.decision !== 'string' || !strs(x.paths) || !strs(x.flags) || !(x.clone === null || typeof x.clone === 'string')) return null;
  return { id: x.id, at: x.at, app: x.app as SpoolEventView['app'], session: { app: s.app, sessionId: s.sessionId }, event: x.event,
    worktree: x.worktree as string | null, cwd: x.cwd, tool: x.tool as string | null, decision: x.decision,
    paths: x.paths as string[], clone: x.clone as string | null, flags: x.flags as string[] };
}
```

**File: `packages/daemon/src/snapshots/scheduler.ts`**

```ts
// packages/daemon/src/snapshots/scheduler.ts — when to capture (master plan 6.2): one capture at a time per worktree;
// triggers that arrive during a capture coalesce into one follow-up (pins unioned); FS changes debounce 2 s (≤ 10 s
// late); every 60 s a capture for worktrees active in the last 30 min (identical trees are not recorded).
import type { PinInput, Result, TriggerInput } from '../../../core/src/contracts/snapshot.ts';
import type { CaptureError, CaptureResult, SnapshotEngine } from './engine.ts';

export interface SchedulerOptions {
  engine: Pick<SnapshotEngine, 'capture'>;
  now?: () => number;
  debounceMs?: number;        // 2000
  maxDebounceMs?: number;     // 10000
  activityWindowMs?: number;  // 30 min
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}
type Outcome = Result<CaptureResult, CaptureError>;
interface Waiter { resolve: (r: Outcome) => void }
interface Pending { trigger: TriggerInput; pins: PinInput[]; waiters: Waiter[] }
interface WtState { running: boolean; next: Pending | null; cloned: Set<string>; lastActivity: number; worktree: string;
  debounce: { handle: unknown; first: number } | null }

export function createScheduler(o: SchedulerOptions) {
  const now = o.now ?? Date.now;
  const setT = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const debounceMs = o.debounceMs ?? 2000;
  const maxDebounceMs = o.maxDebounceMs ?? 10_000;
  const windowMs = o.activityWindowMs ?? 30 * 60_000;
  const wts = new Map<string, WtState>();
  const stats = { submitted: 0, coalesced: 0, captures: 0, failures: 0, unchanged: 0 };

  const state = (t: TriggerInput): WtState => {
    let s = wts.get(t.worktreePath);
    if (!s) { s = { running: false, next: null, cloned: new Set(), lastActivity: 0, worktree: t.worktree, debounce: null }; wts.set(t.worktreePath, s); }
    return s;
  };

  async function run(s: WtState, p: Pending): Promise<void> {
    s.running = true;
    const pin = p.pins[0] ?? null;
    const cloned = [...s.cloned];
    let r: Outcome;
    try { r = await o.engine.capture({ trigger: p.trigger, pin, deadlineMs: null, clonedPaths: cloned }); }
    catch (e) { r = { ok: false, error: 'git-failed', detail: (e as Error).message }; }
    stats.captures++;
    if (r.ok) {
      if (r.value.unchanged) stats.unchanged++;
      for (const c of cloned) s.cloned.delete(c);
      for (const extra of p.pins.slice(1)) await o.engine.capture({ trigger: p.trigger, pin: extra, deadlineMs: null });   // unchanged → pin lands on the row
    } else stats.failures++;
    for (const w of p.waiters) w.resolve(r);
    s.running = false;
    if (s.next) { const n = s.next; s.next = null; void run(s, n); }
  }

  function submit(trigger: TriggerInput, pin: PinInput | null = null): Promise<Outcome> {
    stats.submitted++;
    const s = state(trigger);
    if (trigger.kind !== 'periodic-dirty') s.lastActivity = Math.max(s.lastActivity, trigger.at);
    return new Promise<Outcome>((resolve) => {
      if (s.running) {
        stats.coalesced++;
        if (!s.next) s.next = { trigger, pins: [], waiters: [] };
        s.next.trigger = trigger;
        if (pin && !s.next.pins.some((x) => x.reason === pin.reason && x.task === pin.task)) s.next.pins.push(pin);
        s.next.waiters.push({ resolve });
        return;
      }
      void run(s, { trigger, pins: pin ? [pin] : [], waiters: [{ resolve }] });
    });
  }

  /** Paths covered by a pre-edit clone since the last capture (worktree-relative or absolute). */
  function noteClone(trigger: TriggerInput, paths: string[]): void {
    const s = state(trigger);
    s.lastActivity = Math.max(s.lastActivity, trigger.at);
    for (const p of paths) s.cloned.add(p);
  }

  function notifyFsChange(base: TriggerInput): void {
    const s = state(base);
    const t = now();
    s.lastActivity = Math.max(s.lastActivity, t);
    const first = s.debounce?.first ?? t;
    if (s.debounce) clearT(s.debounce.handle);
    const wait = Math.max(0, Math.min(debounceMs, first + maxDebounceMs - t));
    s.debounce = { first, handle: setT(() => { s.debounce = null; void submit({ ...base, kind: 'fsevents-debounce', at: now() }); }, wait) };
  }

  /** Periodic tick (every 60 s by the service): capture worktrees active within the window. */
  function tick(): Promise<Outcome>[] {
    const t = now();
    const out: Promise<Outcome>[] = [];
    for (const [path, s] of wts) {
      if (t - s.lastActivity > windowMs || s.running) continue;
      out.push(submit({ kind: 'periodic-dirty', at: t, worktree: s.worktree, worktreePath: path, session: null, spoolEventId: null, paths: [], cloneRef: null }));
    }
    return out;
  }

  return { submit, noteClone, notifyFsChange, tick, stats: () => ({ ...stats, worktrees: wts.size }) };
}
export type Scheduler = ReturnType<typeof createScheduler>;
```

**File: `packages/daemon/src/snapshots/service.ts`**

```ts
// packages/daemon/src/snapshots/service.ts — the `snapshots` daemon component: follows M3's `events` table (spool
// events already ingested) by `seq`, feeds the scheduler, runs periodic captures, hourly thinning, nightly integrity,
// optional nightly bundle backup, and serves the socket methods of m10-functions v5 §5a (`snapshots.list|report|capture|
// sync`, wrapped by M10 with the caller derived from the m3 v6 `ctx`). Human-only actions live in human.ts (CLI process).
import type { DatabaseSync } from 'node:sqlite';
import { parseTriggerInput } from '../../../core/src/contracts/snapshot.ts';
import type { Result } from '../../../core/src/contracts/snapshot.ts';
import { worktreeId } from '../../../core/src/ids.ts';
import { RpcError } from '../rpc.ts';
import type { RpcContext } from '../rpc.ts';

/** What M10's `wrapComponentMethod` passes as the third argument (m10-functions v5 §5a). Minimal view: M6 reads only
 *  these fields of M10's `CallerIdentity`. */
export interface SnapshotCaller {
  identity: { app: string; proven: boolean; sessionId: string | null };
  callerProject: string | null;      // RepoId of the derived caller project
}
export type SnapshotRpcHandler = (params: Record<string, unknown>, ctx: RpcContext, caller?: SnapshotCaller) => unknown | Promise<unknown>;
/** The socket methods of this component, exactly m10-functions v5 §5a. */
export const SNAPSHOT_SOCKET_METHODS = Object.freeze(['snapshots.list', 'snapshots.report', 'snapshots.capture', 'snapshots.sync'] as const);
import type { SnapshotEngine } from './engine.ts';
import { restoreCompare } from './integrity.ts';
import { createScheduler } from './scheduler.ts';
import type { Scheduler } from './scheduler.ts';
import { repoInfo } from './store.ts';
import { parseSpoolPayload, triggersFromSpool, worktreeRootOf } from './triggers.ts';

export const EVENTS_OFFSET_SOURCE = 'snapshots:events';
export const SYNC_DEADLINE_MS = 1400;     // hook waits ≤ 1500 ms in total (contract §9)

export interface SnapshotServiceOptions {
  engine: SnapshotEngine;
  db: DatabaseSync;
  now?: () => number;
  pollMs?: number; periodicMs?: number; thinMs?: number; integrityMs?: number;
  backupDir?: () => string | null;
  keepBundles?: number;
  /** Enable `snapshots.sync` (risky snapshot-then-allow). It is always registered; until this is true (Nilay's switch)
   *  every call is refused `policy-denied: not-enabled` (m10-functions v5 §5a, contract §9). */
  riskySync?: boolean;
  syncPinsPerDay?: number;
  log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  scheduler?: Scheduler;
}

/** Structural match of M3's DaemonComponent plus the requested `rpc` map (contract §8). */
export interface SnapshotService {
  name: 'snapshots';
  start(): void; stop(): Promise<void>; status(): Record<string, unknown>;
  rpc: Record<string, SnapshotRpcHandler>;
  pollOnce(limit?: number): { events: number; triggers: number; skipped: number };
  scheduler: Scheduler;
}

function unwrap<T>(r: Result<T, string>): T {
  if (r.ok) return r.value;
  throw new RpcError(r.error as never, r.detail);
}
const str = (x: unknown, name: string): string => { if (typeof x !== 'string' || x === '') throw new RpcError('bad-request', `${name} must be a non-empty string`); return x; };

export function createSnapshotService(o: SnapshotServiceOptions): SnapshotService {
  const now = o.now ?? Date.now;
  const engine = o.engine;
  const scheduler = o.scheduler ?? createScheduler({ engine, now });
  const timers: ReturnType<typeof setInterval>[] = [];
  const st = { events: 0, triggers: 0, skipped: 0, lastPollAt: 0, thinned: 0, integrityFailed: 0, backups: 0, backupErrors: 0, orphansDropped: 0 };

  const readOffset = (): number => {
    const r = o.db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(EVENTS_OFFSET_SOURCE) as { offset: number } | undefined;
    return r?.offset ?? 0;
  };
  const writeOffset = (n: number) => o.db.prepare(`INSERT INTO ingest_offsets (source, inode, offset, updated_at) VALUES (?, NULL, ?, ?)
    ON CONFLICT (source) DO UPDATE SET offset = excluded.offset, updated_at = excluded.updated_at`).run(EVENTS_OFFSET_SOURCE, n, now());

  function pollOnce(limit = 500): { events: number; triggers: number; skipped: number } {
    // m3-interfaces v4 §3: `events` is append-only and `seq` (AUTOINCREMENT) is the consumer cursor
    const rows = o.db.prepare('SELECT seq AS r, payload FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(readOffset(), limit) as { r: number; payload: string }[];
    let triggers = 0; let skipped = 0;
    for (const row of rows) {
      const e = parseSpoolPayload(row.payload);
      const root = e ? worktreeRootOf(e.cwd, e.worktree) : null;
      if (!e || !root) { skipped++; continue; }
      for (const p of triggersFromSpool(e, root)) {
        triggers++;
        if (p.clonePaths.length > 0) scheduler.noteClone(p.trigger, p.clonePaths);
        if (p.trigger.kind === 'pre-agent-edit') continue;        // the pre-edit clone is the pre-image; capture after the edit
        void scheduler.submit(p.trigger, p.pin);
      }
    }
    if (rows.length > 0) writeOffset(rows[rows.length - 1].r);
    st.events += rows.length; st.triggers += triggers; st.skipped += skipped; st.lastPollAt = now();
    return { events: rows.length, triggers, skipped };
  }

  async function nightlyIntegrity(): Promise<void> {
    for (const repoId of engine.allRepoIds()) {
      const r = await engine.fsck(repoId);
      st.integrityFailed += r.failed.length;
      if (!r.ok || r.orphans.length > 0) o.log?.('error', 'snapshot store integrity', { repoId, failed: r.failed.length, orphans: r.orphans.length });
      const rows = engine.list({ repoId, limit: 1_000_000 });
      if (rows.length > 0) {
        const pick = rows[Math.floor(Math.random() * rows.length)];
        const good = await engine.withStore(repoId, async () => restoreCompare(engine.storeDir(repoId), pick));   // review I9
        if (!good) { engine.catalog.setIntegrity(pick.id, 'failed'); st.integrityFailed++; }
      }
      await engine.thin(now(), { full: true });              // nightly full repack (review I4)
      const dir = o.backupDir?.() ?? null;
      if (dir) {
        try { await engine.backup(repoId, dir, o.keepBundles ?? 7); st.backups++; }
        catch (e) { st.backupErrors++; o.log?.('error', 'snapshot bundle backup failed', { repoId, error: (e as Error).message.slice(0, 200) }); }
      }
    }
  }

  /** The caller as M10's `wrapComponentMethod` passes it (m10-functions v5 §5a): identity derived from the m3 v6 `ctx`
   *  (kernel peer credentials), never from params, and the derived caller project (RepoId). A handler called without it
   *  (not wrapped) fails closed: reads → `not-found`, writes → `policy-denied`. */
  const callerOf = (x: unknown): SnapshotCaller | null => {
    const c = x as SnapshotCaller | undefined;
    if (!c || typeof c !== 'object' || !c.identity || typeof c.identity !== 'object') return null;
    return c;
  };
  const projectOrHide = (c: SnapshotCaller | null): string => {
    if (!c || typeof c.callerProject !== 'string' || !/^[0-9a-f]{64}$/.test(c.callerProject)) throw new RpcError('not-found' as never, 'not found');
    return c.callerProject;
  };
  const provenWriter = (c: SnapshotCaller | null): SnapshotCaller => {
    if (!c || !c.identity.proven || c.identity.app === 'unknown-agent') throw new RpcError('policy-denied' as never, 'identity-unproven');
    return c;
  };
  /** A worktree path of the caller's project that the hub has seen (M3 `sessions` or `events`); else `not-found`
   *  (never read). An optional `worktreeId` must match the canonical root. */
  const ownWorktree = (worktreePath: string, project: string, id?: unknown) => {
    let info;
    try { info = repoInfo(worktreePath, engine.o.gitEnv); } catch { throw new RpcError('not-found' as never, 'not found'); }
    const wt = worktreeId(info.worktreePath);
    if (info.repoId !== project) throw new RpcError('not-found' as never, 'not found');
    if (id !== undefined && id !== wt) throw new RpcError('not-found' as never, 'not found');
    const seen = o.db.prepare('SELECT 1 FROM sessions WHERE worktree = ? UNION ALL SELECT 1 FROM events WHERE worktree = ? LIMIT 1').get(wt, wt);
    if (!seen) throw new RpcError('not-found' as never, 'not found');
    return { info, wt };
  };
  /** The session recorded on a row is the caller's BOUND session (M10 `identity.sessionId`), never a claimed one. */
  const boundSession = (c: SnapshotCaller): { app: 'claude' | 'codex' | 'cursor'; sessionId: string } | null =>
    ['claude', 'codex', 'cursor'].includes(c.identity.app) && typeof c.identity.sessionId === 'string' && c.identity.sessionId !== ''
      ? { app: c.identity.app as 'claude' | 'codex' | 'cursor', sessionId: c.identity.sessionId } : null;
  const CLASS_RE = /^[a-z][a-z0-9-]{0,63}$/;

  // Socket surface = m10-functions v5 §5a (single source of truth, enforced by M10's guardComponents / assertHandlerSet).
  // Every method is registered through M10's `wrapComponentMethod`, which calls it as (params, ctx, caller).
  // Restore, pin and unpin are human-only (human.ts, CLI process) and never here.
  const rpc: Record<string, SnapshotRpcHandler> = {
    // agent-read: metadata only, filtered to the caller's project
    'snapshots.list': async (p, _ctx, c0) => {
      const project = projectOrHide(callerOf(c0));
      if (p.repoId !== undefined && p.repoId !== project) throw new RpcError('not-found' as never, 'not found');
      const lim = typeof p.limit === 'number' && Number.isSafeInteger(p.limit) && p.limit > 0 ? Math.min(p.limit, 1000) : 100;
      return engine.list({ repoId: project, worktree: typeof p.worktree === 'string' ? p.worktree : undefined,
        since: typeof p.since === 'number' ? p.since : undefined, limit: lim }).filter((r) => r.repoId === project);
    },
    'snapshots.report': async (p, _ctx, c0) => {
      const project = projectOrHide(callerOf(c0));
      const row = engine.catalog.get(str(p.id, 'id'));
      if (!row || row.repoId !== project) throw new RpcError('not-found' as never, 'not found');    // no existence oracle
      const r = await engine.report(row.id);
      if (!r) throw new RpcError('not-found' as never, 'not found');
      return r;
    },
    // agent-write: proven caller only, attributed to the derived identity; never pins; quota-bounded
    'snapshots.capture': async (p, _ctx, c0) => {
      const received = Date.now();
      const c = provenWriter(callerOf(c0));
      const project = projectOrHide(c);
      const { info, wt } = ownWorktree(str(p.worktreePath, 'worktreePath'), project, p.worktreeId);
      const t = parseTriggerInput({ kind: 'user', at: now(), worktree: wt, worktreePath: info.worktreePath,
        session: boundSession(c), spoolEventId: null, paths: [], cloneRef: null });
      if (!t) throw new RpcError('bad-request', 'bad trigger');
      const v = unwrap(await engine.capture({ trigger: t, pin: null, deadlineMs: null, startedAt: received, agent: true,
        detail: `by:${c.identity.app}` }));
      return { snapshot: v.row.id, unchanged: v.unchanged };
    },
    // hub-internal: always registered; refused for every caller until Nilay approves snapshot-then-allow (contract §9)
    'snapshots.sync': async (p, _ctx, c0) => {
      const received = Date.now();
      if (o.riskySync !== true) throw new RpcError('policy-denied' as never, 'not-enabled');
      const c = provenWriter(callerOf(c0));            // after the switch M10's wrapper also requires the aihub-hook peer exe
      const project = projectOrHide(c);
      const { info, wt } = ownWorktree(str(p.worktreePath, 'worktreePath'), project, str(p.worktreeId, 'worktreeId'));
      const cls = str(p.class, 'class');
      if (!CLASS_RE.test(cls)) throw new RpcError('bad-request', 'bad class');
      if (engine.syncPinsToday(info.repoId) >= (o.syncPinsPerDay ?? 50)) throw new RpcError('quota' as never, 'daily risky-sync pin cap reached');
      const t = parseTriggerInput({ kind: 'risky-sync', at: now(), worktree: wt, worktreePath: info.worktreePath,
        session: boundSession(c), spoolEventId: null, paths: [], cloneRef: null });
      if (!t) throw new RpcError('bad-request', 'bad trigger');
      const v = unwrap(await engine.capture({ trigger: t, pin: { reason: 'pre-risky-command', task: null }, deadlineMs: SYNC_DEADLINE_MS,
        startedAt: received, agent: true, detail: `risky:${cls}` }));
      return { snapshot: v.row.id, unchanged: v.unchanged, durationMs: v.durationMs };
    },
  };

  return {
    name: 'snapshots', rpc, pollOnce, scheduler,
    start() {
      timers.push(setInterval(() => { try { pollOnce(); } catch (e) { o.log?.('error', 'snapshot poll failed', { error: (e as Error).message.slice(0, 200) }); } }, o.pollMs ?? 1000));
      timers.push(setInterval(() => { void scheduler.tick(); }, o.periodicMs ?? 60_000));
      timers.push(setInterval(() => { void engine.thin().then((r) => { st.thinned += r.dropped; st.orphansDropped += r.orphans; }); }, o.thinMs ?? 3_600_000));
      timers.push(setInterval(() => { void nightlyIntegrity(); }, o.integrityMs ?? 24 * 3_600_000));
      for (const t of timers) t.unref();
    },
    async stop() { for (const t of timers) clearInterval(t); },
    status: () => ({ ...st, offset: readOffset(), quotaPct: engine.quotaUsage(), scheduler: scheduler.stats() }),
  };
}
```

- [ ] **Step 4: Run** `node --test packages/daemon/test/snapshots/{triggers,scheduler,service}.test.ts` →
  `ℹ pass 16`.

Socket surface (m10-functions v5 §5a; re-review N1). The component always registers exactly `SNAPSHOT_SOCKET_METHODS`
= `snapshots.list`, `snapshots.report`, `snapshots.capture`, `snapshots.sync`. M10's `wrapComponentMethod` calls each
as `(params, ctx, caller)`, with `caller = {identity, callerProject}` derived from the m3 v6 `ctx`:
- `list`: rows of `caller.callerProject` only; a `repoId` param of another project → `not-found`.
- `report`: `not-found` unless the snapshot's `repoId` is the caller project (no existence oracle).
- `capture`: proven caller only (else `policy-denied: identity-unproven`); the worktree must be in the caller project
  and seen in M3 `sessions`/`events` (else `not-found`, never read); the row's `session` is `caller.identity`'s bound
  session and `detail` = `by:<app>` — a claimed `session` param is ignored; never pins.
- `sync`: `policy-denied: not-enabled` for every caller while `riskySync` is false (Nilay's switch); afterwards the same
  checks as `capture` plus `class`, the daily pin cap and the quota (M10's wrapper also requires the `aihub-hook` exe).
- Called without `caller` (not wrapped): reads → `not-found`, writes → `policy-denied` (tested through M3 `handleLine`).
- [ ] **Step 5: Commit:** `feat(daemon): M6 triggers from the spool, per-worktree scheduler, snapshots component and RPC`.

Trigger matrix (contract §7): SessionStart → `session-start`; SessionEnd → `session-end`; Stop → `turn-end`;
PreToolUse edit (+clone) → clone paths remembered, no capture (D7); PostToolUse edit → `post-agent-edit`; PreToolUse
shell → `pre-shell` (pinned `pre-risky-command` when a `risky:` flag is present — only possible once `riskyAction` is
not `deny`); PostToolUse shell → `post-shell`; denied events, events without a worktree, reads and MCP tools → none.
`takeover` (M9), `lease-change` (M11), `fsevents-debounce` (M7) and `user` come from direct calls / RPC. Cursor rows are
**BLOCKED** (M2 writes no Cursor spool lines).

---

## Task 6.6: Retention, pins, quotas and disk modes (master plan 6.3, 6.4)

**File: `packages/daemon/test/snapshots/retention.test.ts`**

```ts
// packages/daemon/test/snapshots/retention.test.ts — master plan 6.3: a simulated 40-day timeline → expected survivors,
// computed by an independent reference; pins never dropped; thinning on a real store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPrng } from '../../../fixtures/src/prng.ts';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { DAY, HOUR, NORMAL_SCHEDULE, THIN_SCHEDULE, pinActive, planRetention } from '../../src/snapshots/retention.ts';
import type { RetentionRow, Schedule, TaskState } from '../../src/snapshots/retention.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { restoreCompare } from '../../src/snapshots/integrity.ts';
import { makeEngine, must, trig } from './helpers.ts';

const T0 = Date.UTC(2026, 9, 1);   // 2026-10-01 00:00 UTC

/** Independent reference: active pin → keep; younger than `allMs` → keep; otherwise keep iff it is the newest
 *  unpinned, non-young row of its worktree in the same UTC hour (age < hourlyMs) or UTC day (age < dailyMs) bucket. */
function reference(rows: RetentionRow[], now: number, s: Schedule, tasks: (id: string) => TaskState | undefined): Set<string> {
  const active = (r: RetentionRow) => r.pins.some((p) => {
    if (p.until !== null) return now < p.until;
    if (p.task !== null) { const c = tasks(p.task)?.closedAt ?? null; return c === null || now < c + 30 * DAY; }
    return p.reason === 'user' || now < p.createdAt + 30 * DAY;
  });
  const bucket = (r: RetentionRow): string | null => {
    const age = now - r.capturedAt;
    if (age < s.allMs) return null;
    if (age < s.hourlyMs) return `${r.worktree}/h/${Math.floor(r.capturedAt / HOUR)}`;
    if (age < s.dailyMs) return `${r.worktree}/d/${Math.floor(r.capturedAt / DAY)}`;
    return 'drop';
  };
  const out = new Set<string>();
  for (const r of rows) {
    if (active(r) || now - r.capturedAt < s.allMs) { out.add(r.id); continue; }
    const b = bucket(r);
    if (b === 'drop' || b === null) continue;
    const newer = rows.some((x) => x !== r && !active(x) && bucket(x) === b && (x.capturedAt > r.capturedAt || (x.capturedAt === r.capturedAt && x.id > r.id)));
    if (!newer) out.add(r.id);
  }
  return out;
}

function timeline(seed: number): { rows: RetentionRow[]; tasks: Map<string, TaskState> } {
  const p = createPrng(seed).fork('timeline');
  const rows: RetentionRow[] = [];
  const tasks = new Map<string, TaskState>([['T1', { closedAt: T0 + 5 * DAY }], ['T2', { closedAt: null }], ['T3', { closedAt: T0 + 30 * DAY }]]);
  let t = T0;
  let n = 0;
  while (t < T0 + 40 * DAY) {
    t += p.int(1, 150) * 60_000;
    const wt = p.pick(['w1', 'w2']);
    const pins = p.float() < 0.04
      ? [{ reason: p.pick(['handoff', 'pre-risky-command', 'user', 'pre-restore', 'interrupted'] as const), task: p.pick([null, 'T1', 'T2', 'T3']), until: null, createdAt: t }]
      : [];
    rows.push({ id: `r${String(n++).padStart(5, '0')}`, worktree: wt, capturedAt: t, pins });
  }
  return { rows, tasks };
}

test('retention: schedules are the spec values (spec §5: all 24 h, hourly 7 d, daily 30 d; thin: 6 h / 2 d / 7 d)', () => {
  assert.deepEqual({ ...NORMAL_SCHEDULE }, { allMs: 86_400_000, hourlyMs: 604_800_000, dailyMs: 2_592_000_000 });
  assert.deepEqual({ ...THIN_SCHEDULE }, { allMs: 21_600_000, hourlyMs: 172_800_000, dailyMs: 604_800_000 });
});

test('retention: 40-day timeline matches the reference (normal and thin schedules, 5 seeds)', () => {
  for (let seed = 1; seed <= 5; seed++) {
    const { rows, tasks } = timeline(seed);
    const now = T0 + 40 * DAY;
    for (const s of [NORMAL_SCHEDULE, THIN_SCHEDULE]) {
      const plan = planRetention(rows, now, s, (id) => tasks.get(id));
      assert.deepEqual(new Set(plan.keep), reference(rows, now, s, (id) => tasks.get(id)), `seed ${seed}: survivors == reference`);
      assert.equal(plan.keep.length + plan.drop.length, rows.length);
      assert.ok(plan.drop.length > 0 && plan.keep.length > 0);
    }
  }
});

test('retention: pin rules — task open/closed+30d, user forever, others created+30d, explicit until', () => {
  const tasks = (id: string) => ({ open: { closedAt: null }, closed: { closedAt: T0 } } as Record<string, TaskState>)[id];
  const pin = (reason: 'user' | 'handoff' | 'pre-restore', task: string | null, until: number | null = null) => ({ reason, task, until, createdAt: T0 });
  assert.equal(pinActive(pin('handoff', 'open'), T0 + 400 * DAY, tasks), true);
  assert.equal(pinActive(pin('handoff', 'closed'), T0 + 29 * DAY, tasks), true);
  assert.equal(pinActive(pin('handoff', 'closed'), T0 + 30 * DAY, tasks), false);
  assert.equal(pinActive(pin('user', null), T0 + 4000 * DAY), true);
  assert.equal(pinActive(pin('pre-restore', null), T0 + 31 * DAY), false);
  assert.equal(pinActive(pin('handoff', 'open', T0 + DAY), T0 + 2 * DAY, tasks), false, 'releaseTaskPins until wins');
});

test('retention: thinning a real store drops refs and rows, keeps pinned and young snapshots restorable', async () => {
  let clock = T0;
  const { engine } = makeEngine({ now: () => clock });
  const root = initRepo('thin');
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    clock = T0 + i * 10 * 60_000;                                    // every 10 min for 2 h, 40 days ago
    writeFileSync(join(root, 'f.txt'), `v${i}\n`);
    ids.push(must(await engine.capture({ trigger: trig(root, 'user', clock), pin: i === 3 ? { reason: 'user', task: null } : null, deadlineMs: null })).row.id);
  }
  clock = T0 + 40 * DAY;
  writeFileSync(join(root, 'f.txt'), 'now\n');
  const fresh = must(await engine.capture({ trigger: trig(root, 'user', clock), pin: null, deadlineMs: null })).row;
  const r = await engine.thin(clock);
  assert.equal(r.dropped, 11);
  const left = engine.list().map((x) => x.id).sort();
  assert.deepEqual(left, [ids[3], fresh.id].sort());
  const store = engine.storeDir(fresh.repoId);
  const refs = storeGit(store, ['for-each-ref', '--format=%(refname)']).toString().trim().split('\n');
  assert.equal(refs.length, 4, 'two refs per surviving snapshot');
  for (const id of left) assert.ok(restoreCompare(store, engine.catalog.get(id)!));
});

test('retention: a pin committed by another process between the plan and the delete is honoured (review I1)', async () => {
  let clock = T0;
  let otherProcessPins: (() => void) | null = null;
  const { engine } = makeEngine({ now: () => clock, beforeThinRemove: () => otherProcessPins?.() });
  const root = initRepo('thin-race');
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    clock = T0 + i * 60_000;
    writeFileSync(join(root, 'f.txt'), `v${i}\n`);
    ids.push(must(await engine.capture({ trigger: trig(root, 'user', clock), pin: null, deadlineMs: null })).row.id);
  }
  clock = T0 + 40 * DAY;
  // a second connection to the same database = the CLI process
  const { DatabaseSync } = await import('node:sqlite');
  const { Catalog } = await import('../../src/snapshots/catalog.ts');
  const cli = new Catalog(new DatabaseSync(engine.catalog.db.location()!, { timeout: 5000 }));
  otherProcessPins = () => { cli.pin(ids[1], 'user', null, clock); };
  const r = await engine.thin(clock);
  assert.equal(r.dropped, 2);
  assert.deepEqual(engine.list().map((x) => x.id), [ids[1]], 'the snapshot pinned after planning survived');
  assert.ok(restoreCompare(engine.storeDir(engine.catalog.get(ids[1])!.repoId), engine.catalog.get(ids[1])!));
});

test('retention: orphan refs (no catalog row, > 10 min old) are listed by fsck and dropped by thinning (review I11)', async () => {
  let clock = T0;
  const { engine } = makeEngine({ now: () => clock });
  const root = initRepo('orphans');
  writeFileSync(join(root, 'f.txt'), 'x\n');
  const row = must(await engine.capture({ trigger: trig(root, 'user', clock), pin: null, deadlineMs: null })).row;
  engine.catalog.removeIfUnpinned([row.id], () => false);     // simulate a crash between fast-import and the catalog insert
  clock = T0 + 5 * 60_000;
  assert.deepEqual(engine.orphanRefs(row.repoId), [], 'younger than the grace period');
  clock = T0 + 11 * 60_000;
  assert.deepEqual((await engine.fsck(row.repoId)).orphans.sort(), [row.ref, row.reportRef].sort());
  const t = await engine.thin(clock);
  assert.equal(t.orphans, 2);
  assert.equal(storeGit(engine.storeDir(row.repoId), ['for-each-ref', 'refs/snap/', 'refs/snap-report/']).toString(), '');
});
```

**File: `packages/daemon/test/snapshots/degraded.test.ts`**

```ts
// packages/daemon/test/snapshots/degraded.test.ts — master plan 6.4: quotas and M3 disk modes; nothing pinned is dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import type { DiskMode } from '../../src/snapshots/engine.ts';
import { makeEngine, must, trig } from './helpers.ts';

test('disk modes: read-only pauses, pinned-only takes only pinned captures', async () => {
  let mode: DiskMode = 'read-only';
  const { engine } = makeEngine({ diskMode: () => mode });
  const root = initRepo('modes');
  writeFileSync(join(root, 'a'), 'a\n');
  const r1 = await engine.capture({ trigger: trig(root), pin: { reason: 'user', task: null }, deadlineMs: null });
  assert.equal(!r1.ok && r1.error, 'degraded-paused');
  mode = 'pinned-only';
  const r2 = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!r2.ok && r2.error, 'pinned-only');
  const r3 = must(await engine.capture({ trigger: trig(root), pin: { reason: 'handoff', task: 'T' }, deadlineMs: null }));
  assert.deepEqual(r3.row.pins.map((p) => p.reason), ['handoff']);
  mode = 'normal';
  writeFileSync(join(root, 'a'), 'b\n');
  must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(engine.list().length, 2);
});

test('quota: usage reported to M3; at 100 % unpinned captures are refused, pinned still run; thinning never drops pinned', async () => {
  let bytes = 0;
  const { engine } = makeEngine({ quotaRepoBytes: 1000, quotaTotalBytes: 4000, bytesOf: () => bytes });
  const root = initRepo('quota');
  writeFileSync(join(root, 'a'), 'a\n');
  const pinned = must(await engine.capture({ trigger: trig(root), pin: { reason: 'user', task: null }, deadlineMs: null }));
  bytes = 800;
  engine.refreshUsage();
  assert.equal(Math.round(engine.quotaUsage()), 80);
  bytes = 1000;
  engine.refreshUsage();
  writeFileSync(join(root, 'a'), 'b\n');
  const refused = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!refused.ok && refused.error, 'quota');
  const ok2 = must(await engine.capture({ trigger: trig(root), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null }));
  assert.equal(ok2.unchanged, false);
  await engine.thin(Date.now() + 400 * 24 * 3_600_000);
  assert.ok(engine.catalog.get(pinned.row.id), 'user pin survives forever');
});

test('disk mode thin: retention uses the thin schedule (an 8 h old extra snapshot in the same hour is dropped)', async () => {
  let mode: DiskMode = 'normal';
  let clock = Date.UTC(2026, 10, 1, 10, 0);
  const { engine } = makeEngine({ diskMode: () => mode, now: () => clock });
  const root = initRepo('thinmode');
  for (const [i, min] of [[0, 1], [1, 2]] as const) {
    clock = Date.UTC(2026, 10, 1, 10, min);
    writeFileSync(join(root, 'a'), `v${i}\n`);
    must(await engine.capture({ trigger: trig(root, 'user', clock), pin: null, deadlineMs: null }));
  }
  const at = Date.UTC(2026, 10, 1, 18, 30);                       // 8.5 h later
  assert.equal((await engine.thin(at)).dropped, 0, 'normal: keep all < 24 h');
  mode = 'thin';
  assert.equal((await engine.thin(at)).dropped, 1, 'thin: hourly beyond 6 h');
});

test('quota: an unpinned capture that would cross the quota is refused before anything is written (review I5)', async () => {
  let bytes = 0;
  const { engine } = makeEngine({ quotaRepoBytes: 10_000, quotaTotalBytes: 40_000, bytesOf: () => bytes });
  const root = initRepo('overshoot');
  writeFileSync(join(root, 'small.txt'), 'x'.repeat(1000));
  must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  bytes = 2000; engine.refreshUsage();
  writeFileSync(join(root, 'big.bin'), Buffer.alloc(9000, 7));             // 2 000 + 9 000 > 10 000
  const r = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!r.ok && r.error, 'quota');
  assert.equal(engine.list().length, 1);
  const agentPinned = await engine.capture({ trigger: trig(root), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null, agent: true });
  assert.equal(!agentPinned.ok && agentPinned.error, 'quota', 'agent-originated pins are quota-bounded too');
  must(await engine.capture({ trigger: trig(root), pin: { reason: 'handoff', task: 'T' }, deadlineMs: null }));   // human/M9 pins may exceed
});
```

- [ ] **Step 1:** write both files. **Mutation check** (both verified in scratch): set `NORMAL_SCHEDULE.allMs` to
  `HOUR` → "schedules are the spec values" fails (the reference shares the schedule object, so the literal test is what
  catches a wrong schedule); in `planRetention` remove the active-pin line → 2 tests fail. Restore.
- [ ] **Step 2:** `node --test packages/daemon/test/snapshots/retention.test.ts packages/daemon/test/snapshots/degraded.test.ts`
  → `ℹ pass 10`. New in fix round 1: a pin committed by a second DB connection between the plan and the delete
  survives (I1); orphan refs are listed by fsck and dropped by thinning (I11); an unpinned or agent-pinned capture that
  would cross the quota is refused before writing, a handoff pin is not (I5).
- [ ] **Step 3: Commit:** `test(daemon): M6 40-day retention simulation, pins, quotas and disk modes`.

The 40-day timeline (5 seeds × normal/thin schedule, captures every 1–150 min, 4 % pinned with open/closed tasks)
is compared with an independent reference implementation; survivors must be **equal**, not close.

---

## Task 6.7: Integrity (master plan 6.5)

**File: `packages/daemon/test/snapshots/integrity.test.ts`**

```ts
// packages/daemon/test/snapshots/integrity.test.ts — master plan 6.5: verify on write, fsck, random restore-compare,
// a corrupted object is detected and the snapshot is refused for restore.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { restoreCompare } from '../../src/snapshots/integrity.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { makeEngine, must, trig } from './helpers.ts';

test('integrity: a fresh snapshot verifies, fscks and restore-compares', async () => {
  const { engine } = makeEngine();
  const root = initRepo('integ-ok');
  writeFileSync(join(root, 'a.txt'), 'hello\n');
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(r.row.integrity, 'ok');
  assert.equal(await engine.verify(r.row.id), 'ok');
  assert.deepEqual(await engine.fsck(r.row.repoId), { ok: true, failed: [], orphans: [] });
  assert.ok(restoreCompare(engine.storeDir(r.row.repoId), r.row));
});

test('integrity: a corrupted loose object is detected; preview refuses the snapshot', async () => {
  const { engine } = makeEngine();
  const root = initRepo('integ-bad');
  writeFileSync(join(root, 'victim.txt'), 'precious content\n');
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  const store = engine.storeDir(r.row.repoId);
  const sha = storeGit(store, ['rev-parse', `${r.row.commit}:victim.txt`]).toString().trim();
  const obj = join(store, 'objects', sha.slice(0, 2), sha.slice(2));
  assert.ok(readdirSync(join(store, 'objects', sha.slice(0, 2))).includes(sha.slice(2)), 'small import → loose object');
  const buf = readFileSync(obj);
  buf[buf.length - 3] ^= 0xff;                                    // flip bits in the compressed body
  chmodSync(obj, 0o644); writeFileSync(obj, buf);
  assert.equal(await engine.verify(r.row.id), 'failed');
  const f = await engine.fsck(r.row.repoId);
  assert.equal(f.ok, false); assert.deepEqual(f.failed, [r.row.id]);
  assert.equal(restoreCompare(store, r.row), false);
  const pv = await engine.preview({ snapshot: r.row.id, target: { kind: 'files', paths: ['victim.txt'] } });
  assert.equal(!pv.ok && pv.error, 'integrity-failed');
});

test('integrity: a store with alternates is refused', async () => {
  const { engine } = makeEngine();
  const root = initRepo('integ-alt');
  writeFileSync(join(root, 'a'), 'a\n');
  const r = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  writeFileSync(join(engine.storeDir(r.row.repoId), 'objects', 'info', 'alternates'), join(root, '.git', 'objects') + '\n');
  writeFileSync(join(root, 'a'), 'b\n');
  const r2 = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!r2.ok && r2.error, 'store-refused');
  assert.equal(await engine.verify(r.row.id), 'failed');
});

test('integrity: a corrupt latest snapshot never stops later captures; it is marked failed and skipped (review I2)', async () => {
  const { engine } = makeEngine();
  const root = initRepo('integ-latest');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  const r1 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  writeFileSync(join(root, 'a.txt'), 'two\n');
  const r2 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  const store = engine.storeDir(r2.row.repoId);
  const tree = r2.row.tree;
  const obj = join(store, 'objects', tree.slice(0, 2), tree.slice(2));        // corrupt the latest snapshot's tree object
  const buf = readFileSync(obj); buf[buf.length - 3] ^= 0xff; chmodSync(obj, 0o644); writeFileSync(obj, buf);
  writeFileSync(join(root, 'a.txt'), 'three\n');
  const r3 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(r3.unchanged, false);
  assert.equal(engine.catalog.get(r2.row.id)!.integrity, 'failed');
  assert.equal(engine.catalog.get(r1.row.id)!.integrity, 'ok');
  assert.ok(restoreCompare(store, r3.row));
});
```

- [ ] **Step 1:** write the file. **Mutation check** (verified): make `verifySnapshot` return `'ok'` right after
  `checkStore` → "a corrupted loose object is detected" fails. Restore. (Removing only the per-blob re-hash does **not**
  fail the test: `git cat-file` already rejects a corrupt loose object on inflate; the re-hash is defense in depth for
  objects that inflate but hash wrong.)
- [ ] **Step 2:** `node --test packages/daemon/test/snapshots/integrity.test.ts` → `ℹ pass 4` (incl. fix round 1 I2: a
  corrupt latest tree object is marked `failed` and the next capture succeeds).
- [ ] **Step 3: Commit:** `test(daemon): M6 integrity — verify on write, fsck, corruption detection, alternates refused`.

Nightly (service): `fsck` per store (git fsck --full --strict + re-hash of every blob of every snapshot) and one
random restore-compare per store; failures set `integrity = 'failed'`, and `preview` refuses such a snapshot.

---

## Task 6.8: Restore with preview and coverage report (master plan 6.6) — human-only

**Files:** create `packages/daemon/src/snapshots/human.ts`, `packages/daemon/test/snapshots/restore.test.ts`,
`packages/daemon/test/snapshots/human.test.ts`.

**File: `packages/daemon/test/snapshots/restore.test.ts`**

```ts
// packages/daemon/test/snapshots/restore.test.ts — master plan 6.6: preview with coverage classes, fresh-token rule,
// pre-restore snapshot, target checks, new-branch restore.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, initRepo } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { makeEngine, must, trig } from './helpers.ts';

async function setup() {
  const { engine, hub } = makeEngine();
  const root = initRepo('restore');
  writeFileSync(join(root, 'a.txt'), 'a1\n');
  writeFileSync(join(root, '.env.example'), 'K=v\n');
  git(root, ['add', '.']); git(root, ['commit', '-q', '-m', 'c1']);
  writeFileSync(join(root, 'b.txt'), 'b1\n');
  writeFileSync(join(root, '.env'), 'SECRET=x\n');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  return { engine, hub, root, snap };
}

test('restore files: preview lists actions and classes; restore needs the fresh token and takes a pinned pre-restore snapshot', async () => {
  const { engine, root, snap } = await setup();
  writeFileSync(join(root, 'a.txt'), 'a2\n');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt', 'b.txt', '.env', '.env.example'] } }));
  const by = Object.fromEntries(pv.files.map((f) => [f.path, f]));
  assert.equal(by['a.txt'].action, 'restore'); assert.equal(by['a.txt'].class, 'protected');
  assert.equal(by['b.txt'].action, 'unchanged');
  assert.equal(by['.env'].action, 'report-only'); assert.equal(by['.env'].class, 'excluded');
  assert.equal(by['.env.example'].action, 'report-only'); assert.equal(by['.env.example'].class, 'excluded-but-tracked');
  const bad = await engine.restore({ previewToken: '0'.repeat(64) });
  assert.equal(!bad.ok && bad.error, 'preview-stale');
  const res = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(res.restored, ['a.txt']);
  assert.deepEqual(res.reported.map((e) => e.path).sort(), ['.env', '.env.example']);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'a1\n');
  const pre = engine.catalog.get(res.preRestoreSnapshot)!;
  assert.equal(pre.trigger, 'pre-restore');
  assert.deepEqual(pre.pins.map((p) => p.reason), ['pre-restore']);
  const again = await engine.restore({ previewToken: pv.token });
  assert.equal(!again.ok && again.error, 'preview-stale', 'a token is single-use');
});

test('restore files: a change after the preview makes the token stale', async () => {
  const { engine, root, snap } = await setup();
  writeFileSync(join(root, 'a.txt'), 'a2\n');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt'] } }));
  writeFileSync(join(root, 'a.txt'), 'a3\n');
  const r = await engine.restore({ previewToken: pv.token });
  assert.equal(!r.ok && r.error, 'preview-stale');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'a3\n', 'nothing written');
});

test('restore files: paths outside the worktree are refused; unknown paths are not-found', async () => {
  const { engine, snap } = await setup();
  for (const p of ['../x', '/etc/hosts', '.git/config', 'a/../../x']) {
    const r = await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: [p] } });
    assert.equal(!r.ok && r.error, 'target-outside-allowed', p);
  }
  const r = await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['nope.txt'] } });
  assert.equal(!r.ok && r.error, 'not-found');
});

test('restore new directory: must not exist, parent must exist, not inside the worktree or hub home', async () => {
  const { engine, hub, root, snap } = await setup();
  const exists = makeTempRoot('exists');
  const cases: [string, string][] = [[exists, 'target-exists'], [join(root, 'inside'), 'target-outside-allowed'],
    [join(hub, 'inside'), 'target-outside-allowed'], ['/nonexistent-parent-aihub/x', 'target-outside-allowed'], ['rel/path', 'target-outside-allowed']];
  for (const [path, code] of cases) {
    const r = await engine.preview({ snapshot: snap.id, target: { kind: 'new-worktree', path } });
    assert.equal(!r.ok && r.error, code, path);
  }
  const out = join(makeTempRoot('nd'), 'restored');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'new-worktree', path: out } }));
  const res = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(res.restored.sort(), ['a.txt', 'b.txt']);
  assert.equal(existsSync(join(out, '.env')), false);
  assert.equal(readFileSync(join(out, 'b.txt'), 'utf8'), 'b1\n');
});

test('restore new branch: parent = HEAD, snapshot content, head version kept for excluded-but-tracked', async () => {
  const { engine, root, snap } = await setup();
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(root, '.env.example'), 'K=changed-later\n');
  git(root, ['commit', '-q', '-am', 'c2']);
  const existing = await engine.preview({ snapshot: snap.id, target: { kind: 'new-branch', name: 'main' } });
  assert.equal(!existing.ok && existing.error, 'target-exists');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'new-branch', name: 'aihub/restore-1' } }));
  const res = must(await engine.restore({ previewToken: pv.token }));
  assert.equal(res.branch, 'aihub/restore-1');
  assert.equal(git(root, ['rev-parse', 'aihub/restore-1^']).trim(), head, 'parent is the snapshot head');
  assert.equal(git(root, ['show', 'aihub/restore-1:b.txt']), 'b1\n');
  assert.equal(git(root, ['show', 'aihub/restore-1:.env.example']), 'K=v\n', 'head (at snapshot time) version kept');
  assert.throws(() => git(root, ['show', 'aihub/restore-1:.env']), 'secret never committed');
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '', 'index and worktree untouched');
});

test('restore: a directory where a file should go is `blocked` in the preview, never written, and listed', async () => {
  const { engine, root, snap } = await setup();
  renameSync(join(root, 'b.txt'), join(root, 'b.moved'));
  mkdirSync(join(root, 'b.txt')); writeFileSync(join(root, 'b.txt', 'inner'), 'x\n');
  writeFileSync(join(root, 'a.txt'), 'a-changed\n');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt', 'b.txt'] } }));
  assert.deepEqual(pv.files.map((f) => [f.path, f.action]), [['a.txt', 'restore'], ['b.txt', 'blocked']]);
  const r = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(r.restored, ['a.txt']); assert.deepEqual(r.blocked, ['b.txt']);
  assert.equal(readFileSync(join(root, 'b.txt', 'inner'), 'utf8'), 'x\n');
});

test('M7 hooks: blobsOf lists one path across snapshots (oldest first); pendingRestore marks paths a restore is writing', async () => {
  const { engine, root, snap } = await setup();
  writeFileSync(join(root, 'a.txt'), 'a2\n');
  const s2 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const blobs = engine.blobsOf(snap.worktree, 'a.txt');
  assert.deepEqual(blobs.map((b) => b.snapshot), [snap.id, s2.id]);
  assert.equal(blobs[0].blob, git(root, ['hash-object', '--stdin'], 'a1\n').trim());
  assert.equal(blobs[1].blob, git(root, ['hash-object', '--stdin'], 'a2\n').trim());
  assert.deepEqual(engine.blobsOf(snap.worktree, '.env').map((b) => b.blob), [null, null], 'secret never stored');
  assert.equal(engine.pendingRestore(snap.worktree, 'a.txt'), null);
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt'] } }));
  must(await engine.restore({ previewToken: pv.token }));
  assert.equal(engine.pendingRestore(snap.worktree, 'a.txt'), snap.id, 'still marked right after the write');
  assert.equal(engine.pendingRestore(snap.worktree, 'b.txt'), null);
});

test('restore files: a symlinked parent is blocked and nothing is created outside the worktree (review I10)', async () => {
  const { engine, root } = await setup();
  mkdirSync(join(root, 'd', 'sub'), { recursive: true });
  writeFileSync(join(root, 'd', 'sub', 'f.txt'), 'inside\n');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const outside = makeTempRoot('outside');
  renameSync(join(root, 'd'), join(root, 'd-moved'));
  symlinkSync(outside, join(root, 'd'));                       // d is now a link to a directory outside the worktree
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['d/sub/f.txt'] } }));
  assert.equal(pv.files[0].action, 'blocked');
  const r = must(await engine.restore({ previewToken: pv.token }));
  assert.deepEqual(r.restored, []); assert.deepEqual(r.blocked, ['d/sub/f.txt']);
  assert.deepEqual(readdirSync(outside), [], 'no sub/ created outside');
});

test('restore files: a failure part-way names the paths already written (review I10)', async () => {
  const { engine, root } = await setup();
  mkdirSync(join(root, 'ro'));
  writeFileSync(join(root, 'ro', 'z.txt'), 'z1\n');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  writeFileSync(join(root, 'a.txt'), 'a-changed\n');
  writeFileSync(join(root, 'ro', 'z.txt'), 'z-changed\n');
  const pv = must(await engine.preview({ snapshot: snap.id, target: { kind: 'files', paths: ['a.txt', 'ro/z.txt'] } }));
  chmodSync(join(root, 'ro'), 0o555);                         // the second write cannot create its temp file
  const r = await engine.restore({ previewToken: pv.token });
  chmodSync(join(root, 'ro'), 0o755);
  assert.equal(!r.ok && r.error, 'io-error');
  assert.match(!r.ok ? r.detail : '', /failed at ro\/z\.txt.*already written: \["a\.txt"\]/);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'a1\n');
});
```

**File: `packages/daemon/test/snapshots/human.test.ts`**

```ts
// packages/daemon/test/snapshots/human.test.ts — human-only actions (m10-functions §5): restore, pin and unpin run only
// after approval; a refusal writes nothing. The cross-process store lock serialises the CLI engine with aihubd's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRepo } from '../../../fixtures/src/git-trees.ts';
import { acquireStoreLock, LockTimeoutError } from '../../src/snapshots/lock.ts';
import { engineForCli, humanPin, humanRestore, humanUnpin } from '../../src/snapshots/human.ts';
import type { HumanApproval } from '../../src/snapshots/human.ts';
import { M6_MIGRATIONS, makeEngine, must, trig } from './helpers.ts';
import { testGitEnv } from '../../../fixtures/src/git-trees.ts';

const allowAll = () => ({ ok: true as const, value: { secretPatterns: [] } });
const yes: HumanApproval = () => ({ ok: true, value: { method: 'tty-phrase' } });
const no: HumanApproval = () => ({ ok: false, error: 'agent-context', detail: 'agent ancestor' });

test('human restore: preview is shown, refusal writes nothing, approval restores; the action names are fixed', async () => {
  const { engine } = makeEngine();
  const root = initRepo('human');
  writeFileSync(join(root, 'a.txt'), 'v1\n');
  const snap = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  writeFileSync(join(root, 'a.txt'), 'v2\n');
  const asked: string[] = [];
  let shown = 0;
  const refused = await humanRestore(engine, { snapshot: snap.id, target: { kind: 'files', paths: ['a.txt'] } },
    { approve: (a, s) => { asked.push(a); assert.match(s, /1 overwrite/); return no('', ''); }, show: () => { shown++; } });
  assert.equal(!refused.ok && refused.error, 'not-approved');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'v2\n');
  assert.equal(engine.previews.size, 0, 'refused preview token discarded');
  assert.equal(engine.list().length, 1, 'no pre-restore snapshot without approval');
  const done = must(await humanRestore(engine, { snapshot: snap.id, target: { kind: 'files', paths: ['a.txt'] } }, { approve: yes, show: () => { shown++; } }));
  assert.deepEqual(done.restored, ['a.txt']);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'v1\n');
  assert.deepEqual(asked, ['restore']); assert.equal(shown, 2);
});

test('human pin/unpin: refused → unchanged; approved → applied; unknown id → not-found without asking', async () => {
  const { engine } = makeEngine();
  const root = initRepo('human-pin');
  writeFileSync(join(root, 'a'), 'a\n');
  const id = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row.id;
  const r1 = await humanPin(engine, id, { reason: 'user', task: null }, no);
  assert.equal(!r1.ok && r1.error, 'not-approved'); assert.deepEqual(engine.catalog.get(id)!.pins, []);
  assert.deepEqual(must(await humanPin(engine, id, { reason: 'user', task: null }, yes)).pins.map((p) => p.reason), ['user']);
  const r2 = await humanUnpin(engine, id, 'user', null, no);
  assert.equal(!r2.ok && r2.error, 'not-approved'); assert.equal(engine.catalog.get(id)!.pins.length, 1);
  assert.deepEqual(must(await humanUnpin(engine, id, 'user', null, yes)).pins, []);
  let asked = false;
  const r3 = await humanPin(engine, 'NOPE', { reason: 'user', task: null }, () => { asked = true; return yes('', ''); });
  assert.equal(!r3.ok && r3.error, 'not-found'); assert.equal(asked, false);
});

test('store lock: a second holder waits; a held lock times a deadline-bound capture out; the CLI engine shares the catalog', async () => {
  const { engine, hub } = makeEngine();
  const root = initRepo('human-lock');
  writeFileSync(join(root, 'a'), 'a\n');
  const first = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const lockFile = `${engine.storeDir(first.repoId)}.lock`;
  const held = await acquireStoreLock(lockFile);                                  // e.g. the CLI mid-restore
  await assert.rejects(acquireStoreLock(lockFile, { timeoutMs: 100 }), LockTimeoutError);
  writeFileSync(join(root, 'a'), 'b\n');
  const r = await engine.capture({ trigger: trig(root), pin: null, deadlineMs: 200 });
  assert.equal(!r.ok && r.error, 'timeout');
  held.release();
  must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  const cli = engineForCli(hub, { migrations: M6_MIGRATIONS, gitEnv: testGitEnv(), validatePolicy: allowAll, diskMode: () => 'normal' });
  assert.equal(cli.engine.list().length, 2, 'CLI engine sees the daemon catalog');
  assert.equal(cli.engine.pendingRestore(first.worktree, 'a'), null);
});

test('engineForCli: never creates or migrates the database; refuses a schema version other than its own', async () => {
  const { makeTempRoot } = await import('../../../fixtures/src/tree.ts');
  const { openDb, userVersion } = await import('../../src/db.ts');
  const { MIGRATIONS } = await import('../../src/schema.ts');
  const { CliDatabaseError } = await import('../../src/snapshots/human.ts');
  const { existsSync } = await import('node:fs');
  const empty = makeTempRoot('cli-none');
  const opts = { validatePolicy: allowAll, diskMode: () => 'normal' as const };
  assert.throws(() => engineForCli(empty, { migrations: M6_MIGRATIONS, ...opts }), CliDatabaseError);
  assert.equal(existsSync(join(empty, 'db', 'aihub.sqlite')), false, 'not created');
  const older = makeTempRoot('cli-old');                       // an installed aihubd that has not migrated yet
  openDb(join(older, 'db', 'aihub.sqlite'), MIGRATIONS).close();
  assert.throws(() => engineForCli(older, { migrations: M6_MIGRATIONS, ...opts }), /restart or reinstall aihubd/);
  const check = openDb(join(older, 'db', 'aihub.sqlite'), MIGRATIONS);
  assert.equal(userVersion(check), MIGRATIONS.length, 'still the old version: the CLI did not migrate');
  check.close();
  const newer = makeTempRoot('cli-new');                       // aihubd newer than this CLI
  openDb(join(newer, 'db', 'aihub.sqlite'), M6_MIGRATIONS).close();
  assert.throws(() => engineForCli(newer, { migrations: MIGRATIONS, ...opts }), /update it/);
  const { db } = engineForCli(newer, { migrations: M6_MIGRATIONS, ...opts });
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1, "M3's pragmas");
  db.close();
});

test('cliDiskMode: the daemon\'s mode when it answers; read-only below minFreeBytes when it does not (review M11)', async () => {
  const { cliDiskMode } = await import('../../src/snapshots/human.ts');
  assert.equal(cliDiskMode('pinned-only', 1e12), 'pinned-only');
  assert.equal(cliDiskMode(null, 100 * 1024 * 1024), 'read-only');
  assert.equal(cliDiskMode(null, 50 * 1024 ** 3), 'normal');
});

test('human pin runs under the store lock (review I1): it waits for a holder instead of racing thinning', async () => {
  const { engine } = makeEngine();
  const root = initRepo('human-pinlock');
  writeFileSync(join(root, 'a'), 'a\n');
  const row = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null })).row;
  const held = await acquireStoreLock(`${engine.storeDir(row.repoId)}.lock`);
  let done = false;
  const p = humanPin(engine, row.id, { reason: 'user', task: null }, yes).then((r) => { done = true; return r; });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(done, false, 'pin waits while the lock is held');
  held.release();
  assert.deepEqual(must(await p).pins.map((x) => x.reason), ['user']);
});
```

**File: `packages/daemon/src/snapshots/human.ts`**

```ts
// packages/daemon/src/snapshots/human.ts — human-only snapshot actions (m10-functions §5, coordinator ruling after the
// M10 review, Critical 3): restore, pin and unpin are never RPC methods and never MCP tools. They run inside the `aihub`
// CLI process (`aihub restore …`, `aihub snapshot pin|unpin …`), which builds its own engine on the hub database and
// store, and only after an approval the CLI obtains from M5's `requireHumanApproval` (TTY, no agent ancestry, typed
// action + nonce). This module takes that approval as a callback so it stays testable; it never decides approval.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { err, ok } from '../../../core/src/contracts/snapshot.ts';
import type { PinInput, PinReason, Result, SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { openDb } from '../db.ts';
import { MIGRATIONS } from '../schema.ts';
import type { Migration } from '../schema.ts';
import { SnapshotEngine } from './engine.ts';
import type { DiskMode, EngineOptions } from './engine.ts';
import { loadSnapshotConfig } from './config.ts';
import { policySecretPatterns } from './policy.ts';
import type { CompiledPolicyValidator } from './policy.ts';
import type { RestorePreview, RestoreResult, RestoreTarget } from './restore.ts';

/** What the CLI passes in: M5 `requireHumanApproval(ctx, action, nonce)` wrapped as `(action, summary) → ok | error`. */
export type HumanApproval = (action: string, summary: string) => Result<{ method: string }, string> | Promise<Result<{ method: string }, string>>;

export const HUMAN_ONLY_ACTIONS = Object.freeze(['restore', 'snapshot-pin', 'snapshot-unpin'] as const);

export class CliDatabaseError extends Error {}

/** The CLI's own engine on the same database and stores; the store lock file serialises it with aihubd.
 *  The CLI never creates or migrates the database (M3 owner, version skew with an installed older aihubd): it checks
 *  `user_version` read-only first and refuses unless it equals this build's schema version; only aihubd migrates.
 *  It then opens through M3's `openDb`, so the connection has M3's pragmas (foreign keys, recursive triggers, busy
 *  timeout); with an equal version `openDb`'s migrate step is a no-op. */
export interface CliEngineOptions extends Partial<EngineOptions> {
  migrations?: readonly Migration[];
  /** M5 `validateCompiledPolicy` (required: the CLI's pre-restore capture must exclude the policy's secret patterns). */
  validatePolicy: CompiledPolicyValidator;
  /** From `cliDiskMode(...)`; default `read-only` would be unsafe to guess, so the caller decides. */
  diskMode: () => DiskMode;
}

/** The CLI's own engine on the same database and stores; the store lock file serialises it with aihubd.
 *  The CLI never creates or migrates the database (M3 owner, version skew with an installed older aihubd): it checks
 *  `user_version` read-only first and refuses unless it equals this build's schema version; only aihubd migrates.
 *  It then opens through M3's `openDb`, so the connection has M3's pragmas (foreign keys, recursive triggers, busy
 *  timeout); with an equal version `openDb`'s migrate step is a no-op. Policy secret patterns (review C2) and the
 *  quotas of `config/snapshots.json` (review M11) are loaded exactly as aihubd loads them. */
export function engineForCli(hubHome: string, o: CliEngineOptions): { engine: SnapshotEngine; db: DatabaseSync } {
  const migrations = o.migrations ?? MIGRATIONS;
  const want = migrations[migrations.length - 1].version;
  const file = join(hubHome, 'db', 'aihub.sqlite');
  if (!existsSync(file)) throw new CliDatabaseError('no hub database yet: start aihubd first');
  const probe = new DatabaseSync(file, { readOnly: true });
  let have: number;
  try { have = (probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; } finally { probe.close(); }
  if (have !== want) {
    throw new CliDatabaseError(`hub database schema v${have}, this aihub expects v${want}: ` +
      (have < want ? 'restart or reinstall aihubd so it migrates first' : 'this aihub is older than aihubd; update it'));
  }
  const cfg = loadSnapshotConfig(join(hubHome, 'config', 'snapshots.json'));
  const db = openDb(file, migrations);
  const { migrations: _m, validatePolicy, ...rest } = o;
  return { db, engine: new SnapshotEngine({ db, snapshotsDir: join(hubHome, 'snapshots'), hubHome,
    quotaRepoBytes: cfg.quotaRepoBytes, quotaTotalBytes: cfg.quotaTotalBytes, ...rest,
    secretPatterns: policySecretPatterns(join(hubHome, 'config'), validatePolicy) }) };
}

/** Disk mode for the CLI engine (review M11): the daemon's own mode when its `status` answers; otherwise `read-only`
 *  below `minFreeBytes` free (M3 default 256 MiB), else `normal`. */
export function cliDiskMode(daemonMode: DiskMode | null, freeBytes: number, minFreeBytes = 256 * 1024 * 1024): DiskMode {
  if (daemonMode !== null) return daemonMode;
  return freeBytes < minFreeBytes ? 'read-only' : 'normal';
}

export function summarisePreview(p: RestorePreview): string {
  const by = (a: string) => p.files.filter((f) => f.action === a).length;
  return `restore snapshot ${p.snapshot} → ${p.target.kind}: ${by('restore')} overwrite, ${by('create')} create, ` +
    `${by('unchanged')} unchanged, ${by('not-restorable')} not restorable, ${by('report-only')} report-only, ${by('blocked')} blocked`;
}

/** Preview (shown through `show`) → human approval → restore. Nothing is written unless approval succeeds. */
export async function humanRestore(engine: SnapshotEngine, req: { snapshot: string; target: RestoreTarget },
  o: { approve: HumanApproval; show: (p: RestorePreview) => void }):
  Promise<Result<RestoreResult, 'not-approved' | 'not-found' | 'integrity-failed' | 'target-exists' | 'target-outside-allowed' | 'git-failed' | 'preview-stale' | 'io-error'>> {
  const pv = await engine.preview(req);
  if (!pv.ok) return pv;
  o.show(pv.value);
  const a = await o.approve('restore', summarisePreview(pv.value));
  if (!a.ok) { engine.previews.delete(pv.value.token); return err('not-approved', a.error); }
  return engine.restore({ previewToken: pv.value.token });
}

export async function humanPin(engine: SnapshotEngine, id: string, p: PinInput, approve: HumanApproval): Promise<Result<SnapshotRow, 'not-approved' | 'not-found'>> {
  const row = engine.catalog.get(id);
  if (!row) return err('not-found', 'no such snapshot');
  const a = await approve('snapshot-pin', `pin snapshot ${id} (${p.reason}${p.task ? `, task ${p.task}` : ''})`);
  if (!a.ok) return err('not-approved', a.error);
  // under the store lock, so aihubd's thinning cannot plan around this pin and then delete the row (review I1)
  return engine.withStore(row.repoId, async () => engine.pin(id, p));
}

export async function humanUnpin(engine: SnapshotEngine, id: string, reason: PinReason, task: string | null, approve: HumanApproval): Promise<Result<SnapshotRow, 'not-approved' | 'not-found'>> {
  const row = engine.catalog.get(id);
  if (!row) return err('not-found', 'no such snapshot');
  const a = await approve('snapshot-unpin', `unpin snapshot ${id} (${reason}${task ? `, task ${task}` : ''})`);
  if (!a.ok) return err('not-approved', a.error);
  return engine.withStore(row.repoId, async () => engine.unpin(id, reason, task));
}

export { ok };
```

**File: `packages/daemon/test/snapshots/policy.test.ts`**

```ts
// packages/daemon/test/snapshots/policy.test.ts — review C2: the policy's `secretPatterns` reach the engine in aihubd
// (createSnapshotService) and in the CLI (engineForCli); an invalid policy refuses captures (no silent floor-only run).
// `standInValidate` mirrors only what M6 needs from M5's `validateCompiledPolicy` (the real one is injected in Task 6.11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { worktreeId } from '../../../core/src/ids.ts';
import { initRepo, testGitEnv } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { repoInfo } from '../../src/snapshots/store.ts';
import { engineForCli } from '../../src/snapshots/human.ts';
import { policySecretPatterns } from '../../src/snapshots/policy.ts';
import type { CompiledPolicyValidator } from '../../src/snapshots/policy.ts';
import { createSnapshotService } from '../../src/snapshots/service.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { M6_MIGRATIONS, makeEngine, must, trig } from './helpers.ts';

const standInValidate: CompiledPolicyValidator = (x) => {
  const o = x as { version?: unknown; secretPatterns?: unknown };
  return o && o.version === 1 && Array.isArray(o.secretPatterns) && o.secretPatterns.every((p) => typeof p === 'string')
    ? { ok: true, value: { secretPatterns: o.secretPatterns as string[] } } : { ok: false, error: 'invalid' };
};
const canary = 'LAB_CANARY_61_1';

function hubWithPolicy(body: string | null) {
  const made = makeEngine();
  mkdirSync(join(made.hub, 'config'), { recursive: true });
  if (body !== null) writeFileSync(join(made.hub, 'config', 'policy.compiled.json'), body);
  return made;
}

test('policy patterns: a custom pattern is excluded through the daemon service; its canary is in no store object', async () => {
  const cfg = makeTempRoot('polcfg');                    // the hub's config dir with a policy that adds one pattern
  writeFileSync(join(cfg, 'policy.compiled.json'), JSON.stringify({ version: 1, secretPatterns: ['*.lab-secret'] }));
  const { engine: eng } = makeEngine({ secretPatterns: policySecretPatterns(cfg, standInValidate) });
  const root = realpathSync.native(initRepo('pol-svc'));
  writeFileSync(join(root, 'token.lab-secret'), `${canary}\n`);
  writeFileSync(join(root, 'ok.txt'), 'fine\n');
  eng.catalog.db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('e'.repeat(64), 1, 'claude', 's', 'SessionStart', worktreeId(root), null, '{}', 'spool:events.ndjson', 0, 1);
  const svc = createSnapshotService({ engine: eng, db: eng.catalog.db });
  const caller = { identity: { app: 'claude', proven: true, sessionId: null }, callerProject: repoInfo(root).repoId };
  const res = { result: await svc.rpc['snapshots.capture']({ worktreePath: root }, { peer: null, connectionId: 1 }, caller) as { snapshot: string } };
  const report = (await eng.report(res.result.snapshot))!;
  assert.deepEqual(report.entries.find((e) => e.path === 'token.lab-secret')?.reasons, ['secret-pattern']);
  const row = eng.catalog.get(res.result.snapshot)!;
  assert.equal(storeGit(eng.storeDir(row.repoId), ['cat-file', '--batch-all-objects', '--batch']).includes(canary), false);
});

test('policy patterns: the CLI engine applies them too; an invalid policy refuses captures; a missing one means floors only', async () => {
  const { hub, engine } = hubWithPolicy(JSON.stringify({ version: 1, secretPatterns: ['*.lab-secret'] }));
  engine.catalog.db.close();
  const cli = engineForCli(hub, { migrations: M6_MIGRATIONS, gitEnv: testGitEnv(), validatePolicy: standInValidate, diskMode: () => 'normal' });
  const root = initRepo('pol-cli');
  writeFileSync(join(root, 'x.lab-secret'), `${canary}\n`);
  const r = must(await cli.engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(r.report.entries.find((e) => e.path === 'x.lab-secret')?.class, 'excluded');
  writeFileSync(join(hub, 'config', 'policy.compiled.json'), '{"version": 1, "secretPatterns": "oops"}');
  writeFileSync(join(root, 'y.txt'), 'y\n');
  const bad = await cli.engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!bad.ok && bad.error, 'policy-invalid');
  writeFileSync(join(hub, 'config', 'policy.compiled.json'), 'not json');
  const bad2 = await cli.engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!bad2.ok && bad2.error, 'policy-invalid');
  const none = policySecretPatterns(join(hub, 'no-such-config'), standInValidate);
  assert.deepEqual(none(), [], 'missing policy file → M2 default = floor list only (secretMatcher adds the floors)');
});
```

- [ ] **Step 1:** write the files. **Mutation check:** in `recheck` replace `again.value.token !== token` with
  `false` → "a change after the preview makes the token stale" fails. Restore.
- [ ] **Step 2:** `node --test packages/daemon/test/snapshots/restore.test.ts packages/daemon/test/snapshots/human.test.ts packages/daemon/test/snapshots/policy.test.ts` → `ℹ pass 17`.
  Fix round 1: a symlinked parent or a directory in the way is `blocked` (never written, nothing created outside the
  worktree); a failure part-way names the paths already written (I10); human pin/unpin run under the store lock (I1);
  the CLI engine loads the policy patterns and `config/snapshots.json`, and `cliDiskMode` defaults to `read-only` below
  `minFreeBytes` when the daemon does not answer (C2, M11); a custom policy pattern is excluded through the daemon
  service and the CLI engine, its canary absent from every store object, and an invalid policy refuses captures (C2).
- [ ] **Step 3: Commit:** `test(daemon): M6 restore preview/apply, stale tokens, targets, new-branch, M7 hooks`.

`pendingRestore` keeps a path marked for `RESTORE_MARK_MS` (15 s) after the write so late FS batches are still
attributed to `hub-restore` (M7 request M7-Q2).

---

## Task 6.9: Bundle backup and independence (master plan 6.7, 6.8)

**File: `packages/daemon/test/snapshots/independence.test.ts`**

```ts
// packages/daemon/test/snapshots/independence.test.ts — master plan 6.8 (independence) and 6.7 (bundle backup).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, randomTree } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { pruneBundles, verifyBundle } from '../../src/snapshots/bundle.ts';
import { NO_PRE_RESTORE_NOTE } from '../../src/snapshots/restore.ts';
import { makeEngine, must, trig } from './helpers.ts';

test('independence (6.8): with the source repo gone (gc, objects moved away, repo moved away), every snapshot is RESTORED into a new directory, byte-exact with exec bits (review C1)', async () => {
  const { engine } = makeEngine();
  const cases: { id: string; exp: ReturnType<typeof randomTree> }[] = [];
  for (let seed = 900; seed < 905; seed++) {
    const exp = randomTree(seed, { maxFiles: 40 });
    const r = must(await engine.capture({ trigger: trig(exp.root), pin: null, deadlineMs: null }));
    cases.push({ id: r.row.id, exp });
    git(exp.root, ['gc', '-q', '--prune=now']);
    renameSync(join(exp.root, '.git', 'objects'), join(exp.root, '.git', 'objects-moved-away'));
    mkdirSync(join(exp.root, '.git', 'objects'));
    renameSync(exp.root, `${exp.root}-moved-away`);
  }
  let restored = 0;
  for (const { id, exp } of cases) {
    assert.equal(existsSync(exp.root), false);
    assert.equal(await engine.verify(id), 'ok');
    const out = join(makeTempRoot('indep'), 'out');
    const pv = must(await engine.preview({ snapshot: id, target: { kind: 'new-worktree', path: out } }));
    const res = must(await engine.restore({ previewToken: pv.token }));
    assert.equal(res.preRestoreSnapshot, null); assert.equal(res.note, NO_PRE_RESTORE_NOTE);
    for (const [p, f] of exp.protected) {
      assert.ok(readFileSync(join(out, p)).equals(f.content), `seed ${exp.seed}: ${p}`);
      assert.equal((lstatSync(join(out, p)).mode & 0o100) !== 0, f.exec, `seed ${exp.seed}: exec ${p}`);
    }
    for (const [p, t] of exp.symlinks) assert.equal(readlinkSync(join(out, p)), t);
    restored++;
  }
  assert.equal(restored, cases.length, '100 %');
});

test('bundle (6.7): a fresh hub home rebuilt from the bundle alone restores every snapshot byte-exact (review I7)', async () => {
  const { engine } = makeEngine();
  const exp = randomTree(77, { maxFiles: 30 });
  const r1 = must(await engine.capture({ trigger: trig(exp.root), pin: { reason: 'user', task: null }, deadlineMs: null }));
  writeFileSync(join(exp.root, 'later.txt'), 'later\n');
  const r2 = must(await engine.capture({ trigger: trig(exp.root), pin: null, deadlineMs: null }));
  const dest = makeTempRoot('bundles');
  const path = await engine.backup(r1.row.repoId, dest);
  verifyBundle(path);
  const { engine: fresh } = makeEngine();                     // hub home lost: new DB, no stores
  assert.equal(await fresh.importBundle(path, r1.row.repoId), 2);
  assert.deepEqual(fresh.catalog.get(r1.row.id)!.pins.map((p) => p.reason), ['user'], 'pins come back with the catalog');
  for (const [row, extra] of [[r1.row, null], [r2.row, 'later.txt']] as const) {
    assert.equal(await fresh.verify(row.id), 'ok');
    const out = join(makeTempRoot('fromBundle'), 'out');
    const pv = must(await fresh.preview({ snapshot: row.id, target: { kind: 'new-worktree', path: out } }));
    must(await fresh.restore({ previewToken: pv.token }));
    for (const [p, f] of exp.protected) assert.ok(readFileSync(join(out, p)).equals(f.content), p);
    if (extra) assert.equal(readFileSync(join(out, extra), 'utf8'), 'later\n');
  }
});

test('bundle: the last N bundles of a repo are kept; other files in the backup dir are never touched', () => {
  const dest = makeTempRoot('prune');
  const repo = 'a'.repeat(64);
  for (const d of ['20261101', '20261102', '20261103']) writeFileSync(join(dest, `${repo}-${d}.bundle`), 'x');
  writeFileSync(join(dest, `${'b'.repeat(64)}-20261101.bundle`), 'other repo');
  writeFileSync(join(dest, 'notes.txt'), 'user file');
  assert.deepEqual(pruneBundles(dest, repo, 2), [`${repo}-20261101.bundle`]);
  assert.deepEqual(readdirSync(dest).sort(), [`${repo}-20261102.bundle`, `${repo}-20261103.bundle`, `${'b'.repeat(64)}-20261101.bundle`, 'notes.txt'].sort());
});
```

- [ ] **Step 1:** write the file. **Mutation check** (verified): make `ensureStore` write `objects/info/alternates`
  before `checkStore` → capture tests fail with `store-refused`; the store is checked on every open. Restore.
- [ ] **Step 2:** `node --test packages/daemon/test/snapshots/independence.test.ts` → `ℹ pass 3`.
- [ ] **Step 3: Commit:** `test(daemon): M6 independence from the source repo and bundle backup/restore`.

Independence is proven by **applying** a restore (fix round 1, C1): the source repo is gc'd, its `objects` dir is moved
away and replaced by an empty one, then the whole repo is moved away; every snapshot still verifies, and a
`new-worktree` restore of it is compared byte by byte (and exec bit by exec bit, symlinks by link text) with the
generator's expected files. No pre-restore snapshot is needed for that target (`preRestoreSnapshot: null` + note).
The bundle test rebuilds a **fresh hub home** (new database, no stores) from the bundle alone with
`engine.importBundle` — the catalog travels inside the bundle (`refs/snap-catalog`) — and restores every snapshot
byte-exact (I7). Bundle pruning keeps the newest 7 per repo and touches no other file in the backup dir.

---

## Task 6.10: Risky "snapshot then allow" (spec §4.1 named exception; contract §9)

**File: `packages/daemon/test/snapshots/sync.test.ts`**

```ts
// packages/daemon/test/snapshots/sync.test.ts — the risky "snapshot then allow" path (contract §9): a deadline aborts
// the capture with `timeout` and leaves no row and no ref; the stat cache makes a warm capture of an unchanged 10 k-file
// tree fast. AIHUB_BENCH=1 prints p50/p95/p99/max for the M2 2.11 named-exception rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRepo, git, sparseFile } from '../../../fixtures/src/git-trees.ts';
import { TOO_LARGE_NOT_HASHED } from '../../src/snapshots/capture.ts';
import { writeInside } from '../../../fixtures/src/tree.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { makeEngine, must, trig } from './helpers.ts';

function bigTree(label: string, files: number): string {
  const root = initRepo(label);
  for (let i = 0; i < files; i++) writeInside(root, `d${i % 100}/f${i}.txt`, `file ${i}\n`.repeat(20));
  return root;
}

test('sync: the deadline is wall-clock: a cold 3 000-file capture with 5 ms returns timeout within deadline + 100 ms, records nothing (review I3)', async () => {
  const { engine } = makeEngine();
  const root = bigTree('sync-timeout', 3000);
  const t0 = Date.now();
  const r = await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: 5, startedAt: t0 });
  const elapsed = Date.now() - t0;
  assert.equal(!r.ok && r.error, 'timeout');
  assert.ok(elapsed <= (STRICT ? 105 : 1000), `returned after ${elapsed} ms`);
  assert.equal(engine.list().length, 0);
  const ok = must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null }));
  const refs = storeGit(engine.storeDir(ok.row.repoId), ['for-each-ref', '--format=%(refname)']).toString().trim().split('\n');
  assert.equal(refs.length, 2, 'no ref left over from the aborted capture');
});

test('sync: a deadline-bound capture does not hash a too-large file (size only, noted); a normal capture does (review I3)', async () => {
  const { engine } = makeEngine();
  const root = initRepo('sync-large');
  sparseFile(join(root, 'big.bin'), 300 * 1024 * 1024);
  writeFileSync(join(root, 'a.txt'), 'a\n');
  const t0 = Date.now();
  const r = must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: 1400, startedAt: t0 }));
  assert.ok(Date.now() - t0 < (STRICT ? 1500 : 5000));
  const e = r.report.entries.find((x) => x.path === 'big.bin')!;
  assert.deepEqual([e.sha256, e.note, e.size], [null, TOO_LARGE_NOT_HASHED, 300 * 1024 * 1024]);
  writeFileSync(join(root, 'a.txt'), 'b\n');
  const r2 = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.match(r2.report.entries.find((x) => x.path === 'big.bin')!.sha256 ?? '', /^[0-9a-f]{64}$/);
});

test('sync: a deadline that passed before the capture started (RPC receipt) is refused at once', async () => {
  const { engine } = makeEngine();
  const root = initRepo('sync-late');
  writeFileSync(join(root, 'a.txt'), 'a\n');
  const r = await engine.capture({ trigger: trig(root, 'risky-sync'), pin: null, deadlineMs: 1400, startedAt: Date.now() - 2000 });
  assert.equal(!r.ok && r.error, 'timeout');
});

test('sync: a warm capture of a 10 k-file tree with one changed file is much faster than cold (stat cache); ≤ 1.5 s when AIHUB_TIMING=1', { timeout: 120_000 }, async () => {
  const { engine } = makeEngine();
  const root = bigTree('sync-warm', 10_000);
  // files must be older than the 2 s racy-mtime guard when the cache entry is taken, or the next capture re-reads them
  await new Promise((r) => setTimeout(r, 2100));
  const cold = must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));   // fills the stat cache
  writeFileSync(join(root, 'd1', 'f1.txt'), 'changed\n');
  const r = must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null },
    deadlineMs: STRICT ? 1400 : null }));
  assert.ok(r.durationMs < cold.durationMs / 2, `warm ${r.durationMs} ms vs cold ${cold.durationMs} ms`);
  if (STRICT) assert.ok(r.durationMs < 1500, `warm 10 k capture took ${r.durationMs} ms`);
});

/** Strict wall-clock assertions only on an idle machine (`AIHUB_TIMING=1`, Task 6.10 step 1b); the default suite runs
 *  ~60 test files in parallel, where an honest deadline correctly fails closed. Loose bounds still apply by default. */
const STRICT = process.env.AIHUB_TIMING === '1';

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)];

test('bench (AIHUB_BENCH=1): risky-sync rows — small repo, 10 k files, 20 × 50 MiB untracked; cold and warm', { skip: process.env.AIHUB_BENCH !== '1', timeout: 30 * 60_000 }, async () => {
  const rows: Record<string, number[]> = {};
  const runs = Number(process.env.AIHUB_BENCH_RUNS ?? '30');
  const cases: [string, () => string][] = [
    ['small (20 files)', () => bigTree('bench-small', 20)],
    ['10k files', () => bigTree('bench-10k', 10_000)],
    ...(process.env.AIHUB_BENCH_1G === '1' ? [['1 GiB untracked (20 x 50 MiB)', () => { const r = initRepo('bench-1g'); for (let i = 0; i < 20; i++) writeFileSync(join(r, `blob${i}.bin`), randomBytes(50 * 1024 * 1024)); return r; }] as [string, () => string]] : []),   // leaves ~2 GiB of temp data per run: opt-in only
  ];
  for (const [name, make] of cases) {
    const cold: number[] = []; const warm: number[] = [];
    const coldRuns = name.startsWith('1 GiB') ? 3 : Math.min(runs, 10);
    for (let i = 0; i < coldRuns; i++) {
      const { engine } = makeEngine();                                                     // fresh store + empty cache = cold
      const root = make();
      cold.push(must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null })).durationMs);
      if (i === 0) {
        await new Promise((r) => setTimeout(r, 2100));
        for (let k = 0; k < runs; k++) {
          writeFileSync(join(root, `touch-${k}.txt`), `${k}\n`);
          warm.push(must(await engine.capture({ trigger: trig(root, 'risky-sync'), pin: { reason: 'pre-risky-command', task: null }, deadlineMs: null })).durationMs);
        }
      }
    }
    rows[`${name} cold`] = cold; rows[`${name} warm`] = warm;
  }
  const lines = Object.entries(rows).map(([k, v]) => `${k}: n=${v.length} p50=${pct(v, 50)} p95=${pct(v, 95)} p99=${pct(v, 99)} max=${Math.max(...v)} ms ${pct(v, 99) <= 1500 ? 'OK' : 'MISS (fallback: deny risky-snapshot-failed)'}`);
  console.log(lines.join('\n'));
  void git;
});

test('bench (AIHUB_BENCH=1): end-to-end through the RPC handler, and an aged store with fsck running (reviews M7, I4)', { skip: process.env.AIHUB_BENCH !== '1', timeout: 30 * 60_000 }, async () => {
  const { createSnapshotService } = await import('../../src/snapshots/service.ts');
  const { handleLine } = await import('../../src/rpc.ts');
  const { worktreeId } = await import('../../../core/src/ids.ts');
  const { realpathSync } = await import('node:fs');
  const runs = Number(process.env.AIHUB_BENCH_RUNS ?? '30');
  const aged = Number(process.env.AIHUB_BENCH_AGED ?? '200');
  const { engine } = makeEngine();
  const root = realpathSync.native(bigTree('bench-aged', 2000));
  engine.catalog.db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('e'.repeat(64), 1, 'claude', 's', 'SessionStart', worktreeId(root), null, '{}', 'spool:events.ndjson', 0, 1);
  for (let i = 0; i < aged; i++) {                               // age the store: `aged` snapshots, one changed file each
    writeFileSync(join(root, `d${i % 100}`, `f${i}.txt`), `aged ${i}\n`);
    must(await engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  }
  const svc = createSnapshotService({ engine, db: engine.catalog.db, riskySync: true, syncPinsPerDay: 1_000_000 });
  const once = async (k: number) => {
    writeFileSync(join(root, `touch-${k}.txt`), `${k}\n`);
    const t0 = Date.now();
    const res = JSON.parse(await handleLine(JSON.stringify({ v: 1, id: k, method: 'snapshots.sync', params: { worktreePath: root,
      worktreeId: worktreeId(root), session: { app: 'claude', sessionId: 's' }, class: 'git-reset-hard' } }), svc.rpc));
    return { ms: Date.now() - t0, ok: !!res.result };
  };
  const idle: number[] = []; let idleFail = 0;
  for (let k = 0; k < runs; k++) { const r = await once(k); idle.push(r.ms); if (!r.ok) idleFail++; }
  const busy: number[] = []; let busyFail = 0;
  const fsck = engine.fsck(engine.list({ limit: 1 })[0].repoId);         // releases the lock between snapshots
  for (let k = runs; k < 2 * runs; k++) { const r = await once(k); busy.push(r.ms); if (!r.ok) busyFail++; }
  const f = await fsck;
  const line = (n: string, v: number[], fails: number) => `${n}: n=${v.length} p50=${pct(v, 50)} p95=${pct(v, 95)} p99=${pct(v, 99)} max=${Math.max(...v)} ms, timeouts=${fails} ${pct(v, 99) <= 1500 && fails === 0 ? 'OK' : 'MISS (fallback: deny risky-snapshot-failed)'}`;
  console.log([line(`rpc end-to-end, aged store (${aged} snapshots, 2 000 files), idle`, idle, idleFail),
    line(`rpc end-to-end, aged store, during fsck (fsck ok=${f.ok})`, busy, busyFail)].join('\n'));
});
```

- [ ] **Step 1:** write the file; `node --test packages/daemon/test/snapshots/sync.test.ts` → `ℹ pass 4`, `ℹ skipped 2`.
  (Fix round 1 also found that the old warm test never exercised the stat cache: the tree was written < 2 s before the
  cold capture, so the racy guard re-read every file. The test now lets the files age first and asserts warm < cold / 2.)
  The deadline is wall-clock from RPC receipt and enforced inside the synchronous scan (fix round 1, I3): a 5 ms
  deadline on a cold 3 000-file tree returns `timeout` within 105 ms (asserted); a 300 MiB file is not hashed in a
  deadline-bound capture (size only, `note`); a deadline already past at receipt is refused at once. The default suite
  (≈ 60 test files in parallel) uses loose wall-clock bounds, because an honest deadline correctly fails closed under
  that load (seen in scratch: the warm 10 k capture returned `timeout` inside `check.sh`).
- [ ] **Step 1b (idle machine):** `AIHUB_TIMING=1 node --test packages/daemon/test/snapshots/sync.test.ts` → strict
  bounds: 5 ms deadline → `timeout` ≤ 105 ms; warm 10 k-file capture < 1.5 s and < half the cold one (passed 3/3 in
  scratch at load average ≈ 11). Note the racy-mtime guard: files younger than 2 s when their cache entry is taken are
  re-read once, so the first warm capture after a freshly written tree costs a cold one (that is the 10 k warm p99 below).
- [ ] **Step 2 (benchmark, background):** `AIHUB_BENCH=1 node --test --test-name-pattern=bench packages/daemon/test/snapshots/sync.test.ts`
  (rows: small / 10 k files cold and warm; RPC end-to-end through `handleLine` on an aged store of 200 snapshots,
  idle and while `fsck` runs — reviews M7, I4).
  The 1 GiB row is opt-in (`AIHUB_BENCH_1G=1`): it leaves ≈ 2 GiB of temp data per run, and cleanup needs the standing
  temp-cleanup approval (M2 decision 9 pattern). Report p50/p95/p99/max per row; a row whose p99 exceeds 1500 ms is
  listed by name with its fallback (deny `risky-snapshot-failed`).
- [ ] **Step 2b (precondition of switching, review I3):** the 1 GiB row (cold) must be run and green before Nilay is
  asked to switch the default.
- [ ] **Step 3: Contract bumps (requests, not implemented here):** M2 `riskyAction` gains `snapshot-then-allow`, new
  reason `risky-snapshot-failed`, new flag `snapshot:<ulid>`; the Swift hook calls `snapshots.sync` with a 1500 ms total
  budget and fails closed (contract §9). That Swift change belongs to an M2 follow-up plan and is implemented only
  after Nilay approves switching the default.
- [ ] **Step 4: Commit:** `test(daemon): M6 risky-sync deadline and benchmark`.

Measured in scratch (n is small; the M2 2.11 harness repeats with 1000 runs): small repo cold p99 106 ms, warm p99 84 ms; 10 k files cold p50 1065 / p99 1157 ms, warm p50 149 /
p99 936 ms; RPC end-to-end (receipt → reply through `handleLine`) on an aged store of 200 snapshots × 2 000 files: idle
p50 126 / p99 156 ms, during a concurrent `fsck` p50 170 / p99 450 ms, 0 timeouts in 60 calls. 1 GiB row: not run.

**Residual (I3):** captures still run on aihubd's thread. Every loop checks the deadline and yields every 100 files,
and every child process gets the remaining time as its timeout, but a single file read (≤ 50 MiB) or one batch of
`xattr`/`ls` (200 paths) is not interruptible. Moving the scan into a worker thread is a follow-up if the M2 2.11
1000-run harness shows tail latency from it.

---

## Task 6.11: Daemon wiring (modifies M3 files — NOT verified in scratch)

These edits touch M3-owned files and can only be tested once M3 is merged. The code below follows the M3 plan
(9e0af1a, v5) and is **unverified**.

- [ ] **Step 1: Migration** (m3-interfaces v5 migration-append rule). In `packages/daemon/src/schema.ts` append the M6
  migration with the **next free version number at implementation time** (shown as 2; M4/M5 may append first; the
  agreed order with M7/M8 is M6 → M7 → M8) and list the number in the contracts:
  ```ts
  import { M6_MIGRATION_SQL } from './snapshots/catalog.ts';
  export const MIGRATIONS: readonly Migration[] = Object.freeze([{ version: 1, sql: V1 }, { version: 2, sql: M6_MIGRATION_SQL }]);
  ```
  Add `test/fixtures/schema-v<N>.sql` (what `schemaSql` returns for a fresh DB at that version) and a `db.test.ts`
  case that migrates up from the v1 fixture.
- [ ] **Step 2: Component RPC.** Nothing to change in `daemon.ts`: M3 v6 registers `DaemonComponent.rpc` methods and
  passes `ctx`; M10's `guardComponents` / `assertHandlerSet` enforce the §5a table and `wrapComponentMethod` adds
  `caller`. Register each of `SNAPSHOT_SOCKET_METHODS` through the wrapper. Daemon-level tests: all four answer after
  start (`unavailable` before); `snapshots.sync` → `policy-denied` (`not-enabled`) by default; a caller from another
  project gets `not-found` from `list`/`report`/`capture`; `snapshots.restoreApply` / `snapshots.pin` are
  `unknown-method`.
- [ ] **Step 2b: CLI (M10 owns `packages/cli`).** `aihub restore SNAPSHOT (--files P… | --to-dir PATH | --to-branch NAME)`
  and `aihub snapshot pin|unpin ID --reason R [--task T]` call
  `engineForCli(hubHome, { validatePolicy: validateCompiledPolicy, diskMode: () => cliDiskMode(statusMode, statfsFree) })`
  (refuses with
  `CliDatabaseError` when aihubd has not run or the schema versions differ; print its message) and `humanRestore` /
  `humanPin` / `humanUnpin`, with `approve = (action, summary) => requireHumanApproval(ctx, action, nonce)` (M5 §7) after
  printing the summary and every preview row (path, class, reasons, action, diff). `statusMode` =
  `components.disk.mode` from the daemon's `status` when the socket answers, else null (then `read-only` below M3's
  `minFreeBytes`). AIHub.app's path to these actions: m10-functions v3 §5b (proposal, decided in M13).
- [ ] **Step 3: `hubComponents`.** In `services.ts`, after the disk monitor:
  ```ts
  const cfg = loadSnapshotConfig(join(ctx.paths.config, 'snapshots.json'));
  let engine: SnapshotEngine | null = null;
  const disk = createDiskMonitor({ ..., quotaUsage: () => engine?.quotaUsage() ?? 0 });
  engine = new SnapshotEngine({ db, snapshotsDir: ctx.paths.snapshots, hubHome: ctx.paths.home, now: ctx.now,
    diskMode: () => disk.mode(), quotaRepoBytes: cfg.quotaRepoBytes, quotaTotalBytes: cfg.quotaTotalBytes,
    secretPatterns: policySecretPatterns(ctx.paths.config, validateCompiledPolicy),   // M5; fail closed (D21)
    log: (l, m, f) => ctx.log.log(l, m, f) });
  const snapshots = createSnapshotService({ engine, db, now: ctx.now, backupDir: () => cfg.backupDir,
    riskySync: approvedInfra.has('snapshots.sync'),        // m10 v5 §5a: registered always; refused until Nilay approves
    log: (l, m, f) => ctx.log.log(l, m, f) });
  return [dbComponent, disk, ingest, reconciler, snapshots];
  ```
  Captures obey `disk.canWrite()` through the engine's `diskMode` (`read-only` → `degraded-paused`). A
  `SnapshotConfigError` stops only the snapshot component (log line), never the daemon.
- [ ] **Step 4: Crash harness (M3 open item O4):** add a `snapshot` workload to `crash.test.ts` (kill -9 during
  capture ×200) → `PRAGMA integrity_check` ok, every catalog row's refs exist, orphan refs (no row) are listed by
  `engine.fsck` and dropped at the next thinning (both implemented and unit-tested in Task 6.6; the crash run itself
  needs M3's harness).
- [ ] **Step 5:** `sh scripts/check.sh` green; commit `feat(daemon): wire the M6 snapshots component into aihubd`.

---

## Task 6.12: Structural checks, full suite, acceptance

**File: `packages/daemon/test/snapshots/structural.test.ts`**

```ts
// packages/daemon/test/snapshots/structural.test.ts — source-level guarantees: the engine never runs a git command that
// writes the source repo's index or working tree outside restore; fixtures keep child_process to git-trees.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const src = new URL('../../src/snapshots/', import.meta.url);
const files = readdirSync(src).filter((f) => f.endsWith('.ts'));

/** Every git call in a source file, with its full argument text (balanced parentheses, review M6). */
function gitCalls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(?:gitSync|gitText|gitStream|storeGit)\(/g)) {
    let depth = 0; let i = m.index! + m[0].length - 1;
    for (; i < text.length; i++) { if (text[i] === '(') depth++; else if (text[i] === ')' && --depth === 0) break; }
    out.push(text.slice(m.index!, i + 1));
  }
  return out;
}
const fileText = (f: string) => readFileSync(new URL(f, src), 'utf8');

test('structural: no git subcommand that writes a worktree or its index in the snapshot engine', () => {
  let calls = 0;
  for (const f of files) {
    for (const call of gitCalls(fileText(f))) {
      calls++;
      for (const bad of ['add', 'status', 'stash', 'checkout', 'reset', 'commit', 'clean', 'rm', 'restore', 'switch', 'merge']) {
        assert.equal(call.includes(`'${bad}'`), false, `${f}: git ${bad} in ${call.slice(0, 100)}`);
      }
    }
  }
  assert.ok(calls >= 40, `inspected ${calls} git calls`);
});

test('structural: every git call names its repo: SOURCE_FLAGS (source) or --git-dir (store) or init/bundle/storeGit', () => {
  for (const f of files.filter((x) => x !== 'git.ts')) {
    for (const call of gitCalls(fileText(f))) {
      if (call.startsWith('storeGit(') || call.startsWith('gitStream(')) { if (call.startsWith('gitStream(')) assert.match(call, /'--git-dir'/, `${f}: ${call.slice(0, 80)}`); continue; }
      const args = call.slice(call.indexOf('[') + 1);
      assert.ok(/^\.\.\.SOURCE_FLAGS|^'--git-dir'|^'init'|^'bundle'/.test(args), `${f}: git call without SOURCE_FLAGS/--git-dir: ${call.slice(0, 80)}`);
      if (args.startsWith("'--git-dir'") || args.startsWith("'init'") || args.startsWith("'bundle'")) assert.match(call, /STORE_ENV|env\b/, `${f}: store call without STORE_ENV: ${call.slice(0, 80)}`);
    }
  }
});

test('structural: index-writing git calls (read-tree, update-index, write-tree, checkout-index) always use a private GIT_INDEX_FILE (review M6)', () => {
  for (const f of files) {
    const text = fileText(f);
    const envDefs = [...text.matchAll(/const env = ([^;]*);/g)].map((m) => m[1]);
    for (const call of gitCalls(text)) {
      if (!/'(read-tree|update-index|write-tree|checkout-index)'/.test(call)) continue;
      assert.match(call, /\benv\b/, `${f}: ${call.slice(0, 80)} has no env`);
      assert.ok(envDefs.length > 0 && envDefs.every((d) => d.includes('GIT_INDEX_FILE')), `${f}: every env used with index commands sets GIT_INDEX_FILE`);
    }
  }
});

test('structural: product snapshot code never creates temp dirs in $TMPDIR (review I9)', () => {
  for (const f of files) {
    const text = fileText(f);
    assert.equal(/mkdtemp|tmpdir\(/.test(text), false, f);
  }
});

test('structural: only packages/fixtures/src/git-trees.ts imports node:child_process among fixtures; no Math.random in fixtures', () => {
  const fx = new URL('../../../fixtures/src/', import.meta.url);
  for (const f of readdirSync(fx).filter((x) => x.endsWith('.ts'))) {
    const text = readFileSync(new URL(f, fx), 'utf8');
    if (f !== 'git-trees.ts') assert.equal(text.includes('node:child_process'), false, f);
    assert.equal(text.includes('Math.random'), false, f);
  }
});

test('structural: human-only actions never reach the socket (m10-functions §5)', () => {
  const text = readFileSync(new URL('service.ts', src), 'utf8');
  const block = text.slice(text.indexOf('const rpc: Record<string, SnapshotRpcHandler> = {'), text.indexOf('return {', text.indexOf('const rpc: Record')));
  assert.ok(block.length > 500, 'found the rpc map');
  for (const bad of ['engine.pin', 'engine.unpin', 'engine.preview', 'engine.restore', 'human.ts', 'releaseTaskPins']) {
    assert.equal(block.includes(bad), false, `socket rpc uses ${bad}`);
  }
  assert.equal(text.includes("from './human.ts'"), false);
});
```

- [ ] **Step 1:** write the file; `node --test packages/daemon/test/snapshots/structural.test.ts` → `ℹ pass 6`
  (git calls parsed with balanced parentheses; index-writing commands always use a private `GIT_INDEX_FILE`; product
  code never creates temp dirs in `$TMPDIR`; human-only actions never on the socket).
- [ ] **Step 2:** `sh scripts/check.sh` → green (fresh `main` + plan extraction + M3 v6 stand-ins, node part: 58 files, 405 tests, 403 pass, 0 fail, 2 skipped (opt-in benchmarks); M6 alone 90 pass + 2 skipped in 18 files).
- [ ] **Step 3:** long runs in the background: 500 random trees (Task 6.4 step 4) and the benchmark (Task 6.10 step 2);
  record both in the M6 report.
- [ ] **Step 4:** coverage report sanity on the hub's own repo is **not** done (real repo): lab repos only.
- [ ] **Step 5 (STOP, Nilay):** lab acceptance "capture rate of agent edits ≥ 99 % in M0-style lab runs" needs real
  Claude/Codex sessions in `~/Developer/aihub-lab` with an approved launch budget (proposal: Claude 3 haiku sessions,
  Codex 3, smoke first; capture rate = edits whose post-edit content appears in a snapshot / agent edits in the spool).
- [ ] **Step 6:** commit `test(daemon): M6 structural checks`.

---

## M6 acceptance (master plan) → evidence

| Criterion | Evidence |
|---|---|
| Exact restore 100 % for protected files | random trees 500/500 (Task 6.4), row tests, applied independence restore 5/5 (6.9) |
| Every excluded and partially recoverable class behaves and is reported as §5.1 says | 19 row tests (Task 6.4) + contract goldens (6.1) |
| Capture rate of agent edits ≥ 99 % in lab runs | **STOP** — Task 6.12 step 5, needs Nilay's launch approval |
| Quotas respected; pinned never deleted | degraded + retention tests (6.6), incl. estimate-before-write and the pin-vs-thinning race |
| Integrity: corrupted object detected | 6.7 |
| Bundle verifies and restores | 6.9: fresh hub home from the bundle alone, applied restores byte-exact |
| Independence 100 % | 6.9 |
| Risky-sync ≤ 1.5 s p99 (named exception) | 6.10 bench; switching the default is Nilay's decision |

## Dependencies

M2 merged (spool → events), M3 merged at v5 (schema, db, rpc, daemon, disk), M4 Task 4.0 merged (fixtures lib), M5
Task 5.1 merged before Task 6.11 (`validateCompiledPolicy`). Consumers:
M7 (`blobsOf` for revert detection, `pendingRestore` for hub-restore attribution, `scheduler.notifyFsChange` on every batch/rescan; m7-attribution draft v2), M8 (`releaseTaskPins`,
`RepoId` for `tasks.repo`), M9 (`capture` with `takeover` + `handoff` pin; freshness "tree differs from last snapshot"
via `catalog.latest` + capture `unchanged`), M10/M13 (the four `snapshots.*` socket methods through
`wrapComponentMethod`, m10-functions v5 §5a; human-only `humanRestore`/`humanPin`/`humanUnpin` from the `aihub` CLI,
§5), M11 (`lease-change` capture).

## Approval gates

1. M6 implementation (Nilay).
1b. Every restore, pin and unpin at run time: `requireHumanApproval` (the human at the TTY), never an agent.
2. Switching `riskyAction` default to `snapshot-then-allow` and the M2 Swift change (Nilay; after M6 acceptance).
3. Lab acceptance model launches (Nilay; budget per Task 6.12 step 5).
4. Disk-image tests (real ENOSPC / full volume) — STOP until Nilay approves an image.
5. The 1 GiB benchmark row and temp cleanup after it (standing approval pattern of M2 decision 9); a precondition of
   gate 2.
2b. Enabling `snapshots.sync` (`riskySync` from M10's `approvedInfra`; until then it answers `policy-denied:
    not-enabled`): same decision as gate 2.
6. A `backupDir` on another volume is user configuration, off by default.

## Unresolved technical risks

| # | Risk | Mitigation |
|---|---|---|
| R1 | `/usr/bin/xattr` and `/bin/ls -le` output formats may change with macOS | batched parsing in argument order; a path containing a newline is probed alone; a format change shows up as missing xattr/acl reasons in the row tests |
| R2 | Stat-cache racy window: a file rewritten within the same mtime tick could be missed | 2 s racy guard (entries younger than 2 s are re-read); unstable detection on every read |
| R3 | Very large first captures (GBs of untracked data) hold the store lock for minutes | the quota estimate refuses unpinned captures that would cross the quota before writing; `risky-sync` has a wall-clock deadline and fails closed; periodic captures coalesce |
| R4 | Restore writes `.aihub-restore-<pid>-<ms>` temp files next to targets; a crash between write and rename leaves one | name is fixed-prefix and listed by the next preview as an untracked file; never auto-deleted |
| R5 | `new-branch` restore fetches snapshot objects into the source repo (objects + one ref) | explicit user action through a preview token; documented in contract §4 |
| R6 | Migration number collides with M5/M8 migrations | `m6Migration(version)` takes the number at merge time; coordinator orders merges |
| R7 | Unicode: names are stored NFC (git `precomposeUnicode`); an NFD name restores as NFC | APFS lookup is normalization-insensitive; standing note `names` |
| R8 | `com.apple.provenance` ignored (D5): a user-meaningful attribute with that name would not be reported | the name is Apple-internal |
| R9 | Human-only separation is best effort: a same-uid process can fake a TTY or re-parent (M5 §7.4, m10 §1) | OS isolation (L3) for real separation; the hub never claims more |
| R10 | `snapshots.sync` is agent-reachable and pins (`pre-risky-command`, 30 d) | registered only after approval; quota-bounded with an estimate; daily cap (D23); identical trees add no row |
| R12 | Captures run on aihubd's thread (I3 residual): one large file read or one `xattr` batch is not interruptible | deadline checks + yields + child timeouts; worker thread is a follow-up if the 1000-run harness shows tail latency |
| R13 | Pre-edit APFS clones (spec §5.1 Protected row) have no restore path in M6 (review I8) | M6 does not read `clones/`: the clone is M2's pre-image for one edited file. **Gap stated in contract §10; owner proposal: an M6 follow-up task "restore from pre-edit clone" (preview source `clone:<ulid>`, M2 §8 manifest; secret entries never restorable) plus `clones/` retention (currently nobody prunes it) — open question 7 for Nilay** |
| R14 | The socket methods trust M10's `caller` (derived from m3 v6 kernel peer credentials) | a handler without `caller` fails closed; capture also requires the worktree to be in the caller project and seen in `sessions`/`events`; same-uid limits as spec §11 / M5 §7.4 |
| R11 | A stale `<store>.lock` cannot block: the lock is a SQLite transaction the kernel releases on process exit | lock file itself is never deleted (empty, harmless) |

## Self-review

- Spec §5.1: every row has a test (Task 6.4); `between-captures`, `.git` internals, outside-worktree and special files
  are standing notes because they cannot be detected per file. No claim beyond spec §11: capture rate and pre-* timing
  stay best effort.
- Secret files: never stored, never hashed (row test scans every object; contract validator rejects a hash or
  `stored: true` on a secret entry; random trees scan all objects for the materialised canaries).
- Source repo untouched by capture: `.git` tree hash before/after (capture test), structural test on git subcommands.
- Deadlines: wall-clock, enforced inside the scan; an aborted capture leaves no ref and no row (sync test, elapsed
  asserted).
- Independence: asserted by an **applied** restore after the source repo is gone, compared with the original bytes.
- Policy patterns: wired into daemon and CLI engines; invalid policy fails closed (policy test).
- Every non-protected path is in the report (row tests + random trees check ignored, secret, symlink, empty-dir).
- Pinned snapshots never dropped (retention reference, degraded test with a 400-day jump, a cross-connection pin
  between plan and delete).
- The restore side of every §5.1 row: preview row (class, reasons, action) and `RestoreResult.reported` asserted in the
  row tests, including stored partials (unstable, mode, xattr, case-only, LFS) and report-only rows.
- Placeholders: none; every code block is a verified file.

## Verified in scratch vs not

Scratch = a clone of `main` @ 100ad7b in the session scratchpad. Stand-ins used there (not part of this plan):
`packages/daemon/src/{schema,db,rpc}.ts` extracted verbatim from the M3 plan at d73db79 (v6; `rpc.ts` passes `ctx`,
type-imports `peercred.ts` only; `schema.ts`/`db.ts` as 9e0af1a), and a stand-in
`packages/fixtures/src/{prng,tree}.ts` implementing the fixtures-lib v1 API subset (sfc32/splitmix32, `makeTempRoot`,
`writeInside`) — M4 Task 4.0 replaces it.

| Item | State |
|---|---|
| Tasks 6.1–6.10, 6.12 code and tests | **verified**: written in scratch, then re-extracted from this file into a fresh clone of `main` (+ M3 v6 stand-ins + fixtures stand-in) and run: 58 files, 405 tests, 403 pass, 0 fail, 2 skipped (opt-in benchmarks); M6 alone 90 pass + 2 skipped in 18 files |
| Fix round 1 mutation checks | **verified**: pin re-check removed → retention test fails; pre-restore always → independence fails; policy ignored → both policy tests fail; any worktree accepted → service test fails |
| 500 random trees (`AIHUB_LONG=1`) | **verified**, 500/500 (fix round 1 code, 313 s) |
| Risky-sync benchmark rows small/10 k, aged store end-to-end idle and during fsck | **verified** (n = 10 cold / 30 warm / 30 + 30 aged) |
| Policy wiring with M5's real `validateCompiledPolicy` | not run (M5 not implemented; a stand-in validator with the same contract was used) |
| 1 GiB benchmark row | not run (opt-in, 2 GiB temp) |
| Task 6.11 daemon wiring (M3 files) | **not verified** (M3 not implemented) |
| M2 Swift `snapshot-then-allow` | not written (M2 follow-up after approval) |
| Lab capture rate ≥ 99 % | not run (STOP: model launches) |
| Disk-image ENOSPC | not run (STOP) |
| Real fixtures lib (M4 4.0) | not available; stand-in API subset only |

## Open questions for Nilay (recommendation first)

1. **Risky commands:** keep `deny` until M6 is accepted, then switch to `snapshot-then-allow` with fail-closed
   fallback? *Recommend yes, after the M2 2.11 benchmark row is green on 1000 runs.*
2. **Restores that write the user's repo** (review M5): `files` overwrites worktree files; `new-branch` writes objects
   and one branch. Both are explicit, human-approved, token-bound exceptions to spec §11 "repos never written" and the
   Global Constraint. Approve them as such, or offer only the new-directory target? *Recommend approving both as the
   named human-approved exception.*
3. **Mode bits:** report every non-644/755 file as `mode-not-exec` (noisy under umask 002)? *Recommend yes (honest);
   M13 can group them.*
4. **Long suite placement:** 500 trees (≈ 7 min) outside `check.sh`, run before each M6 report? *Recommend yes.*
5. **Bundle backups:** off by default; enable to an external volume? *Your choice; no default destination.*
6. **Restore from AIHub.app** (M10-Q7): the app cannot pass `requireHumanApproval`'s TTY check. *Recommend
   m10-functions v3 §5b (user presence + signed parent + fd-3 nonce), decided in M13.*
7. **Pre-edit clones** (spec §5.1 Protected row, review I8): M6 cannot restore from them yet, and nobody prunes
   `clones/`. *Recommend an M6 follow-up task: restore source "pre-edit clone" through the same preview/approval path,
   and a `clones/` retention rule (keep until the worktree's next verified snapshot + 7 d).*
8. **`user` pins without a task never expire (D25).** Keep, or expire after 90 d? *Recommend 90 d with a warning in
   the app 7 d before.*
9. **The 1 GiB benchmark row** must be green before question 1 is asked (review I3). *Run it with the temp-cleanup
   approval when convenient.*

## Fix round 1 (review `reviews/m6-plan-review.md`, 2 Critical / 12 Important / 12 Minor)

| # | Finding | Resolution | Evidence |
|---|---|---|---|
| C1 | restore always needed a capture of the source worktree; independence test stopped at preview | pre-restore only for `files` (D20); independence test **applies** `new-worktree` restores after the source is gone and compares bytes + exec bits | independence test (5/5 applied) |
| C2 | policy `secretPatterns` never reached the engine | `policy.ts` loads M2's file through M5's injected validator; daemon (Task 6.11) and `engineForCli` wire it; invalid → `policy-invalid` (D21) | policy test: custom `*.lab-secret` excluded via service and CLI, canary in no object; invalid refuses |
| I1 | pin vs thinning race | `removeIfUnpinned` re-checks pins inside the delete transaction; `humanPin`/`humanUnpin` under the store lock | retention test (pin from a second connection between plan and delete), human test (pin waits for the lock) |
| I2 | one corrupt latest snapshot stopped all captures | `newestReadable`: unreadable rows marked `failed` and skipped | integrity test (corrupt latest tree → next capture ok) |
| I3 | deadline not enforced during sync work; event loop blocked | wall-clock deadline from RPC receipt checked in every loop, child timeouts, yields every 100 files, no too-large hashing under a deadline (D22); residual R12 | sync tests (elapsed ≤ 105 ms; 300 MiB size-only; late start refused); 1 GiB row made a precondition |
| I4 | hourly full gc, O(rows × files) fsck under the lock, `dirBytes` walk | incremental repack + prune hourly, full repack nightly; fsck hashes each blob once and releases the lock per snapshot; store size from `git count-objects -v` | aged-store benchmark rows (idle / during fsck) |
| I5 | quota overshoot and agent pin-flooding | estimate-before-write; agent captures quota-bounded even when pinned; daily `snapshots.sync` pin cap (D23) | degraded test (overshoot refused, agent pin refused, handoff allowed), service test (cap) |
| I6 | socket methods accepted any path and returned every repo's data | socket = `snapshots.capture` (+ `snapshots.sync` only when approved); only worktrees seen in `sessions`/`events` with matching `worktreeId`; `list`/`report` off the socket (M10 `fn` rows); session and class recorded | service tests (stranger repo / id mismatch / unseen → `not-found`; only allowed methods) |
| I7 | bundle restore needed the old catalog | catalog export inside the store; `engine.importBundle`; keep 7; backup under the lock (D24) | independence test (fresh hub home from the bundle alone → byte-exact restores), prune test |
| I8 | pre-edit clones have no restore path | **documented, not implemented**: gap in contract §10, R13, open question 7 (owner proposal: M6 follow-up task) | — |
| I9 | temp checkouts and indexes leaked into `$TMPDIR` | restore-compare via a store-local index + `cat-file` (no checkout); restore indexes are fixed files in the store dir, under the lock | structural test: no `mkdtemp`/`tmpdir(` in product code |
| I10 | dirs created outside the worktree; unreported partial writes | parents checked component by component, never through a symlink; `blocked` action; failure detail lists paths already written | restore tests (symlinked parent, partial failure) |
| I11 | orphan refs never cleaned | `orphanRefs` (> 10 min, no row) listed by fsck, dropped by thinning; thinning covers stores whose rows are all gone | retention test (orphans) |
| I12 | restore report asserted only for a few rows | `reported` = every non-protected affected path; row tests assert preview row + `reported` for stored partials and report-only rows | coverage-rows (19, each with restore side where applicable) |
| M1 | stale contract versions, D12 text | updated (v5; D12 rewritten) | — |
| M2 | validator lenient on notes/counts/ebt note | validator requires every standing note, counts = entries, ebt note; 3 new invalid goldens | contract test |
| M3 | too-large dropped other reasons | reasons kept (`mode-not-exec`, `xattr`, `acl`, …) | capture code |
| M4 | no `GIT_CEILING_DIRECTORIES`; `gitEnv` not threaded | ceiling in `testGitEnv`; `gitEnv` threaded into service, preview and every `new-branch` call; `commit.gpgSign=false` | full suite |
| M5 | `new-branch` fetch without maintenance off; exception not asked | `-c gc.auto=0 -c maintenance.auto=false`; open question 2 covers `files` and `new-branch` | — |
| M6 | weak structural tests | balanced-paren call parsing; private `GIT_INDEX_FILE` check; no-temp-dir check | structural test (6) |
| M7 | 100 ms budget not measured end-to-end | benchmark row through `handleLine` (RPC receipt → reply) | benchmark |
| M8 | user pins forever vs spec | decision D25 + open question 8 | — |
| M9 | `storeFromBundle` skipped store config and checks | same config as `ensureStore`, then `checkStore` | bundle test |
| M10 | no re-check between pre-restore capture and write | preview re-computed and token re-checked **under the store lock** right before writing | restore tests |
| M11 | CLI engine ignored quotas/policy; disk mode default `normal` | `engineForCli` loads `config/snapshots.json` + policy; `cliDiskMode` (`read-only` below `minFreeBytes` when the daemon is down) | human tests |
| M12 | stat cache populated before a verified write | entries staged per capture, merged only after verify; a failed capture no longer clears the cache | full suite + sync warm test |

Also aligned in this round: m3-interfaces **v5** (stand-ins from 9e0af1a: `events_no_replace`), m10-functions **v3**
(§5a allowlist, §5 human-only incl. `snapshot_unpin`, §5b app path).

## Fix round 2 (M6 re-review: approve with changes; N1 open)

| # | Finding | Resolution | Evidence |
|---|---|---|---|
| N1 mutation checks | — | sync always enabled → default-refusal test fails; report unfiltered → other-project test fails; claimed session recorded → capture and sync attribution tests fail | verified in scratch |
| N1 | socket did not match m10-functions v5 §5a / coordinator ruling | `snapshots.list`/`report` agent-read, filtered to `caller.callerProject`, `not-found` outside; `snapshots.sync` always registered, `policy-denied: not-enabled` until the switch; `snapshots.capture` attributed to `caller.identity` (bound session, `detail: by:<app>`), claimed session ignored; every handler fails closed without `caller`; `SNAPSHOT_SOCKET_METHODS` = the §5a rows; contract header/§8 to m10 v5 | service tests: own vs other project for list/report/capture, no foreign path in results, unwrapped calls via M3 `handleLine`, default `policy-denied` for every caller, derived vs claimed session |
| I8 | pre-edit clones (restore, `clones/` retention) | unchanged: documented gap, open question 7 with recommendation | — |

Also aligned: m3-interfaces **v6** (handlers `(params, ctx)`; stand-ins from d73db79).
