# M5 — Policy, classifier, redaction, audit (security core) — report (2026-12-02)

Plan: `docs/superpowers/plans/2026-11-13-m5-security.md` (contract `NOTES/contracts/m5-policy.md` draft v7). Branch
`claude/mystifying-keller-5fb664`, Tasks 5.1–5.12 and 5.S committed. **The real-history gate is closed and stays closed:**
opening it is Nilay's step alone (`aihub history enable --approve` in Nilay's own terminal, after the approvals helper
is installed root-owned at M12). No agent, test or step of this run used `sudo`, installed anything, wrote under
`/Library`, ran the helper as root, or granted a release. All data was synthetic, in fresh `mkdtemp` dirs.

## Results

### `sh scripts/check.sh` (after Task 5.12, HEAD of the branch)

Exit 0.

| Part | Result |
|---|---|
| Node tests (91 files) | 682 tests, 681 pass, 0 fail, 1 skipped (pre-existing skip) |
| Swift `swift` package | 1/1 (Swift Testing) |
| Swift `swift-approvals` (the helper) | 12/12 |
| Other Swift run in check.sh | 139/139 |
| Typecheck | ok |

M5 suites (node `--test`, 125 tests, 0 fail): core `approval` 8, `approvals` 5, `audit` 5, `command-scan` 9,
`content` 2, `gate` 9, `layers` 7, `never-ingest` 3, `policy-writer` 7, `policy` 11, `redact-release` 7, `release` 5,
`structure` 7, `taint` 12; daemon `canary-corpus` 2, `pipeline` 5, `reconciler-m5` 4, `store` 10; cli `security-cli` 7.

### Canary acceptance (Task 5.10, seed 531053)

- 200 placements across Claude, Codex and Cursor in the planned distribution; deterministic per seed.
- Taint coverage: **150/150** taint-channel placements tainted (production tool structured and text form, secret-file
  read, secret output, after-taint). The other 50 (15 thinking, 25 restricted-project, 10 encoded) are stopped by
  policy, not taint; restricted/thinking sessions are clean by design.
- **0 canaries** in the DB file, WAL and SHM, the FTS vocabulary, the audit files and the 1 872 responses of the
  **simulated** response path (`decideAccess → redactForRelease → respondWithContent`) over 208 sessions × 3 caller
  apps × (mcp, cli, briefing). The storage layer alone stores 0 tainted, 0 thinking, 0 restricted texts; the policy layer
  alone refuses them (0 policy leaks).
- Expected-miss: **10/10** encoded/split canaries are not detected by their own record; they are leak-free only
  because their sessions are tainted by another placement.
- Positive controls: every clean sentinel reaches callers; the released sentinel reaches Claude only (3 responses), with
  its release id in 3 audit records.
- Import-blocked Codex thread (source on the never-ingest list): never read, 0 rows.

### Audit coverage (5.5)

1 632 content responses, 1 632 `content-response` audit records, 0 corrupt; every record's items/bytes `auditMatches`
the content actually returned. Audit is written before content leaves (`respondWithContent` fails closed).

### Mutation spot-check (scratch copy only)

Done in a `cp`/`rsync` copy of the worktree (without `.git`) under a fresh `mkdtemp` in `$TMPDIR`, never on the branch.
Each guard removed alone, then every M5 suite run:

| Guard removed | Result | Failing suites (failed tests) |
|---|---|---|
| taint check in `content.ts` | killed | content (1), canary-corpus (1), pipeline (2) |
| taint check in `decideAccess` | killed | policy (3), canary-corpus (1) |
| restricted check in `decideAccess` | killed | policy (1), canary-corpus (1) |
| thinking rule in `decideAccess` | killed | policy (1), canary-corpus (1) |
| thinking rule in `content.ts` | killed | content (1) |
| FTS rebuild in `applyTaint` | killed | store (1) |
| FTS rebuild in `purgeContent` | killed | store (1) |
| `sudo` unwrapper (command scan) | killed | command-scan (1) |
| owner check in `readTrusted` (`st.uid !== trustedUid`) | **survived** | none |
| import-source check (`hasImportSource`) | killed | never-ingest (2), canary-corpus (1), pipeline (1), reconciler-m5 (1) |
| per-app gate check (`historyGateOpen` apps) | killed | content, gate, policy, pipeline, reconciler-m5, store (1 each) |
| `busy` check in `checkpointDurable` | killed | store (1) |

11/12 killed. **The file-owner check in `readTrusted` survives:** an unprivileged test cannot create a file owned by
another uid inside a directory it owns, and a test store whose trusted uid is not the test's uid already fails the
directory-chain check first. In production the store directory is root-owned 0755, so only root can create files there
and the owner check is defence in depth. Covering it needs a root-created fixture, which is a Nilay-only step; no test
was added. Not fixed on the branch.

## Guaranteed vs best effort (spec §11)

Guaranteed, pinned by tests on synthetic fixtures only: restricted, tainted and thinking content is never stored and
never returned without a release; every content response is audited with the bytes it returned; no real history is read
before the per-app gate is open (the reconciler skips a real-store session of a closed-gate app before any read — 0
`readItems` calls); never-ingest sessions (by id and by import source) are never read.

Best effort: taint detection is pattern based (scripts, aliases, interpreters and encoded secrets are expected-miss);
redaction has known false positives/negatives (plan, risks 8); the in-process human pre-check and L1 hooks are filters,
not isolation (a restricted project without an active L2/L3 layer is reported `hooks-only (not isolated)`); FTS rebuilds
are O(index); a purge while another connection reads returns `busy` and is retried; content already returned cannot be
recalled. The corpus measures a **simulated** response path: M9/M10 must call `respondWithContent` and pass
`auditMatches` in their own tests.

## The gate's honest limits

The gate and releases rest on `sudo`, root ownership of `/Library/Application Support/AIHub/approvals` and the
installed helper's own LocalAuthentication dialog. A process with Nilay's uid can close the gate or narrow access, can
defeat the in-process pre-check, and can put misleading but well-formed values into the inputs the helper shows; the
helper's dialog text is the only control that counts. Nilay approving a dialog without reading it, a sudoers
`NOPASSWD`/global timestamp, an agent-built helper being installed, or root compromise defeat it (plan, "Unresolved
technical risks" 1). **Unverified:** that the helper's dialog appears in the GUI session while it runs under `sudo`;
if it cannot, the design fails closed until resolved (the Nilay verification step at M12).

## Task 5.12 (reconciler wiring) — what was done and what is left

Re-anchored on the merged M3 reconciler and M4 adapters:

- `packages/daemon/src/security/m4-input.ts` (`toTaintInput`; the plan's `../adapters/types.ts` is `../adapters/record.ts`).
- `packages/daemon/src/security/reconcile.ts`: `ReconcilerSecurity` deps, `securityFromConfig` (gate from the
  approvals store, never-ingest list, `projects.toml` view, compiled-policy tools/patterns over the built-in floor,
  settings `productionMcpServers`), and `createSecurityState`, one snapshot per tick that also feeds the M4 adapters'
  `gateOpen`/`neverIngest` hooks.
- `reconciler.ts`: optional `security`. Per tick: refresh, pending `checkpointDurable` retry, `enforceGate` first
  (busy → `security.purgePending`, retried next tick). Per session: never-ingest by id (before `sessionMeta`) and by
  import source, M4-denied access, real store with the app's gate closed, missing list on a non-synthetic store → skipped
  before any read. Adapters with `readItems` go through `ingestSessionContent` (session row, then content, then offset);
  others keep M3's metadata-only path. Without `security`, M3 behaviour is unchanged (all M3 tests pass).
- `services.ts` / `adapters/wiring.ts`: pass `security` through (type-only imports).
- Test `reconciler-m5.test.ts` (4 tests): clean content stored, tainted/restricted not; real store with closed gate → 0
  `readItems`; never-ingest by id and import source not read or listed; gate opened for Claude only (test store +
  `fakeSudo`) reads Claude real sessions (restricted → metadata only) and not Cursor; a policy rewrite invalidates the gate
  and the next tick purges and fans out to a fake `ContentSink`; 0 canaries in DB files.

Left (not done, by instruction or because it needs other milestones):

- **aihubd's `main.ts` does not pass `security`** — real roots are not wired into aihubd (M4 gate 3), and the daemon
  never reads `/Library/...` until that step. When it is wired, `launchd.ts` must also copy `core/src/vendor-companion`
  into the installed copy: `redact.ts` imports it, and the installed copy skips it today. This is why the reconciler
  receives the M5 functions through `SecurityState` instead of importing them (a static import broke the
  installed-copy launchd test).
- **M8/M9 sinks are not implemented** (not merged): `sinks.ts` `contentSinks()` is still empty; only a fake
  `ContentSink` is tested. M8 adds `m8-ledger`, M9 its packet sink.
- **Spool flags and the M2 taint marker are not yet fed** by the daemon: `ReconcilerSecurity.spool`/`marker` are
  optional hooks, absent in `securityFromConfig`. The pipeline handles both (5.9c tests); the reconciler binding to M3
  `events` and `state/taint/<sessionKey>.json` is a follow-up (no marker reader or writer is merged yet). **Fail closed
  (implementation review I3):** until both feeds are wired, a real-store session is stored metadata only even with the
  gate open (`hookFlagsWired` false → treated like drift); synthetic and lab stores are unaffected. Wiring them is an
  item for the gate-opening checklist.
- `drift` is taken from the batch's drift signals (`HubSessionMeta` has no drift list).
- Records stored by the M5 path carry M4's `HubRecordKind` (`user_prompt` …) in `records.kind`; M3's metadata path stores
  the M3 projection (`user` …). Consumers must accept both until one is chosen.

## Implementation review — fix round 1

- **I1** the helper accepts a `node` launcher above sudo only when its argv (KERN_PROCARGS2) runs
  `…/packages/cli/src/main.ts`; an agent's own node (`exec sudo` from its tool shell) is refused. The shell and terminal
  checks still apply. This narrows the agent path; the LocalAuthentication dialog that names every item is the control.
- **I2** a busy gate purge stays `purgePending` until a non-busy `checkpointDurable` has truncated the WAL (no VACUUM on
  the retry: secure_delete was on for the UPDATE and the truncate removes the WAL frames).
- **I3** fail closed as above. **M3** the helper names a missing store parent directory. **M1, M2, M4, M5** documented,
  not changed: M1 a tick in flight may store content after `history disable`; the next tick's enforceGate purges it.
  M2 sessions skipped while the gate was closed are not revisited after it opens (safe direction). M4 an emptied
  revocations file restores revocations not yet retired through sudo (residual risk §7.4). M5 helper and CLI parse
  ` #` inside a projects.toml path differently (the helper refuses: fail closed).

## Cursor (BLOCKED)

Cursor L2 status, `beforeReadFile`/`beforeShellExecution` denial and any Cursor-specific blocking are BLOCKED on the
unrun Cursor M0 phases; Cursor L2 is forced to `unknown`. The gate is per app, so Cursor's real store can stay closed
while Claude's and Codex's open (pinned in `reconciler-m5` and `pipeline` tests).

## Deviations from the plan text

- 5.11: `main.ts` edit #2 anchored on `function main(): number {` (the merged file has no blank line after it).
- 5.S: the plan's commit command nests double quotes; committed with the intended message.
- 5.12: re-anchored as above (M4 path `adapters/record.ts`; M5 functions injected via `SecurityState`; drift from the
  batch; `status().security` added); the plan's step 2 items (a)–(f) are covered by 4 tests.
- 5.10 and 5.S are acceptance/guard tests and passed on their first run, as the plan expects.

## Nilay gates (not done by any agent)

- Install the approvals helper root:wheel (M12 STOP) and the live dialog-under-sudo check.
- `aihub history enable --approve` (opening the gate) and any `aihub release grant`.
- Writing the real P1 ids into the hub-home `config/never-ingest.json`.
- Wiring real store roots and `security` into aihubd (M4 gate 3).

## Open questions

Unchanged from the plan: Q1 (extra production tools), Q2 (breadth of secret-output taint), Q3 (unlinked hook flags),
Q4 (`history disable` without sudo), Q5 (terminal pre-check allow-lists), Q6 (proven user sees metadata only), Q7
(production MCP servers), Q-M14-1 (exfil detection limits), Q8 (sudo + root store as the human proof), Q9 (installing
the helper).
