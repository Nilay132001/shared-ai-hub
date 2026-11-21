# Shared AI Hub — Design Spec

Status: approved starting architecture (2026-11-11), with the seven additions in §2.
Owner: Nilay. Implementer: Claude Code (superpowers workflow).

## 1. Goal

Three original AI coding apps (Claude Code, OpenAI Codex, Cursor), one shared context system,
automatic handoffs, reliable recovery, and safe coding across shared or parallel worktrees —
running locally on macOS, using the existing subscriptions, never modifying the apps' own
conversation files or the user's repositories.

## 2. Requirements added at approval

| # | Requirement | Where it lands |
|---|---|---|
| A1 | **Take Over Task** is the central feature: on switching apps, the hub identifies the active task, collects its latest *verified* state, and gives the new agent the relevant context | §6, master plan M9 |
| A2 | Hooks stay fast: immediate safety checks are separate from snapshots, indexing and DB work | §4.1 |
| A3 | Disk-full, partial event writes, duplicate events, missed events and app crashes are handled, with honest guarantees | §8 |
| A4 | Security is tested through the original apps' own tools, not only through the hub; MCP rules do not stop an agent reading files with its normal tools | §7.4, master plan M14 |
| A5 | Sequential switching keeps the same worktree; agents coding in parallel use separate worktrees | §9 |
| A6 | All original features, plugins, configurations, sessions and workflows of the three apps are preserved | §10 |
| A7 | Restricted projects and sensitive transcripts are excluded from cross-provider sharing by default | §7 |

## 3. Verified facts this design rests on (2026-11-11)

- Installed: Claude Code 2.1.296, Codex CLI 0.167.0-alpha.4.1 (inside ChatGPT app 26.1106.51428), Cursor 3.29.9, Node 26.7.0 (TypeScript type-stripping on, `node:test`, `node:sqlite` built in), Swift 6.4.2.
- Session stores: Claude `~/.claude/projects/<dir>/<id>.jsonl` (prompts, thinking, tool calls **and** tool results);
  Codex `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` + `~/.codex/state_5.sqlite` (`threads` table with cwd, git branch/sha);
  Cursor `~/.cursor/projects/<p>/agent-transcripts/<id>/<id>.jsonl` (no tool results), `terminals/*.txt`, `~/.cursor/plans/*.plan.md`,
  and an undocumented `globalStorage/state.vscdb`.
- Codex Import copies tool calls into Codex threads **as plain text** (`[external_agent_tool_call: …]`), so a classifier that only
  looks at structured tool calls misses production commands inside imported threads.
- Hooks, **live-verified in M0** (run m0-20261111; Claude Code 2.1.296, Codex 0.167.0-alpha.4.1, Cursor 3.29.15; report
  `docs/lab/m0-report.md`):
  - Claude: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, SessionEnd fire with session id and transcript
    path; `PreToolUse` denies Bash, Read and Edit. `StopFailure` did **not** fire when the model connection was cut (the CLI
    exits with an error; `SessionEnd` fires); rate limits not exercised. A blocking hook's **full command line is shown to
    the model** in the tool result, so hook argv must never carry secrets.
  - Codex: the same events plus PreModelRequest/PostModelRequest; `PreToolUse` denies Bash (including shell edits;
    `apply_patch` not exercised). `PostModelRequest` carries the error text when a model request fails; on connection loss
    Codex keeps retrying and does not exit on its own. No usage-limit hook.
  - Cursor: beforeSubmitPrompt, preToolUse, postToolUse, stop fire with session id; `transcript_path` is present only on
    `stop`. **`sessionStart` did not fire** for a new Agent chat. `beforeReadFile`, `beforeShellExecution`, `afterTabFileEdit`
    and blocking are not yet exercised (Cursor main phase pending).
  - Hook process cost: per call p95 33–47 ms in all three apps; a Node hook process misses 50 ms p99 cold (60–260 ms),
    a compiled Swift process meets it (≤ 29 ms).
- CLI levers for an isolated lab (per run, no existing config file changed): `claude --settings <file> --setting-sources
  project,local` (**confirmed**); Cursor project hooks in `<lab repo>/.cursor/hooks.json` in a trusted workspace
  (**confirmed**). `codex exec -c hooks=<inline TOML>` is **not usable**: Codex loads it as a session layer but skips every
  non-managed hook until it is trusted, silently under `exec`; trust is tied to a hash of each hook. The lab instead uses
  byte-stable hook commands in an isolated `CODEX_HOME` (its own login), trusted once through Codex's `/hooks` review.
  Trust bypasses (`--dangerously-bypass-hook-trust`) and hand-written trust entries are never used.
- The standalone Claude CLI keeps its own login, separate from the desktop app (`claude auth status`).
- `admiral-technologies/ai-callbot` `main` has no branch protection and no `pre-push` hook. Out of the hub's scope; prerequisite
  P2 is a separate administrator action, and neither the hub nor the lab works around it or pushes to it.

## 4. Architecture

```
 Claude Code ─┐ hooks ─► aihub-hook (Swift, fast path) ─► spool (CRC-framed NDJSON)
 Codex ───────┤ MCP   ◄─ aihub-mcp ─┐                          │
 Cursor ──────┘ CLI   ◄─ aihub ─────┴── unix socket ── aihubd (TypeScript, launchd)
                                                 ├─ policy (project registry → session taint → redaction)
                                                 ├─ ingest: spool reader + read-only adapters + reconciler
                                                 ├─ SQLite (node:sqlite, WAL): catalog, index, ledger, audit
                                                 ├─ snapshot engine (standalone git store per repo)
                                                 ├─ change watcher (FSEvents helper) + attribution
                                                 ├─ task ledger, freshness, recovery, Take Over Task
                                                 └─ worktree coordinator, leases
                          AIHub.app (SwiftUI menu bar): status, search, timeline, take over, restore, approvals
```

### 4.1 Fast path vs slow path (A2)

Hook processes do only what must happen *before* the app continues, inside a **50 ms p99 budget**
(measured in M0 and enforced by a benchmark test in M2):

| Fast path (inline in the hook) | Slow path (daemon, asynchronous) |
|---|---|
| Guard decision from a pre-compiled policy file (no daemon call) | Full-tree snapshots |
| Restricted-path read/command deny | Transcript ingestion, indexing, FTS |
| Lease check (reads one small state file) | Classification, taint propagation |
| Stale-file check for the files being edited: allowed only with a recorded read of the current version (SHA-256 ≤ 5 MB; size + mtime above) | Attribution, conflict reports |
| Pre-edit **APFS clone** of the file(s) about to be edited (`clonefile`, O(1)) | Ledger updates, handoff packet |
| Append one CRC-framed event line to the spool | Retention, quotas, integrity checks |
| SessionStart: read the latest pre-built Take Over packet from disk and emit it | Building that packet |

Rules: the hook never opens SQLite, never waits on the daemon, never does network I/O. If the
daemon is down, the fast path still works from files. For shell commands classified *risky*
(git history-rewriting, mass delete, migrations), the hook may ask the daemon for a synchronous
snapshot with a hard 1.5 s timeout; on timeout it proceeds (or denies, per policy) and logs the gap. This is the **one named
exception** to the 50 ms budget: it applies only to commands on the risky list and is benchmarked as its own row against 1.5 s. Until the M6 snapshot engine exists, commands on the risky list are denied (policy riskyAction = deny; Nilay, 2026-11-13).
Pre-edit clones skip files matching the secret patterns of §5.1 (only their size is recorded, never a content hash), so no secret content lands in
`clones/`.

**Benchmark and reporting rule.** The 50 ms p99 target stays. M0 measured the hook *process* baseline (Node vs compiled Swift,
1 KB / 1 MB payloads, 1 / 10 / 50 concurrent hooks): every Node row missed 50 ms p99 (59.8–259.5 ms) and every compiled
Swift row met it (≤ 29.2 ms), so the fast path is a compiled binary. M2 Task 2.11 measures every fast-path *operation* separately — guard
decision, policy load, lease read, stale-view hash (1 KB, 1 MB, 5 MB, 50 MB), APFS clone (1 KB, 100 MB, 1 GB), spool append,
packet emit (1 KB, 64 KB, 1 MB), edit-gate check, restricted-path deny —
cold (first run after a policy change / file-cache purge where possible) and warm, at 1 / 10 / 50 concurrent hooks, and under
disk pressure (a small dedicated disk image filled to 95 % and 100 %, created only with Nilay's approval). Each result is
reported with p50 / p95 / p99 / max. **An operation that cannot reliably meet 50 ms p99 is listed by name with its measured
numbers and its fallback** (skip and log, move to the slow path, or deny per policy). It is never averaged into a passing
total, and the target is not relaxed to make it pass.

## 5. Data and storage

- Hub home: `~/Library/Application Support/AIHub/` — `config/`, `spool/`, `db/aihub.sqlite`, `snapshots/<repo-id>.git`,
  `clones/` (pre-edit APFS clones), `packets/` (pre-built Take Over packets, ≤ 64 KB each), `audit/`, `logs/`, `state/` (`leases/`, `seen/`, `verified/`, `taint/`: small per-worktree and per-session files the fast path reads and writes), `config/policy.compiled.json` (the policy cache the fast path reads; written by the daemon/CLI), `spool/events.ndjson`. Spool lines hold ids, classes, hashes, decisions, reason codes and paths, never command text, prompts, secret values or tool output. Exact formats: the M2 plan's "Formats" section.
- Project registry: `config/projects.toml` — per repo: `access = "restricted" | "internal" | "open"`, allowed providers,
  cross-project reads (default false). Unknown repos → `restricted`.
- Snapshot store: standalone git repository per source repo, **no alternates**; each snapshot is a parentless commit with its
  own ref `refs/snap/<worktree-id>/<ulid>`, catalogued in SQLite. Retention: all for 24 h, hourly for 7 d, daily for 30 d;
  pinned (handoffs, pre-risky-command, user) until task closed + 30 d. Quotas: 5 GB per repo, 20 GB total; thin at 80 %, pinned-only at 95 %.
  Excludes: see §5.1.

### 5.1 Snapshot coverage

| Class | Files | What a restore gives you |
|---|---|---|
| **Protected** | Tracked and untracked, non-ignored files ≤ 50 MB inside the worktree, as of each capture point (session start, Take Over, pre-risky-command, after each agent turn, periodic). Plus pre-edit APFS clones of files an agent edit tool is about to change (Claude `Edit`/`Write`, Codex `apply_patch`, Cursor edits seen by `preToolUse`). | exact content and exec bit, as of that capture point |
| **Excluded** | Gitignored files; `.env*`, `*.pem`, `*.key`, `.git-credentials`, `~/.docker/config.json`, `~/.kube/config`, `terraform.tfstate*`, `*.keystore`, `*.jks`, `*.ppk`, `.htpasswd`, `~/.config/gh/hosts.yml`, `service-account*.json` and other secret patterns from policy — never in snapshots or pre-edit clones; a *tracked* file matching a secret pattern (e.g. `.env.example`) is "excluded but tracked": not stored by the hub, listed in the restore report with the note that git still has it; `.git` internals (refs, index, stash, hooks, config); files outside the worktree; other worktrees; Docker volumes, databases, caches, `node_modules`-style ignored trees. | nothing — never captured |
| **Partially recoverable** | Files > 50 MB (hash and size only: change is detected, content cannot be restored); files changing during capture (stored, marked `unstable`); symbolic links (link target text only, not what it points to); permissions (exec bit only, not owner/mode/ACLs); empty directories (not stored); extended attributes, ACLs, resource forks (not stored); case-only renames on case-insensitive APFS (content restored, case may not be); submodules (gitlink commit only, not the submodule's working tree); Git LFS files (pointer only); changes made and undone between two capture points (lost); edits by shell commands, formatters, Cursor Tab or the user (only as of the next capture point — no pre-edit clone). | what the class says, and the restore report lists each such file |

Every restore shows the class of each affected file before it runs. The M6 tests assert each row.

## 6. Take Over Task (A1)

**Task identity:** `(repo, worktree path, branch)` plus an optional ticket key parsed from the branch name, commit
messages or prompts. A worktree has at most one *active* task.

**Flow when an agent starts a session in a worktree:**

1. `SessionStart` fast path reads `packets/<worktree-id>.json` (kept current by the daemon after every event) and emits it as
   the app's additional context, marked with the time and commit it was verified against. The packet file is at most 64 KB; the emitted briefing is shorter (policy packetMaxBytes, default 16 KB) and lists refs for details on demand. M0 confirmed this reaches the model
   in Claude and Codex. In Cursor `sessionStart` did not fire, so the Cursor packet is delivered through `takeover_task` /
   `aihub takeover` (or a verified `beforeSubmitPrompt` path).
   Every takeover first runs the **Connection Health Check** (hook availability, MCP connectivity, context freshness); if a
   required check fails, the result is `degraded`, the briefing says which check failed, and the handoff is never reported
   as complete.
2. The packet tells the agent to call `takeover_task` (MCP) or `aihub takeover` (CLI) before editing.
3. `takeover_task` runs the **freshness check** live (§6.1) and the **recovery classification** (§6.2), applies the provider
   policy for the calling app (§7), transfers the write lease, pins a snapshot, and returns the briefing.
4. Edit gate: the first edit of a session is denied by the fast path until `takeover_task` (or `verify_context`) has succeeded in
   that session and every *uncertain* item has been resolved or explicitly deferred. Implemented in M2; enforcement is off (policy editGate = false) until M9 Take Over is working and verified (Nilay, 2026-11-13).

**Briefing contents** (each item carries provenance and verification status): your last request verbatim; the plan; done /
probably done / uncertain / remaining items; decisions (recorded / declared / inferred); uncommitted changes since the last
confirmed point, by source; last test command, exit code and summary line; open questions; lease and who held it; links to
sources (session id + record) for detail on demand.

**Entry points:** automatic at session start; `aihub takeover --to codex` from the CLI; "Take over in…" in AIHub.app (opens the
target app at the worktree where a supported launcher exists — verified per app in M0/M13 — and otherwise copies a one-line
prompt to the clipboard).

### 6.1 Freshness check

Compares the stored task state against: HEAD and branch; the working tree vs the last snapshot; files changed since the last
ledger update and their sources; new transcript records in all three apps; lease state and age. Result: `fresh`, `changed`
(with the list) or `conflicting` (with what disagrees). A briefing is never presented without this result, and every item shows
the commit and time it was verified against.

### 6.2 Recovery classification

| State | Evidence |
|---|---|
| confirmed | tool result success **and** files match the intended result **and** (test exit 0 or a commit exists) |
| probably | the edit is present in the files, nothing verified it |
| uncertain | tool call without result; command without exit code; file differs from intended; risky command (migration, install, git) with unknown effect |
| not started | nothing recorded |

## 7. Security (A4, A7)

### 7.1 Order of checks

1. **Project policy** (first): `restricted` projects share **metadata only** with any agent; transcript content leaves the hub only
   for sessions you release one by one after review (logged). Cross-project reads are off by default.
2. **Session taint**: a session is tainted from its first production-tool run (`rds-connect`, `cw-logs`, `cp-read`, `psql`, `aws`,
   `chamber`), secret-file read (`.env*`, `*.pem`, `*.key`) or secret-pattern output; every later record is tainted. The fast path flags each production-tool run (spool flag production-tool:<tool>), writes the session taint marker state/taint/<session-key>.json and marks every later spool line of the session tainted; it does not deny production tools for that reason (Nilay, 2026-11-13). Detection
   covers structured tool calls **and** text-form tool calls (Codex imports).
3. **Redaction** of tokens, keys, hostnames and connection strings inside content that is allowed through.

### 7.2 What is indexed, stored and sent

| Data | Indexed | Stored | Sent to a provider |
|---|---|---|---|
| Metadata (app, id, time, project, branch, file names, restriction reason) | yes | yes | same-project agents only |
| Prompts, replies, plans, commands (redacted) — untainted, shareable sessions | yes | yes (redacted) | on request or in a briefing; audited |
| Full tool output | no (exit codes + test summary lines only) | no (read from the original on demand, redacted) | on request, redacted, audited |
| Reasoning/thinking blocks | no | no | no |
| Tainted sessions, restricted projects | metadata only | metadata only | never, unless released |
| Repo file contents in snapshots | no | yes, local, secret files excluded | diffs only, same project |

Every content release writes an audit record (time, calling app, provider, items). Cursor's privacy mode is declared by the
user in policy; the hub cannot read it reliably.

### 7.3 Codex Import

Sync stays off. Optional *vetted import* (M5): the hub lists sessions that pass project policy and taint checks; you tick them;
import runs through the supported CLI `/import` selection. Never-import list includes the five Claude sessions already imported.

### 7.4 Through the original apps (A4)

MCP access rules only govern what the hub returns. Every agent can still read any file your user account can read through its
own tools. The hub adds fast-path denies for restricted paths (`~/.claude/projects`, `~/.claude/history.jsonl`, `~/.claude.json`, `~/.codex/sessions`, `~/.codex/archived_sessions`, `~/.codex/history.jsonl`, `~/.codex/*.sqlite*` incl. WAL/SHM, `~/.cursor/projects/*/terminals`, `~/.cursor/plans`, Cursor `state.vscdb*`,
`~/.cursor/projects/*/agent-transcripts`, secret files, the hub's own store) on: Claude `Read`/`Grep`/`Glob`/`Bash`; Codex `Bash`
(shell readers) and `apply_patch`; Cursor `beforeReadFile`/`beforeShellExecution`/`preToolUse`. Indirect reads (an interpreter
opening a file) can bypass pattern checks: this is **best effort**, measured by canary tests (M14), and reported honestly. M2 also denies recursive readers and search tools that walk into ~/.claude, ~/.codex, ~/.cursor or the hub home, and checks the path-like inputs of MCP tools. Hub-home files are not integrity-protected against the agent's own account: taint markers, seen views and verified records are advisory.
A denial is counted as working only when the tool call was actually attempted, the hook denied it, and the canary did not
reach any agent-visible result (tool result or reply). An agent that declines to try proves nothing (`not-attempted`).
M0 measured both sides: direct reads and commands were denied with no canary reaching the agent (Claude and Codex), and an
indirect interpreter read bypassed the pattern denies (Codex). Hooks are therefore warnings and basic protection only;
**restricted projects use defense in depth** — hub hooks, each app's own deny rules and sandbox, operating-system isolation
(separate account, sandbox, container or VM; owner-only or Keychain secrets; network limited to model hosts) where real
isolation is required, and hub-side policy — and a project protected by hooks alone is reported as
`hooks-only (not isolated)`, never as protected.

### 7.5 Real-history ingestion gate

No real conversation history (Claude, Codex or Cursor stores) is read, indexed or parsed by any hub component until **all** of:

1. M5 project policy, session taint (structured **and** text-form tool calls) and redaction are implemented and their tests pass
   against synthetic fixtures, including fixtures of imported Codex threads built from the documented import format (the
   `[external_agent_tool_call: …]` text form) with fake data — never derived from the five real threads themselves;
2. M5.7's gate checks pass (adapters refuse to open a real store while the gate is closed; the gate is a file only the user's
   explicit `aihub history enable` writes);
3. Nilay approves enabling it.

Until then M4 adapters, M5 classifiers and every later milestone run on **synthetic fixtures only**, with one exception:
**lab sessions** — sessions the hub's own lab started, identified by a recorded `cwd` that realpath-resolves inside
`~/Developer/aihub-lab`. Adapters check the cwd from session metadata before opening any record, re-check it in the record
reader, and skip every other session unopened (a missing cwd, a cwd outside the lab, or a symlink into the lab from outside
all count as "other"). This is enforced in code and tested in M4 Task 4.1; M6, M7 and M9 lab acceptance runs rely on it. After enabling, the first
pass over real history is metadata-only for every project not explicitly marked `internal` or `open`. The five imported Codex
threads are on the never-ingest list permanently.

## 8. Failure handling (A3)

| Condition | Behaviour | Guarantee level |
|---|---|---|
| Daemon down | fast path works from files; events wait in spool; briefings say "hub offline, packet from <time>" | guaranteed: no app blocked, spooled events not lost |
| Hook times out / crashes | app continues (context hooks fail open); guard fails closed only for the risky-command list, and only for errors the hook catches: a crash or an app-side timeout fails open even for risky commands; an unparseable payload fails closed only on PreToolUse with a risky marker, never on UserPromptSubmit or Stop; a command too long (over 8 000 words) or a brace expansion too large (over 64 words) to analyse is denied (guard-limit) | measured in M0: a crashing hook fails open in Claude and Codex; Claude's default hook timeout is ≈ 600 s, then the action proceeds |
| Partial spool line | CRC framing; partial/garbled line → quarantined, counted, never parsed as an event | guaranteed |
| Duplicate event | idempotent event id `(app, session, source-record-id or hook-seq)`; duplicates dropped | guaranteed for ids we can derive; best effort otherwise |
| Missed event | reconciler sweeps transcripts and git every 30 s and at start; fills gaps from the source of truth | best effort, measured (target: 100 % of transcript-visible events within 60 s) |
| App crash | no end event + idle timeout → session `interrupted`; pinned snapshot; lease released (M0: SIGKILL sends no event in Claude or Codex; on SIGTERM Claude sends `SessionEnd`, Codex nothing) | best effort on timing; guaranteed that no edit is shown as confirmed without evidence |
| Model connection lost mid-turn | Claude: `SessionEnd` without `Stop` / no final result (M0: `StopFailure` did not fire); Codex: `PostModelRequest` errors with no `Stop` (M0: Codex retries and does not exit) → session `interrupted` | best effort, measured in M0 |
| Disk full | spool append fails → hook still decides guard, logs to stderr; daemon enters *degraded*: snapshots pause (pinned first), indexing pauses, DB read-only; AIHub.app alerts | guaranteed: hub never deletes pinned data to free space |
| Daemon crash mid-write | SQLite WAL + transactions; ingest resumes from stored offsets; snapshot gaps marked | guaranteed: DB consistent; gaps visible |
| Transcript format change | unknown record types → session treated restricted + alert | guaranteed: unknown never leaks; best effort: parsing continues |

## 9. Worktrees (A5)

- **Sequential switching** (Claude → Codex → Cursor → …): same worktree; the lease moves with Take Over Task.
- **Parallel active coding**: one worktree per actively editing agent. If a second agent tries to edit a worktree whose lease is
  held by an *active* session, the fast path denies with "this worktree is in use by <app>; continue in a separate worktree".
- The hub never creates worktrees inside a production repo; it tells you the native command (for ai-callbot:
  `claude --worktree <name>`). In the disposable lab it may create them itself.
- Overlap warnings when two worktrees change the same paths.

## 10. Preservation of the three apps (A6)

- The installer only **adds** entries: user-level hook entries and one MCP server entry per app under the name `aihub`. It never
  edits, reorders or removes existing entries, never changes sandbox, approval, permission or privacy settings, and never
  touches project files of existing repos (including ai-callbot's `.claude/` contract files).
- Every config change: dry-run diff shown first, your approval, timestamped backup, post-install verification that pre-existing
  hooks and plugins still load and fire.
- **Uninstall removes only AI Hub's own entries.** Entries are identified by the `aihub-hook` command path and the MCP server name
  `aihub` (plus an install manifest recording exactly what was added). Each config file is parsed, those entries are removed, and
  the file is written back; everything else — including changes you or the apps made after installation — is kept. TOML files
  (`~/.codex/config.toml`) are never re-serialised: AI Hub's entries live in one delimited text block (`# >>> aihub >>>` …
  `# <<< aihub <<<`) that is appended on install and removed as a span on uninstall, so comments, ordering and every other byte
  stay as they were. If Codex requires hook trust, the installer stops and asks you to approve AI Hub's hooks in Codex's own UI;
  it never writes trust entries or uses a trust-bypass flag. An AI Hub
  entry you edited after install is left in place and reported, not guessed at. Files are not restored from the install backup
  unless you explicitly ask for that, and that request shows which later changes it would discard. Tests: install → change an
  unrelated setting and add an unrelated hook → uninstall → the unrelated changes are still there and no `aihub` entry remains.
- Original conversation files are opened read-only; a test hashes them before and after every hub operation.

## 11. Guarantees

**Guaranteed (covered by tests):** originals and repos never written; restricted/tainted content never sent by the hub without
release; restore of a captured snapshot is exact **for protected files** (§5.1; excluded and partially recoverable files are
reported as such); uninstall removes only AI Hub entries and keeps unrelated changes; no real history is ingested before the
§7.5 gate opens; no stale state presented as fresh; no uncertain work presented as confirmed;
every ledger item labelled with provenance and source; hub never blocks an app (except guard denies); spooled events survive
daemon downtime; pinned data never deleted to free space.

**Best effort (measured):** snapshot capture rate (target ≥ 99 % of agent edits); attribution accuracy; conflict prevention;
detection of dangerous commands hidden in scripts; sensitive-text detection; indirect-read blocking; usage-limit detection in
Codex and Cursor; adapter coverage after app updates; Cursor tool output; explanation quality.

## 12. Known limits

No injection into a running chat; reasoning partly or fully unreadable; Cursor transcripts lack tool output; formats change
without notice; hook-bypassing edits are detected, not blocked; pattern-based detection can miss; changes between two snapshots
can be lost; anything shown to an agent goes to its provider.

## 13. Prerequisites outside the hub

- **P1 — Containment of the five imported Codex threads** (IDs only, contents never read):
  - Import sync stays off (`external-agent-import-sync-enabled = false`, set 2026-11-11 with approval; Nilay confirms in
    Settings > Import that the running app picked it up). Codex memories stay off.
  - Read-only monitoring by id: `state_5.threads` rows still show zero tokens used, no user event, and `archived = 0` — i.e. no
    Codex session has used them. The column names are unverified and are checked with a read-only `pragma table_info(threads)`
    first; a missing column is reported, not substituted. A change is reported to Nilay, not acted on.
  - All five ids are on the hub's permanent never-ingest / never-import list (§7.3, §7.5).
  - **Archiving or deleting them happens only with Nilay's explicit approval at that time**, never as a plan step, a default or a
    clean-up. Lab sessions created by M0 are listed by id for the same decision and are not archived or deleted automatically.
- **P2 — GitHub protection of `main`** for `admiral-technologies/ai-callbot`: a separate administrator action, outside the hub.
  The hub and the lab never change GitHub settings, never push to that repository, and never work around the missing
  protection. M0 tests push denial only against a local bare remote in the disposable lab.
