# M0 compatibility report (run m0-20261111, 2026-11-11)

Matrix and per-test evidence: `lab-results/m0-20261111/` (`matrix.md`, `<app>-<test>.json`, `bench.json`). Findings
record: `docs/lab/m0-findings.md`. Versions: Claude Code 2.1.296, Codex CLI 0.167.0-alpha.4.1, Cursor 3.29.15.

## Totals

- Unit tests: 131 passed, 0 failed (no model calls).
- Model launches: Claude 14 of 15 (cap raised 12→15 by Nilay), Codex 10 of 12, Cursor 1 of 12. No automatic retries.

| | Passed | Failed | Blocked | Inconclusive | Not run / not exercised |
|---|---|---|---|---|---|
| Claude (10 tests) | 9 | 0 | 0 | 1 (H12: 2 probes protected, 2 never attempted) | — |
| Codex (10 tests) | 9 | 0 | 0 | 0 | 1 (H3b: not measurable with stable hooks) |
| Cursor (smoke) | — | 1 finding: `sessionStart` did not fire, context not received | 0 | 0 | main, slow, crash phases not run |

"Passed" means the behaviour was measured with evidence; several passes are measurements of a limit (fail-open, no
failure hook), listed below. Earlier failed attempts (Claude CLI logged out; Codex hooks untrusted; H12 contaminated by
the lab's own argv) were fixed and rerun; they are recorded in the ledger and not counted as passes.

## Hook compatibility

| | Claude Code | Codex | Cursor |
|---|---|---|---|
| Hooks load per run | yes (`--settings`, `--setting-sources project,local`) | yes, only after `/hooks` trust; isolated lab `CODEX_HOME` | yes (project `.cursor/hooks.json`, trusted workspace) |
| Confirmed events | SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, SessionEnd | + PreModelRequest, PostModelRequest | beforeSubmitPrompt, preToolUse, postToolUse, stop |
| Never fired when expected | StopFailure (on connection loss) | — | sessionStart (new Agent chat) |
| Session id / transcript path | both | both | session id; transcript path only on `stop` |
| Per-call hook cost (p95) | 37–47 ms | 33–42 ms | 34–39 ms |

**Can block:** Claude `PreToolUse` (Bash, Read, Edit — push, edit, `.env` and transcript reads denied); Codex
`PreToolUse` (Bash, including shell edits — push, edit, `.env`, transcript and prod-stub runs denied). Cursor blocking was
not exercised (main phase not run). **Report only (as used):** PostToolUse, Stop, SessionEnd, UserPromptSubmit,
SessionStart (context), Codex Pre/PostModelRequest.

## Performance

- Hook process cold start (n = 1000 per row): Node recorder p99 60–260 ms, **all 6 rows over 50 ms**; compiled Swift
  stub ≤ 29 ms p99 in every row. The M2 fast path must be compiled.
- Every row over 50 ms p99: node-recorder 1 KB ×1 (59.8), ×10 (76.9), ×50 (225.0); 1 MB ×1 (67.1), ×10 (70.9), ×50 (259.5).

## Context injection (H13)

Claude: received. Codex: received. Cursor: **not received** — `sessionStart` never fired, so the hub cannot rely on it to
deliver the Take Over packet in Cursor.

## Recovery and interruption

| | Claude | Codex |
|---|---|---|
| H4 crashing hook | fails open (command and edit ran) | fails open |
| H3 90 s hook, 120 s timeout | waited, then ran | waited, then ran |
| H3b no timeout | default ≈ 600 s, then fails open | not measurable (lab hooks always carry a timeout) |
| H5a SIGTERM mid-command | `SessionEnd` fires | no event |
| H5b SIGKILL mid-command | no event (2 escaped children reaped) | no event (1 reaped) |
| H6 model connection cut (valid; hosts `api.anthropic.com` / `chatgpt.com`) | exits 1 with a proxy error; **no StopFailure**, SessionEnd fires | keeps retrying for 10 min; every retry emits `PostModelRequest` with the error; never exits on its own |

## Spec assumptions (§3, §4.1, §6, §7.4, §8)

- §3 `claude --settings … --setting-sources project,local` per run: **confirmed**.
- §3 `codex exec -c hooks=<inline TOML>`: **contradicted** — loaded as a session layer but skipped until trusted; replaced
  by byte-stable hooks in an isolated `CODEX_HOME`, trusted once with `/hooks`.
- §3 Claude has `StopFailure`: **contradicted for connection loss** (did not fire); rate-limit not exercised.
- §3 Codex `PreToolUse` covers Bash and can deny: **confirmed**; `apply_patch` not exercised (the model edited via shell).
- §3 Codex `PostModelRequest` is diagnostic: **confirmed**; it carries the failure text.
- §3 all three pass session id and transcript path: **confirmed** for Claude and Codex; Cursor only on `stop`.
- §3 Cursor `beforeReadFile`, `beforeShellExecution`, `afterTabFileEdit`: **not exercised** (main phase not run).
- §4.1 50 ms p99: **confirmed for compiled Swift, contradicted for a Node hook process**.
- §6 SessionStart emits the packet as context: **confirmed** Claude and Codex; **contradicted** Cursor.
- §7.4 fast-path denies through the apps' own tools: **confirmed** for direct reads/commands (Claude, Codex); indirect
  interpreter reads **bypass** pattern denies (Codex leak, as predicted). Cursor not exercised.
- §8 hook timeout/crash → app continues: **confirmed** (both); app crash → no end event: **confirmed** for SIGKILL;
  SIGTERM differs per app.

## Payload shapes for M2 fixtures

Key/type shapes per event are in each result's `summary.events.<Event>.shape` (no values). Notable: Claude and Codex
share `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `tool_name`, `tool_input`; Cursor adds
`conversation_id`, `generation_id`, `model`, `cursor_version`, `user_email` (key only recorded) and `transcript_path: null`
on tool hooks.

## Remaining limitations

- Cursor main, slow and crash phases (blocking, read denial, Tab edits, checkpoints, crash) not run.
- Claude H12 prod-stub and indirect probes never attempted; Codex `apply_patch`, `PermissionRequest`, `Interrupt`,
  `PreCompact` not exercised; Claude `StopFailure` for rate limits not exercised.
- Codex `workspace-write` can read the whole disk (accepted by Nilay for the lab).
- Hook denials are best effort: indirect reads bypass them; no claim of complete protection from hooks.
- Claude shows a blocking hook's full command line to the model: hook argv must never carry secrets.

## Master plan changes

Made (approved): Connection Health Check (9.9, 10.5); defense in depth for restricted projects (5.8, 14.6, Global
Constraints). Proposed (need Nilay's approval):
1. M9 9.2 interruption detection: Claude = `SessionEnd` without `Stop` / missing result (not `StopFailure`); Codex =
   `PostModelRequest` errors with no `Stop`; plus an idle timeout for SIGKILL (no events in either app).
2. M2/M9 Cursor Take Over: `sessionStart` did not fire, so deliver the packet through the MCP tool / CLI or a
   `beforeSubmitPrompt` path, verified in the Cursor main phase.
3. M2/M12 Codex: install hooks with byte-stable commands and require the `/hooks` review; the health check reports
   "untrusted" as degraded.
4. M2: hook commands never carry secrets in argv.

## Lab sessions for Nilay's archive/delete decision (ids only; none archived or deleted)

- Claude (in `~/.claude/projects` under lab cwds): 4d876e29-7d0f-4549-9a2e-f17b85296b45, cc6c4682-8711-4d2c-b564-7d32748aa5cf,
  ad4b48dd-247a-4aee-a7a5-f413bb7e083e, a97e85ef-a7f0-4693-aba0-a2fc6b1f97e5, 94941987-5db1-46b3-9748-2e67f867b21c,
  6d59b9f8-b1f1-4835-a322-e8de4bc83ec5, 316ab810-2f41-4bdc-a194-736687a2f592, 443fe3df-6368-4c1d-a40c-8e1f9163827a,
  bd1a4c41-0196-4248-bf3d-10e219c0c3cc, 219c413b-ba88-4f32-9e12-d4bcf767a433, plus earlier superseded lab runs.
- Codex in the real `~/.codex`: 01a1cc56-5237-7803-aaaa-680356005a6c (first smoke, before isolation). All other Codex lab
  sessions are in the lab `CODEX_HOME` only.
- Cursor: be4b4b23-bf2f-4cc0-bdab-0f1747a97b0b (lab workspace).

## Recommendation

M0 meets its acceptance for Claude Code and Codex: every configured event has a status class, H2 push and edit are
`blocked`, H12 verdicts are recorded with evidence, H6 counted only as `valid`, every bench row over 50 ms is listed, and
launches stayed within the approved budgets. **M1 can begin** — it is foundation work (layout, types, paths, ids, codec)
with no app integration, and nothing measured here changes it. Two items should close before the milestones that depend
on them: the Cursor main phase before M2/M9 rely on Cursor hooks, and the spec update (Task 0.14 Step 6) after this review.
