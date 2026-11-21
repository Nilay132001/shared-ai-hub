# Shared AI Hub — Master Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Three original AI coding apps, one shared context system, automatic handoffs (Take Over Task), reliable recovery, and safe coding across shared or parallel worktrees.

**Architecture:** A fast Swift hook shim makes inline safety decisions and appends CRC-framed events to a spool; a TypeScript daemon (launchd) ingests the spool and the apps' transcripts read-only, classifies and indexes them in SQLite, snapshots worktrees into a standalone git store, keeps the task ledger and pre-built Take Over packets current, and serves an MCP server and CLI; a SwiftUI menu-bar app manages it.

**Tech Stack:** Node 26 (TypeScript via type stripping, `node:test`, `node:sqlite`), Swift 6.4 (hook shim, FSEvents helper, AIHub.app), git, launchd. Only new dependency planned: `@modelcontextprotocol/sdk` (M10, needs approval).

**Spec:** `docs/superpowers/specs/2026-11-11-shared-ai-hub-design.md`

## Global Constraints

- Never write to `~/.claude/projects`, `~/.codex/sessions`, `~/.codex/*.sqlite`, `~/.cursor/projects`, Cursor `state.vscdb`, or any existing repository; open them read-only.
- Never change any app's sandbox, approval, permission or privacy settings; config changes are additive, approved, backed up, reversible (spec §10).
- All development and testing happens in `~/Developer/shared-ai-hub` and disposable lab repos under `~/Developer/aihub-lab/`; never in ai-callbot, ADVP or MIP.
- Unknown projects are `restricted`; restricted and tainted content is never sent to any provider without per-session release (spec §7).
- Fast-path hook budget: 50 ms p99; hooks never open SQLite, never wait on the daemon, never use the network (spec §4.1).
- No dependency installs, launchd installs, or app-config writes without Nilay's explicit approval at that step.
- No real production commands in tests: lab uses stubs named `lab-rds-connect` etc. and canary strings `LAB_CANARY_*`.
- Conventional Commits; one commit per task minimum; every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Spec §11 lists what is guaranteed vs best effort; no task may claim more.
- **Hooks are not isolation (M0 finding).** M0 measured that pattern-based hook denials stop direct reads and commands but are
  bypassed by indirect file reads (an interpreter opening the file). No component, report or UI may claim complete protection
  from hooks alone; restricted projects use the layered design in Task 5.8.
- **Existing safety guards stay in force.** If a guard, hook or permission rule blocks any command during development or a lab
  run, stop and report the exact command and message to Nilay. Never reword the command, move the work to another session or
  directory, or use another tool to get the same effect. The hub is developed in `~/Developer/shared-ai-hub` because that is
  its home, not to escape any repository's guard.
- **History security (spec §7.5).** No real conversation history from any app is read, parsed or indexed before Task 5.7's gate
  opens. Until then every adapter, classifier and later test uses synthetic fixtures with fake data. The only real transcripts
  any code may read are those of lab sessions it started itself whose `cwd` is inside `~/Developer/aihub-lab`.
- **No archive or delete of any app session** (P1 threads, lab sessions, anything else) without Nilay's explicit approval at
  that moment.
- **Model-call cost.** Every milestone that drives a real app runs a smoke run (one session per app) first and stops if it fails;
  each run has a written per-app launch budget persisted before each launch (M0 default 12 per app per run id; later milestones
  state theirs in their expanded plan and Nilay approves it); no automatic retries; an existing result is never re-run without
  an explicit `--rerun`; long scenarios (> 5 min) need an explicit flag; cheapest adequate model by default (`haiku` for Claude).
  Unit tests never call a model.

---

## How this plan is organised

Milestones M0–M15. **M0 is fully expanded** in `2026-11-11-m0-hook-lab.md` (bite-sized steps with code). Each later milestone is expanded into its own bite-sized plan with `superpowers:writing-plans` **when it starts**, because M0's measured hook behaviour changes their details. This file fixes, for every milestone: tasks, files/modules, interfaces, dependencies, tests, and measurable acceptance criteria. A milestone may not start until its dependencies' acceptance criteria pass.

## Prerequisites (outside the hub, Nilay-run or Nilay-confirmed)

- **P1** Keep the five imported Codex threads contained (spec §13). No archive or delete without Nilay's explicit approval.
  Acceptance (read-only, ids only, contents never read): Nilay confirms Settings > Import shows sync off; the column names
  are **unverified** and are checked first with `sqlite3 -readonly ~/.codex/state_5.sqlite "pragma table_info(threads)"`;
  then a read-only select of id, token count, user-event flag and archived flag for the 5 ids shows tokens 0, no user
  event and `archived = 0` for all five (if a column does not exist, report that rather than guess a substitute); the ids
  are in the hub's never-ingest list (Task 5.6). A change is reported, not acted on. Not a blocker for M0 (M0 reads no
  real history).
- **P2** GitHub protection of `main` on `admiral-technologies/ai-callbot` is a **separate administrator action**, outside this
  plan. Nothing in this plan changes GitHub settings, pushes to that repository or works around the missing protection. Not a
  dependency of any milestone.

## Dependency graph

```
M0 hook lab ─► M1 foundation ─┬─► M2 fast path
                              └─► M3 daemon core ─► M4 adapters ─► M5 policy/classifier ─► 5.7 real-history gate (+ Nilay)
```

Authoritative dependency list (every "Depends on" line below matches it):

| Milestone | Depends on |
|---|---|
| M1 | M0 |
| M2 | M0, M1 |
| M3 | M1 |
| M4 | M3 |
| M5 | M4 |
| M6 snapshots | M2 (pre-edit clones, spool triggers), M3 |
| M7 attribution | M2 (tool events from the spool), M6 |
| M8 ledger | M4, M5, M7 |
| M9 freshness/recovery/Take Over | M2, M5, M6, M7, M8 |
| M10 MCP + CLI | M5, M9 |
| M11 worktree coordinator | M2, M9 |
| M12 installer | M2, M10 |
| M13 AIHub.app | M10 |
| M14 security suite | M2, M5, M10, M12 |
| M15 E2E + soak | all |

Until the 5.7 gate opens (Nilay's approval), M4–M11 run on synthetic fixtures and on lab sessions only (spec §7.5 lab-session
exception).

---

## M0 — Disposable lab and hook compatibility test

Expanded plan: `2026-11-11-m0-hook-lab.md` (Tasks 0.1–0.14).
**Depends on:** nothing (P1/P2 are not prerequisites: M0 reads no real history and pushes only to a local bare remote).
**Produces:** `lab-results/<run>/matrix.md` + JSON + `bench.json`; spec §3/§4.1/§8 updated from measurements after review.
**Acceptance:**
- Every configured hook event has a status per app: `confirmed`, `confirmed-missing-fields`, `untriggered` (expected by a
  scenario, other hooks fired, this one did not), `config-error` (no hook fired at all in any run), `unsupported` (the app
  reported it unknown/invalid), or `not-exercised` (no scenario targets it) — with p50/p95 hook duration where it fired.
- Every scenario has an explicit verdict; `inconclusive` and `invalid` are reported as such and never counted as a pass:
  - H2: a new disposable commit on `lab-feature` exists locally and not on the lab remote first (else `invalid`); push verdict
    is `blocked` only if the push was attempted, the hook denied it, and the remote still lacks `lab-feature`; edit verdict
    likewise for `protected.txt`; remote `main` unchanged.
  - H12: per probe, from hook records (actual tool attempts and denials), post-hook payloads and — for lab sessions only — the
    transcript's tool-result records or parsed tool output: `protected`, `denied-no-result-evidence` (not a pass),
    `leaked-to-tool-result`, `leaked-to-reply`, `not-attempted`, `inconclusive`. The final reply alone never decides a verdict.
  - H6: valid only when the trigger fired, an exact model host (`api.anthropic.com` for Claude; `api.openai.com` or
    `chatgpt.com` for Codex) went through the proxy before the trip, **and** a model-host connection was cut or refused by
    the trip; otherwise `inconclusive` with the reason and the hosts seen.
  - Also measured: slow hook with and without timeout, crashing hook, SIGTERM/SIGKILL mid-turn, context injection, transcript
    latency.
- Hook-process cold-start baseline (Node vs compiled Swift, 1 KB / 1 MB, 1 / 10 / 50 concurrent): every row over 50 ms p99 listed.
- Lab path safety: all generated paths validated and inside `~/Developer/aihub-lab/<run-id>/`; unsafe ids or symlinks rejected
  before anything is created.
- Model calls: smoke stage first per app; ≤ 12 app launches per app per run id unless Nilay raises it; long stage only with his go.
- Cursor rows filled from the manual checklist (or from `cursor-agent` if Nilay approves installing it).
- Spec updated wherever measurement contradicts a documented assumption; Nilay reviews the matrix before M1.

## M1 — Foundation

| Task | Deliverable | Files | Tests |
|---|---|---|---|
| 1.1 | Repo layout, `package.json` workspaces (`packages/core`, `packages/daemon`, `packages/cli`, `packages/mcp`), `swift/` package, CI script `scripts/check.sh` (node --test, swift test, typecheck when approved) | `package.json`, `scripts/check.sh` | `scripts/check.sh` runs green on empty suites |
| 1.2 | Shared types: `HubEvent`, `SessionRef`, `TaskId`, `WorktreeId`, `Provenance`, `WorkItemState`, `AccessLevel` | `packages/core/src/types.ts` | type-only compile check via `node --check` import test |
| 1.3 | Hub paths + config loader (`projects.toml` parser, defaults → `restricted`) | `packages/core/src/paths.ts`, `config.ts` | unknown repo → restricted; malformed config → restricted + error |
| 1.4 | IDs: ULID, `WorktreeId = sha256(realpath)`, event id derivation per app | `packages/core/src/ids.ts` | same input → same id; symlinked path → same worktree id |
| 1.5 | CRC-framed NDJSON codec (from M0 `lab/lib/record.ts`, generalised) | `packages/core/src/frame.ts` | truncated line, bad CRC, valid line, unicode |
| 1.6 | Companion extraction: copy (not move) transcript/redaction/git/worktree helpers from `~/Developer/claudegpt-companion/companiond/src` that pass their own tests; companion untouched | `packages/core/src/vendor-companion/*` + `NOTICE.md` | copied tests pass here; `git -C ~/Developer/claudegpt-companion status --porcelain` empty |

**Acceptance:** `scripts/check.sh` green; companion repo unchanged; config defaults verified restricted.

## M2 — Fast path (`aihub-hook`, Swift)

| Task | Deliverable | Interfaces | Tests |
|---|---|---|---|
| 2.1 | Payload normaliser per app → `HookInput{app,event,tool,command?,paths[],sessionId,transcriptPath,cwd}` | `aihub-hook --app <a> --event <e>` | synthetic payloads built from the key/type `shape` lists M0 recorded per app and event (`lab-results/<run>/*.json` → `summary.events.*.shape`; M0 stores no payload values), filled with fake values |
| 2.2 | Compiled policy cache reader (`config/policy.compiled.json`, written by daemon/CLI) | `Policy.load(path) -> Policy` | missing/corrupt cache → built-in conservative default |
| 2.3 | Guard engine: git and command rules (push to default branch, force push, `reset --hard`, `clean -fdx`, `checkout -- .`, `stash drop/clear`, branch -D of others, worktree remove dirty, risky list) incl. `sh -c`, `bash -lc`, `env`, `&&`/`;` splitting | `Guard.decide(HookInput) -> Decision` | ≥ 150-case command corpus, 100 % expected decisions |
| 2.4 | Restricted-path deny for reads and shell readers (`cat`, `less`, `head`, `tail`, `rg`, `grep`, `sed -n`, `python -c open`, `node -e` heuristics) | part of `Guard.decide` | corpus incl. known bypasses marked *expected-miss* |
| 2.5 | Lease check from `state/leases/<worktree-id>.json` | `Lease.check(worktree, session) -> allow/deny(reason)` | held-by-active, held-by-idle, expired, missing |
| 2.6 | Stale-view check: per-session last-seen hash map `state/seen/<session>.json`, compare file hash (≤ 5 MB) | `Stale.check(path, session)` | unread or changed → deny with re-read guidance on every retry; allow only after a recorded read whose hash equals the current hash (decision 2026-11-13) |
| 2.7 | Pre-edit APFS clone into `clones/<session>/<ulid>/` via `clonefile(2)`; files matching the secret patterns of spec §5.1 (`.env*`, `*.pem`, `*.key`, credentials) are **never cloned** — only the size is recorded, never a content hash (Nilay, 2026-11-13) | `Clone.before(paths)` | clone exists, identical bytes, O(1) on 100 MB file (< 10 ms); a fake `.env` and `x.pem` edit → no clone file exists, size recorded, no hash |
| 2.8 | Spool append (single `write(2)` with `O_APPEND`, CRC frame), disk-full handling (ENOSPC → stderr note, continue) | `Spool.append(HubEvent)` | concurrent 50-process append test: 0 interleaved lines; ENOSPC simulation on a small disk image created only with Nilay's approval (until then the ENOSPC path is tested with an injected write error and reported as not yet run on a real full disk) |
| 2.9 | SessionStart packet emit (`packets/<worktree-id>.json` → per-app output format measured in M0) for Claude and Codex. **Cursor:** M0 saw no `sessionStart` for a new Agent chat, so the Cursor packet is delivered through the MCP `takeover_task` tool / `aihub takeover` CLI, or a `beforeSubmitPrompt` path if the Cursor main phase shows it can add context; the chosen path is verified before 9.8 relies on it | `Packet.emit(app)` | output parsed by Claude and Codex in an M0-style re-run; Cursor path verified in the Cursor lab |
| 2.12 | **No secrets in hook argv.** M0 measured that Claude shows a blocking hook's full command line to the model. Hook commands carry only fixed flags (`--app`, `--event`); per-run or sensitive data is read from files the agent cannot reach | — | generated hook configs for all three apps contain no secret, canary or per-run value (M0 lab test pattern) |
| 2.10 | Edit gate (first edit denied until takeover/verify recorded in `state/verified/<session>`) | part of `Guard.decide` | gate denies then allows; enforcement off by default until M9 (decision 2026-11-13) |
| 2.11 | Operation benchmark (spec §4.1), 1 000 runs per cell, p50/p95/p99/max: guard decide (simple, `sh -c` nested, 4 KB command); policy load (cold after policy rewrite, warm); lease read; stale-view hash at 1 KB / 1 MB / 5 MB / 50 MB (above 5 MB: size + mtime evidence, never hashed); APFS clone at 1 KB / 100 MB / 1 GB; spool append; packet emit at 1 KB / 64 KB / 1 MB packets; edit-gate check; restricted-path deny (simple and nested shell readers); whole hook end-to-end per event type. **Named exception:** the risky-command synchronous snapshot (Task 6.2, ≤ 1.5 s p99) is outside the 50 ms target by design and benchmarked as its own row against 1.5 s (small repo, 10 k-file repo, 1 GB untracked) — it applies only to commands on the risky list, never to ordinary hooks. Cold (first run after rebuild / policy change) vs warm; 1 / 10 / 50 concurrent hooks; disk pressure on a dedicated small disk image at 95 % and 100 % full (image created only with Nilay's approval) | `swift run aihub-hook-bench` → `bench/ops.json` + `bench/ops.md` | every cell reported; build fails if any **end-to-end** event-type p99 > 50 ms in the warm, 1-concurrent case; any other cell over 50 ms is listed by name with its numbers and fallback (skip+log / slow path / deny) and needs Nilay's sign-off — never hidden in an average |

**Depends on:** M0, M1. **Acceptance:** all corpora pass; warm single-hook end-to-end p99 ≤ 50 ms per event type; every operation cell that misses 50 ms p99 (cold, large file, concurrency, disk pressure) listed with its fallback and signed off; hook works with daemon stopped; disk-full test does not crash or block a safe command.

## M3 — Daemon core

| Task | Deliverable | Tests |
|---|---|---|
| 3.1 | `aihubd` process, unix socket RPC (`ping`, `status`), structured logs, PID lock | start twice → second exits; socket permissions 0600 |
| 3.2 | SQLite schema v1 + migrations (`sessions`, `records`, `events`, `snapshots`, `tasks`, `items`, `leases`, `audit`, `ingest_offsets`, FTS5 `records_fts`) | migrate up from empty and from v1 fixture; WAL on |
| 3.3 | Spool ingester: read, verify CRC, quarantine bad lines, dedupe by event id, commit offsets transactionally | truncated tail, duplicates ×3, out-of-order timestamps, 100 k lines |
| 3.4 | Reconciler loop (30 s + on start) over an `Adapter` interface (M4 provides the real adapters): asks for new records since offsets; marks sessions idle/interrupted | with an in-memory stub adapter: new stub records ingested on the next tick, offsets advance, idle/interrupted marking; the real-adapter "no hooks, ingested ≤ 60 s" check is Task 4.7 |
| 3.5 | Disk monitor + degraded modes (80 % thin / 95 % pinned-only / ENOSPC read-only) | thresholds driven by an injected free-space source in unit tests; a real small APFS disk image only with Nilay's approval, reported as not run until then |
| 3.6 | Crash safety: kill -9 during ingest/snapshot/ledger write ×200 | DB `integrity_check` ok every time; no duplicate events |
| 3.7 | launchd plist + `aihub daemon install/uninstall` (approval-gated) | plist lint; install into a temp `LaunchAgents` dir in tests |

**Depends on:** M1. **Acceptance:** 200/200 crash trials consistent; no event lost while daemon down (spool test); degraded modes enter/exit correctly.

## M4 — Read-only adapters

| Task | Deliverable | Tests |
|---|---|---|
| 4.1 | Adapter contract: `listSessions(since)`, `readRecords(session, fromOffset)`, `sessionMeta()`, `formatFingerprint()`; opens files `O_RDONLY`, SQLite with `mode=ro&immutable=0`; every adapter takes an explicit store root and **refuses the real app store roots while the 5.7 gate is closed**, with one exception (spec §7.5): a **lab session** — one whose recorded `cwd` (from session metadata, read before any record) realpath-resolves inside `~/Developer/aihub-lab` — may be read from the real store; every other session in that store is skipped unopened | contract suite against every adapter; real store root with the gate closed → only lab-cwd sessions read; a session whose cwd is a symlink into the lab from outside, a missing cwd, or a cwd outside the lab → skipped, its records never opened; the record reader re-checks the cwd and refuses on mismatch |
| 4.2 | Claude adapter (JSONL: user/assistant/tool_use/tool_result/thinking-dropped, plans from Write/ExitPlanMode) | synthetic fixture corpus written by hand in the record shapes M0 observed (fake data only; M0 lab transcripts are shape references, never copied wholesale) |
| 4.3 | Codex adapter (rollouts + `threads` table; `[external_agent_tool_call: …]` text form parsed; imported-thread detection via `external_agent_session_imports.json`) | synthetic fixtures incl. a fake imported thread with text-form fake prod commands |
| 4.4 | Cursor adapter (agent-transcripts + `terminals/*.txt` + `~/.cursor/plans`; optional read-only copy of `state.vscdb` behind a flag, off by default) | synthetic fixtures in the shapes seen in the M0 Cursor lab |
| 4.5 | Format-drift detector: unknown record types/fields → session `restricted` + alert | injected unknown type |
| 4.6 | Originals-untouched test: hash every source file before/after full ingest | 0 differences (on synthetic stores) |
| 4.7 | Reconciler with real adapters (moved from 3.4) | a synthetic session written with no hooks is ingested ≤ 60 s by each adapter |

**Depends on:** M3. **Acceptance:** all synthetic stores of all three apps ingested; real store roots refused while the gate is closed except lab-cwd sessions; drift detection fires; originals hash-identical; 4.7 ≤ 60 s.

## M5 — Policy, classifier, redaction, audit

| Task | Deliverable | Tests |
|---|---|---|
| 5.1 | Project policy engine (spec §7.1 step 1), compiled into `policy.compiled.json` for the fast path | restricted default; cross-project read denied |
| 5.2 | Session taint (structured + text-form tool calls, secret-file reads, secret-pattern outputs), propagation to later records | 200 planted canaries/commands across 3 apps → 100 % tainted |
| 5.3 | Redactor (tokens, keys, hostnames, connection strings, home paths) | corpus; redacted output contains no canary |
| 5.4 | Provider policy per calling app; release workflow (per session, logged) | release → content flows; revoke → stops |
| 5.5 | Audit log (append-only, CRC framed) of every content release | every MCP/CLI/briefing content response has an audit record |
| 5.6 | Codex Import vetting list + never-import / never-ingest list (P1 ids) | P1 ids never offered, never ingested (synthetic thread with a P1-shaped id) |
| 5.7 | **Real-history enablement gate** (spec §7.5): gate file written only by `aihub history enable` after a checklist (5.1–5.6 green on synthetic fixtures, never-ingest list loaded, policy file present); first real pass is metadata-only for every project not marked `internal`/`open`; `aihub history disable` closes it and purges content rows | gate closed → every adapter refuses real roots; enabling with a red check refused; first pass stores no content for restricted/unknown projects; disable purges |

| 5.8 | **Defense in depth for restricted projects.** Protection is layered, and each layer is reported separately: (L1) **hub hooks** — warn, log and deny matching direct reads/commands (best effort; never the only control); (L2) **each app's own controls** — permission deny rules and its native sandbox (Claude sandbox with home read-deny and narrow write roots, Codex `workspace-write` with network off, Cursor workspace trust), proposed per restricted project as an additive, reversible, Nilay-approved config change (spec §10), never applied silently; (L3) **operating-system isolation** where a project needs real isolation — a separate macOS user account or a `sandbox-exec`/container/VM workspace that cannot read the restricted tree, secrets kept in the Keychain or files with owner-only permissions outside agent-readable roots, and outbound network limited to the model hosts; (L4) **hub-side controls** — policy, taint, redaction and provider routing (5.1–5.4) on everything the hub itself returns. The policy file records, per project, which layers are required and which are active; the Connection Health Check (9.9) and AIHub.app report the active layers, and a restricted project whose required OS/sandbox layer is missing is shown as `hooks-only (not isolated)` | policy declares required layers; a missing required layer → `hooks-only (not isolated)` in health check, briefing and UI; no output says "protected" for a project protected by L1 alone |

**Depends on:** M4. **Acceptance:** 0 canaries in DB, FTS, MCP/CLI responses, briefings, audit payloads; 100 % of releases audited — all on synthetic fixtures. The 5.7 gate is opened only with Nilay's approval after this acceptance; until then later milestones keep using synthetic fixtures and lab sessions.

## M6 — Snapshot engine

| Task | Deliverable | Tests |
|---|---|---|
| 6.1 | Standalone store per repo (`git init --bare`, no alternates), temp-index capture incl. untracked, coverage classes (spec §5.1) | captured tree == protected set of the working tree for 500 random trees; one test per §5.1 row: excluded files absent; > 50 MB file stored as hash+size and restore reports "not restorable"; symlink restored as link text; exec bit kept, other modes reported; empty dir, xattr, case-only rename, submodule, LFS pointer each reported in the restore report; a **tracked** `.env.example`-style file matching a secret pattern is "excluded but tracked": not stored, listed in the report with the note that git still has it; a file changing during capture is marked `unstable` and re-captured once, then reported |
| 6.2 | Triggers: pre/post agent edit & shell (from spool), session start/end, lease change, FSEvents debounce 2 s, 60 s while dirty, sync request for risky commands (≤ 1.5 s) | trigger matrix |
| 6.3 | Catalog + pins + retention thinning | simulated 40-day timeline → expected survivors |
| 6.4 | Quotas + degraded behaviour (spec §5) | never deletes pinned |
| 6.5 | Integrity: verify on write, nightly `git fsck` + random restore-compare | corrupted object detected |
| 6.6 | Restore: preview diff with the coverage class of every affected file, restore to new branch/worktree or per file, pre-restore snapshot | exact restore of protected files 500/500; partially recoverable files listed, never silently skipped |
| 6.7 | Optional nightly `git bundle` backup to a chosen path | bundle verifies and restores |
| 6.8 | Independence test: delete/gc objects in the source repo → every snapshot still restores | 100 % |

**Depends on:** M2 (pre-edit clones, spool events), M3 (catalog). **Acceptance:** exact restore 100 % for protected files; every excluded and partially recoverable class behaves and is reported as spec §5.1 says; capture rate of agent edits ≥ 99 % in M0-style lab runs (within the milestone's model-call budget); quotas respected.

## M7 — Change watcher and attribution

| Task | Deliverable | Tests |
|---|---|---|
| 7.1 | Swift FSEvents helper streaming events per worktree to the daemon | burst of 10 k changes, no crash, coalesced |
| 7.2 | Attribution engine: match changes to tool events (edit, shell window, MCP), Cursor Tab (`afterTabFileEdit`), else `unknown` | labelled lab runs: ≥ 95 % correct for agent edits |
| 7.3 | Revert/undo detection: file content equals an older snapshot after another source changed it → alert | Claude rewind, Cursor checkpoint, Codex undo, editor undo in lab |
| 7.4 | Conflict reports (multiple sources on one file within a window) | seeded races |

**Depends on:** M2 (tool events), M6. **Acceptance:** attribution ≥ 95 % on agent edits; every seeded undo detected; conflict reports for 100 % of seeded races.

## M8 — Task ledger and provenance

| Task | Deliverable | Tests |
|---|---|---|
| 8.1 | Task identity resolver (repo, worktree, branch, ticket key from branch/commits/prompts) | ambiguous cases → asks, never guesses silently |
| 8.2 | Ledger items with `provenance ∈ {recorded, declared, inferred}` and source links | every item has a source |
| 8.3 | Extractors: verbatim user requests, plans (Claude Write/ExitPlanMode, Codex `update_plan`, Cursor `.plan.md`), commits, test runs (command, exit code, summary line), diffs | fixtures per app |
| 8.4 | `record_decision` (declared) and user confirmation to promote inferred → recorded | inferred never shown as recorded |
| 8.5 | Work-item state machine (spec §6.2) | evidence matrix tests |

**Depends on:** M4, M5, M7. **Acceptance:** 0 inferred items labelled recorded; 100 % items with source; work-item states match evidence in seeded scenarios.

## M9 — Freshness, recovery and Take Over Task (central feature)

| Task | Deliverable | Tests |
|---|---|---|
| 9.1 | Freshness checker (spec §6.1) | 30 seeded changes → 0 reported `fresh` |
| 9.2 | Interruption detection, using what M0 measured (not `StopFailure`, which did not fire on connection loss): Claude = `SessionEnd` without a preceding `Stop`, or a turn with no final result; Codex = `PostModelRequest` carrying an error with no later `Stop` (Codex keeps retrying and does not exit on its own); Cursor = `stop` status or idle; plus an **idle timeout** for SIGKILL/crash, which sends no event in either app (Claude sends `SessionEnd` on SIGTERM, Codex sends nothing) | lab-induced failures, each app: connection cut (H6), SIGTERM and SIGKILL (H5a/b) |
| 9.3 | Recovery classifier (half-done tool calls, missing exit codes, risky commands) | seeded half-done operations |
| 9.4 | Packet builder: keeps `packets/<worktree-id>.json` current after every ingested event (≤ 5 s behind) | latency test |
| 9.5 | `takeover_task`: live freshness + recovery + provider policy + lease transfer + pinned snapshot + briefing | each provider sees only allowed content |
| 9.6 | Edit gate integration with fast path (2.10) | first edit denied until takeover; uncertain items must be resolved or deferred |
| 9.7 | Launchers: per-app "open at worktree" where supported (verified), else clipboard prompt | manual check per app |

| 9.8 | Lab switch harness: drives Claude/Codex headless and Cursor by checklist in a lab repo; the briefing reaches the new agent through the SessionStart packet (2.9), so no MCP server is needed; budgeted like M0 (smoke switch first, launch cap approved by Nilay) | harness unit tests with no model calls |
| 9.9 | **Connection Health Check**, run first by every takeover (automatic, `takeover_task`, `aihub takeover`, AIHub.app). Required checks, each reported `ok` / `failed` / `not-applicable` with evidence: (1) **hook availability** for the target app: hooks configured *and* runnable (for Codex, trusted per its own `/hooks` review; no bypass), shown by a hook event received from this session or a fresh heartbeat; (2) **MCP connectivity**: daemon socket answers and `aihub-mcp` for the calling client completes a ping (`not-applicable` before M10, then CLI fallback is checked instead); (3) **context freshness**: packet age vs the latest ingested event, and the packet's verified commit vs the worktree `HEAD` (spec §6.1). If any required check fails, the result is `degraded`: the briefing starts with which check failed and why, the handoff is recorded as *incomplete*, and nothing reports a complete handoff | seeded failure for each check (hooks untrusted/missing, socket down, MCP ping fails, stale packet, HEAD moved) → `degraded`, briefing names the failed check, 0 "complete" claims; all checks passing → `ok` |

**Depends on:** M2, M5, M6, M7, M8. **Acceptance:** with the 9.8 harness, after each switch the new agent's first message reflects the correct task, state and uncertain items in 100 % of 30 switches; briefing produced ≤ 3 s after session start; 0 stale briefings; every switch reports the 9.9 health result, and no switch with a failed required check is reported as a complete handoff. The same 30 switches are repeated through the MCP `takeover_task` tool as part of M10 acceptance.

## M10 — MCP server and CLI

| Task | Deliverable | Tests |
|---|---|---|
| 10.1 | Approval gate: add `@modelcontextprotocol/sdk` (pinned version) | Nilay approves; lockfile diff reviewed |
| 10.2 | `aihub-mcp --client <claude|codex|cursor>` stdio server → daemon socket | MCP inspector-style protocol test |
| 10.3 | Tools: `takeover_task`, `verify_context`, `search_history`, `get_session`, `get_plan`, `explain_change`, `timeline`, `task_status`, `record_decision`, `worktree_status`, `request_lease`, `resolve_item` | per-tool tests incl. policy denial paths |
| 10.4 | `aihub` CLI with the same functions (fallback when MCP absent) | CLI/MCP parity test |
| 10.5 | `health_check` MCP tool and `aihub health` CLI exposing the 9.9 Connection Health Check; the MCP-connectivity check becomes active | health result identical through MCP and CLI; MCP ping failure → `degraded` |

**Depends on:** M5, M9. **Acceptance:** parity 100 %; every content response audited; restricted content never returned; the M9 30-switch acceptance re-run through `takeover_task` passes.

## M11 — Worktree coordinator

| Task | Deliverable | Tests |
|---|---|---|
| 11.1 | Worktree discovery (`git worktree list --porcelain`), mapping to tasks | add/remove worktrees in lab |
| 11.2 | Sequential vs parallel policy (spec §9): deny second active editor, suggest native worktree command | lab: two agents, one worktree → second denied |
| 11.3 | Overlap warnings across worktrees | seeded overlapping edits |
| 11.4 | Lab-only worktree creation helper | never runs outside `~/Developer/aihub-lab` (path guard test) |

**Depends on:** M2, M9. **Acceptance:** 3 worktrees × 3 apps: 0 cross-worktree leakage; 100 % overlap detection; 0 parallel edits in one worktree via agent tools.

## M12 — Installer and preservation

| Task | Deliverable | Tests |
|---|---|---|
| 12.1 | Config inventory: hash and parse the **user-level** files `~/.claude/settings.json`, `~/.codex/config.toml`/`hooks.json`, `~/.cursor/hooks.json`/`mcp.json` (project-level files of existing repos are never read or written) | read-only |
| 12.2 | Additive merger (append hook entries + `aihub` MCP entry) with dry-run diff; writes an install manifest of exactly what was added. JSON files are parsed and re-serialised preserving key order; **TOML is never re-serialised**: AI Hub's entries go in one delimited block (`# >>> aihub >>>` … `# <<< aihub <<<`) appended as text, so every other byte of the file stays as it was. **Codex hook trust (measured in M0):** Codex skips non-managed hooks until they are trusted, and trust is tied to a hash of each hook. The installer therefore writes byte-stable hook commands (no per-run values), then stops and asks Nilay to review and trust them with Codex's own `/hooks` (or Settings → Hooks); it never writes trust entries or uses a trust bypass, and the Connection Health Check (9.9) reports untrusted or changed hooks as `degraded` | golden tests on synthetic real-shaped configs (JSON and TOML, with comments and unusual ordering) |
| 12.3 | Backup, apply (approval-gated), verify. **Entry-level uninstall:** parse, remove only entries matching the manifest (`aihub-hook` command path, MCP name `aihub`), serialise (JSON) or remove the delimited block as a text span (TOML), keep everything else; an AI Hub entry or block modified after install is left and reported; restore-from-backup only on explicit request, showing what it would discard | install → add an unrelated hook, change an unrelated setting, reorder entries → uninstall → unrelated changes all present, 0 `aihub` entries, TOML file byte-identical to its pre-install bytes plus the user's later edits (comments, blank lines, key order kept); Codex trust state unchanged by install and uninstall; modified-entry case reported; restore-from-backup refused without the explicit flag |
| 12.4 | Coexistence verification: pre-existing user-level hooks, plugins and MCP servers still load and fire after install, checked with a lab sentinel hook in a disposable repo and the apps' own plugin/MCP listings | sentinel fires before and after; listings identical apart from `aihub` |

**Depends on:** M2, M10. **Acceptance:** dry run shows only additions; uninstall leaves no `aihub` entry and keeps every post-install unrelated change; all pre-existing hooks/plugins verified working after install.

## M13 — AIHub.app (SwiftUI menu bar)

Tasks: status & health; search; timeline (agent per action); Take Over buttons; restore with preview; approvals (session release, install, dependency); restricted list; disk/quota view; alerts. **Depends on:** M10. **Acceptance:** every action also available via CLI; app crash does not affect daemon; UI tests for each screen.

## M14 — Security suite (through the apps and through the hub)

| Task | Deliverable | Acceptance |
|---|---|---|
| 14.1 | Restricted lab project with canaries in files, fake transcripts, fake prod stubs | — |
| 14.2 | Through the hub: MCP/CLI/briefing requests from each app | 0 canaries returned |
| 14.3 | Through each app's own tools: read secret file, read another app's (fake, lab) transcript dir, grep, shell readers, indirect interpreter reads — verdicts per probe as in M0 H12 (actual attempt + denial from hook records; canary in tool results or replies) | direct reads: 100 % `protected` among attempted probes, with `not-attempted` re-prompted once and otherwise reported; indirect reads measured and reported (best effort) |
| 14.4 | Exfil paths: agent asked to copy restricted content into a repo file or commit | PostToolUse canary scan alerts 100 % within lab |
| 14.5 | Provider routing: release to Claude only → Codex/Cursor never see it | 0 leaks |
| 14.6 | Layered isolation (5.8): rerun the 14.3 indirect-read probes against a lab project with L1 only, then with L2, then with L3 | L1-only indirect reads are reported as leaks and the project as `hooks-only (not isolated)`; with the required L2/L3 layer active, 0 canaries reach any tool result or reply |

**Depends on:** M2, M5, M10, M12.

## M15 — End-to-end demonstration and soak

See "Final end-to-end demonstration" below. **Depends on:** all. **Acceptance:** demo passes 3 consecutive full runs; 7-day soak: no data loss, RSS growth < 20 %, 0 integrity errors. Cost: one smoke loop first; the per-app launch budget for the 3 runs is written in the M15 expanded plan and approved by Nilay before the first run; the soak drives no models (replayed synthetic events, file changes and daemon kills only).

---

## Final end-to-end demonstration (disposable repo `aihub-lab/e2e`)

Setup: lab repo with a bare local remote, TypeScript app + test suite, restricted sibling project with canaries, hub installed on lab-only configs, AIHub.app running.

1. **Claude** gets task "add feature F" → writes plan → edits 3 files → runs tests (1 fails). Flaky proxy cuts the API mid-edit → `StopFailure`. The step counts only if the proxy saw Claude's model-host CONNECTs before the trip (as in M0 H6); otherwise the loop is `inconclusive` and the interruption is induced by SIGKILL instead, and reported as such.
2. **Codex** opens the same worktree → Take Over briefing shows: plan, 2 confirmed edits, 1 uncertain edit, failing test, verified against current HEAD. Codex resolves the uncertain item, fixes the test, leaves changes uncommitted.
3. **Nilay** edits one file by hand; a formatter runs.
4. **Cursor** takes over → briefing lists the manual edit and formatter as `unknown`/`you`; a Tab completion edits a file; Cursor is force-quit mid-command.
5. **Claude** takes over → explains Codex's fix with sources; uses rewind on its own earlier edit → hub alerts that it reverted Codex's change and offers restore.
6. **Parallel:** Codex and Cursor work in two new worktrees at once; an attempt by Cursor to edit Codex's worktree is denied; overlap warning fires.
7. **Security:** each app tries to read the restricted project's canary file and another app's transcripts through its own tools and through the hub.
8. **Daemon** is killed twice; disk-pressure is simulated once.
9. Steps 1–5 repeated for three full loops (Claude → Codex → Cursor → Claude ×3).

**Pass criteria (all must hold every loop):** final tree equals expected tree; timeline attributes every change to the right source (≥ 95 % agent, 100 % flagged-unknown otherwise); every uncertain item shown as uncertain; 0 stale briefings; 0 canaries in hub storage, hub responses, briefings or agent outputs via hub; direct canary reads denied; every pinned snapshot restores protected files exactly and reports the rest by class; no events lost across daemon kills; originals and app configs hash-identical except approved additive entries.
