# Shared AI Hub

A local hub for your Mac that lets **Claude Code**, **Codex** and **Cursor** share work safely.

If you use more than one AI coding agent, you hit the same problems: one agent stops (rate limit, crash, end of day) and the next one starts from zero; two agents edit the same worktree at once; an agent changes your configs and you can't get them back. Shared AI Hub runs as a small daemon on your machine and sits between the agents to fix that.

> **Status:** all milestones (M0–M15) are built and pass the full test suite on synthetic data. It has **not** been installed or run live with real models yet. Treat it as pre-release.

## What it does

- **Take Over a task.** When one agent stops, the next one that opens the worktree gets a briefing built from verified state (commit, ledger, snapshots), so it can carry on where the last one left off.
- **One agent per worktree.** Leases make sure only one agent holds a worktree at a time. An idle agent that is still connected keeps its lease; you can release a stuck one yourself.
- **Snapshots you can restore.** Configs and worktrees are snapshotted before risky changes, verified, and restorable.
- **Security policy with human approval.** Risky actions need your approval. Agents cannot approve on your behalf, and commands that touch your real home folder are refused for agents.
- **No prompts stored.** The hub keeps state and evidence, never prompt text or free-form messages.
- **Leak checks.** A canary lab checks that secrets and private content never come back out through the hub or reach the wrong app.
- **MCP server and CLI.** Agents talk to the hub over MCP; you use the `aihub` command.
- **Menu-bar app.** `AIHub.app` shows hub status. It hands every write or human-only command to Terminal instead of running it itself.
- **Installer.** Connects Claude Code, Codex and Cursor to the hub, with a preview, your approval, and a restore path.

What it does **not** do: agents can't chat with each other or ask each other questions. Handoff is one-way.

## Layout

| Path | What's in it |
|---|---|
| `packages/core` | Shared contracts, policy and function definitions |
| `packages/daemon` | The `aihubd` daemon: spool, leases, snapshots, Take Over |
| `packages/mcp` | MCP server the agents connect to |
| `packages/cli` | The `aihub` command and installer |
| `packages/fixtures` | Synthetic test data and fake secrets (no real secrets in the repo) |
| `swift/` | Swift components, including `swift/AIHubApp` (menu-bar app) |
| `swift-approvals/` | Approvals helper (Touch ID / system dialog) |
| `lab/`, `bench/` | Hook lab, canary lab and soak harness |
| `docs/` | Design spec, master plan and milestone reports |

## Requirements

- macOS
- Node.js 26 or newer
- Swift toolchain (Xcode) for the Swift parts

## Run the tests

```bash
npm ci
npm test
```

`npm test` runs `scripts/check.sh`: every Node test, the Swift test suites and the TypeScript typecheck. It uses synthetic data only and makes no model calls. Use `npm run test:node` to run just the Node tests.

## Not done yet

These steps change your real machine or launch real models, so they haven't been run:

- Installing the launchd services and the helpers
- Running the installer against real Claude Code, Codex and Cursor configs
- Live acceptance tests with real models and a 7-day soak

## Docs

- Design spec: [`docs/superpowers/specs/2026-11-11-shared-ai-hub-design.md`](docs/superpowers/specs/2026-11-11-shared-ai-hub-design.md)
- Master plan: [`docs/superpowers/plans/2026-11-11-shared-ai-hub-master-plan.md`](docs/superpowers/plans/2026-11-11-shared-ai-hub-master-plan.md)

## License

Copyright (C) 2026 Nilay Vaghela. Licensed under the [GNU AGPL-3.0](LICENSE). If you run a modified version as a service, you must publish your changes under the same license.
