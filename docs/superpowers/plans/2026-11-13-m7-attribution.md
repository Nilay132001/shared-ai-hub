# M7 — Change Watcher and Attribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status: PLAN ONLY (2026-11-13). M7 is not approved for implementation.** Nothing here may be implemented until Nilay
approves M7 and its dependencies (M2, M6) have passed their acceptance criteria. The labelled lab run (Task 7.6, gate
G-M7-LAB) additionally needs a model-launch budget approved by Nilay.

**Goal:** Watch every active worktree for file changes with a Swift FSEvents helper and attribute each change to the
agent tool call that made it (or honestly to `unknown`), detect reverts/undos and report conflicts.

**Architecture:** A Swift helper `aihub-fswatch` (one process, spawned by the daemon) streams coalesced, CRC-framed
change batches per worktree on stdout; it never reads content. The daemon's `FsWatchClient` validates the stream,
detects lost messages (seq gaps) and restarts the helper under a crash-loop guard. `AttributionProcessor` filters
gitignored paths, hashes changed files (never secret-pattern files), matches each change to spool tool events (exact for
edit tools naming the path, window for one shell/MCP call, otherwise `unknown`), checks reverts against M6 snapshot blobs
and conflicts against recent attributions, and stores immutable `AttributionV1` rows that M8, M9, M10 and M13 read.

**Tech Stack:** Swift 6.4 (CoreServices FSEvents, CryptoKit, Swift Testing), Node 26 (TypeScript type stripping,
`node:test`, `node:sqlite`, `node:child_process`), git (`check-ignore` read-only). No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-11-shared-ai-hub-design.md` (§4 architecture, §5.1 coverage, §6.1 freshness
inputs, §7 security, §8 failure handling, §11 guarantees). Master plan: `docs/superpowers/plans/2026-11-11-shared-ai-hub-master-plan.md`
M7 (tasks 7.1–7.4).

**Contracts:** publishes `NOTES/contracts/m7-attribution.md` (draft v6) — this plan matches it exactly. Consumes
`m2-formats.md` draft v6 (§1 spool record: `id`, `at`, `app`, `session`, `event`, `worktree`, `tool`, `decision`,
`paths`, `flags`; §3 `secretPatterns`, `staleMaxBytes`), `m3-interfaces.md` draft v5 (§3 `events` read by `seq`,
migration-append rule with per-version goldens, §4 disk modes), `m6-snapshots.md` draft v4 (§7 tool → class table, `notifyFsChange`, `blobsOf`,
`pendingRestore`). M8 and M9 consume this milestone's `AttributionV1` and `AttributionStore`.

## Global Constraints

- Never write to `~/.claude/projects`, `~/.codex/sessions`, `~/.codex/*.sqlite`, `~/.cursor/projects`, Cursor
  `state.vscdb`, or any existing repository; open them read-only. M7 never writes inside a watched worktree (the helper
  only observes; `git check-ignore` is read-only and runs with `GIT_OPTIONAL_LOCKS=0`).
- All development and testing happens in `~/Developer/shared-ai-hub` and disposable lab repos under `~/Developer/aihub-lab/`.
- Synthetic data only until the 5.7 gate opens; the only real transcripts any code may read are lab sessions it started
  itself (spec §7.5). Unit tests never call a model and never launch claude/codex/cursor.
- Fake secrets and canaries are built at runtime; no real-looking literal in source.
- Hooks are not isolation; spec §11 caps every claim: attribution accuracy is **best effort (measured)**.
- No dependency installs, launchd installs or app-config writes without Nilay's explicit approval at that step.
- Model-call cost: smoke run first, written per-app launch budget, no automatic retries, cheapest adequate model.
- Conventional Commits; one commit per task minimum; every commit ends with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push; never merge into `main` (the coordinator merges
  after independent review). Never delete files or directories.
- If a guard, hook or permission blocks any command: stop that line, report the exact command and message.
- **Cursor Tab (`afterTabFileEdit`) and Cursor checkpoints are BLOCKED** on the unrun Cursor M0 main phase: the
  `cursor-tab` source is reserved and never produced; Cursor checkpoint reverts are not tested.
- **Never attribute a change to the user.** Anything not matched to an agent tool event is `unknown`.
- **No file content, size or hash ever crosses the helper pipe; no secret-pattern file is hashed or named in clear.**

## Dependencies

| Needs | From | Why | State 2026-11-13 |
|---|---|---|---|
| `AIHubHookCore` `CRC32`, `Frame`, `JSONValue`, `JSONWriter` | M2 Task 2.0 (`Codec.swift`) | helper framing byte-identical to `frame.ts` | M2 approved, not merged |
| spool events in `events.payload` | M2 §1 + M3 ingest | tool-call windows | M2/M3 approved, not merged |
| `db.ts` (`openDb`, `tx`), `schema.ts` (`MIGRATIONS`), component registration | M3 Tasks 3.1+ | persistence, daemon wiring | M3 approved, not merged |
| tool → class table, `notifyFsChange`, `blobsOf`, `pendingRestore` | M6 (`m6-snapshots.md` v4) | classification, triggers, revert detection, restores | plan only |
| secret matcher with policy `secretPatterns` | M2 `PathClass` / M5 | secret files never hashed | M2 approved; M5 plan only |

M7 may not start until M2 and M6 acceptance criteria pass (master plan). Pure parts (Tasks 7.0, 7.1a, 7.2–7.4, 7.6
scorer) can be built against the contracts in parallel once M7 is approved (interfaces draft §10).

## Approval gates

| Gate | What | Status |
|---|---|---|
| G-M7 | Implement M7 | **closed** — Nilay approves after M6 |
| G-M7-LAB | Labelled lab run for the ≥ 95 % attribution acceptance (model launches; proposed budget in Task 7.6) | **closed** — needs Nilay's budget approval |
| — | Cursor Tab / checkpoints | **BLOCKED** on the Cursor M0 main phase (Nilay, manual) |

## Verified in scratch vs not

Verified 2026-11-13 (fix round 1) in a fresh scratch copy of `main` @ d3f740e plus prerequisite overlays: the **M3
implementation** branch `claude/impl-s3-m3-daemon-2226b6` @ ed0c332 (`packages/daemon` as implemented, including its
version-agnostic schema tests) and M2 plan @ bc723c1 `swift/Sources/AIHubHookCore/Codec.swift`, with this plan's and the
M8 plan's code extracted from the documents: every M7 test passes (Node 45 new tests; Swift 17 new tests including the
5 000-file burst against the real helper, the in-process overflow and the history-gap rescan); M3's own suite passes
with the M7/M8 migrations and goldens (one M3 test line adjusted, see M8 Task 8.3); full `sh scripts/check.sh` green
(see the M7/M8 report for counts).
**Not verified in scratch:** the merged `Package.swift` (scratch used a manifest with only `AIHubHookCore` from M2;
the merged manifest above adds exactly the three M7 entries to M2's final manifest); migration version numbers in the
real order (scratch: M7 = 2 because M6 was absent); daemon component wiring (Task 7.5 Step 6); M6 port bindings
(`blobsOf`, `pendingRestore` are faked in tests); M3 `spoolCaughtUp` binding; the lab run (gate G-M7-LAB).

## File Structure

| File | Responsibility |
|---|---|
| `packages/core/src/contracts/fswatch.ts` | helper ↔ daemon message types, limits, strict validators |
| `packages/core/src/contracts/attribution.ts` | `AttributionV1`, sources, `sourceKey`, validator |
| `scripts/gen-contract-goldens-m7.ts`, `testdata/contracts/{fswatch,attribution}/v1/*.json` | shared TS/Swift goldens |
| `swift/Sources/AIHubFSWatchCore/FSWatchProtocol.swift` | message/command encoding and parsing |
| `swift/Sources/AIHubFSWatchCore/PathRules.swift` | absolute → worktree-relative, `.git` filtering |
| `swift/Sources/AIHubFSWatchCore/FlagMap.swift` | FSEvents bits → contract flags and rescan reasons |
| `swift/Sources/AIHubFSWatchCore/Coalescer.swift` | per-worktree accumulation, overflow, part splitting, seq |
| `swift/Sources/AIHubFSWatchCore/Watcher.swift` | FSEvents streams, timers, command handling |
| `swift/Sources/aihub-fswatch/main.swift` | stdin/stdout process shell |
| `packages/daemon/src/fswatch/client.ts` | spawn, validate, seq check, watchdog, restart guard |
| `packages/daemon/src/attribution/tool-calls.ts` | spool Pre/Post pairing into windowed tool calls |
| `packages/daemon/src/attribution/engine.ts` | the three match rules |
| `packages/daemon/src/attribution/revert.ts`, `conflict.ts` | 7.3 and 7.4 (pure) |
| `packages/daemon/src/attribution/schema.ts`, `store.ts` | migration SQL, persistence and read API |
| `packages/daemon/src/attribution/hash.ts`, `git-ignore.ts` | file identity (sha256 + git blob), gitignore filter |
| `packages/daemon/src/attribution/spool-window.ts` | recent tool events from M3 `events` by `seq` cursor (no new index) |
| `scripts/gen-schema-golden.ts`, `packages/daemon/test/fixtures/schema-v<N>.sql` | per-version schema golden (M3 v5 rule) |
| `packages/daemon/src/attribution/processor.ts` | one batch → attributions |
| `packages/daemon/src/attribution/watcher-service.ts` | client → processor wiring, resume state, rescans, read-only |
| `packages/daemon/src/attribution/score.ts` | accuracy against labels (synthetic replay, lab run) |

Tests sit beside them: `packages/core/test/contracts/*.contract.test.ts`, `packages/daemon/test/{fswatch,attribution}/`,
`swift/Tests/AIHubFSWatchCoreTests/`. `scripts/check.sh` finds every new `*.test.ts` under `packages/` automatically and
runs `swift test`.

---

### Task 7.0: Contract modules and goldens (fswatch stream, attribution result)

**Files:**
- Create: `packages/core/src/contracts/fswatch.ts`
- Create: `packages/core/src/contracts/attribution.ts`
- Create: `scripts/gen-contract-goldens-m7.ts`
- Create: `testdata/contracts/fswatch/v1/messages.json`
- Create: `testdata/contracts/attribution/v1/valid.json`
- Create: `testdata/contracts/attribution/v1/invalid.json`
- Test: `packages/core/test/contracts/fswatch.contract.test.ts`
- Test: `packages/core/test/contracts/attribution.contract.test.ts`

**Interfaces:**
- Consumes: `packages/core/src/frame.ts` (`encodeFrame`, `decodeFrame`), `packages/core/src/types.ts` (`App`, `isApp`,
  `EventId`, `Ulid`, `WorktreeId`).
- Produces: `fswatch.ts` — `FSWATCH_CONTRACT`, `FS_FLAGS`, `RESCAN_REASONS`, `FS_ERROR_CODES`, `MAX_FLUSH_PATHS = 10_000`,
  `MAX_BATCH_CHANGES = 1_000`, `MAX_PATH_BYTES = 1_024`, `MAX_LINE_BYTES = 1_048_576`, types `FsFlag`, `FsChange`,
  `FsCommand`, `FsMessage` (incl. the `watching` reply with `deviceUuid` and `currentEventId`), `RescanReason`, `Parsed<T>`, functions `isRelPath(x)`, `parseFsCommand(x): Parsed<FsCommand>`,
  `parseFsMessage(x): Parsed<FsMessage>`. `attribution.ts` — `ATTRIBUTION_CONTRACT`, types `EpochMs`, `Sha256Hex`,
  `AttributionSource`, `SourceKind`, `Confidence`, `ChangeKind`, `AttributionV1`, `SOURCE_KINDS`, functions
  `sourceKey(s)`, `isAttributionSource(x)`, `isAttributionPath(x)`, `parseAttribution(x)` (`exact` edit needs Pre and Post
  evidence; `window` is allowed for shell, MCP and Pre-only edit sources).

- [ ] **Step 1: Write the failing contract tests**

`packages/core/test/contracts/fswatch.contract.test.ts` (complete file):

```ts
// packages/core/test/contracts/fswatch.contract.test.ts — M7 Task 7.0: golden messages parse and frame byte-exactly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeFrame, encodeFrame } from '../../src/frame.ts';
import { parseFsCommand, parseFsMessage, isRelPath, MAX_BATCH_CHANGES } from '../../src/contracts/fswatch.ts';

const G = JSON.parse(readFileSync(new URL('../../../../testdata/contracts/fswatch/v1/messages.json', import.meta.url), 'utf8'));
const W = '990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad';

test('every golden message and command validates and frames to its golden line', () => {
  for (const m of G.messages) {
    assert.equal(encodeFrame(m.value), m.line, m.name);
    const d = decodeFrame(m.line);
    assert.ok(d.ok, m.name);
    assert.deepEqual(parseFsMessage(d.ok ? d.value : null), { ok: true, value: m.value }, m.name);
  }
  for (const c of G.commands) {
    assert.equal(encodeFrame(c.value), c.line, c.name);
    assert.equal(parseFsCommand(c.value).ok, true, c.name);
  }
});

test('invalid messages are rejected with a reason', () => {
  const batch = structuredClone(G.messages.find((m: { name: string }) => m.name === 'batch').value);
  const cases: [string, object][] = [
    ['unknown key', { ...batch, extra: 1 }],
    ['seq 0', { ...batch, seq: 0 }],
    ['event id not decimal', { ...batch, eventIdTo: '0x10' }],
    ['event id > u64', { ...batch, eventIdTo: '18446744073709551616' }],
    ['from > to', { ...batch, eventIdFrom: '20', eventIdTo: '10' }],
    ['absolute path', { ...batch, changes: [{ path: '/etc/passwd', flags: ['modified'] }] }],
    ['dotdot path', { ...batch, changes: [{ path: 'a/../b', flags: ['modified'] }] }],
    ['unknown flag', { ...batch, changes: [{ path: 'a', flags: ['content'] }] }],
    ['flags out of order', { ...batch, changes: [{ path: 'a', flags: ['is-file', 'created'] }] }],
    ['no flags', { ...batch, changes: [{ path: 'a', flags: [] }] }],
    ['unsorted', { ...batch, changes: [{ path: 'b', flags: ['modified'] }, { path: 'a', flags: ['modified'] }] }],
    ['duplicate', { ...batch, changes: [{ path: 'a', flags: ['modified'] }, { path: 'a', flags: ['created'] }] }],
    ['part > parts', { ...batch, part: 2, parts: 1 }],
    ['empty changes', { ...batch, changes: [] }],
    ['too many changes', { ...batch, changes: Array.from({ length: MAX_BATCH_CHANGES + 1 }, (_, i) => ({ path: `f${String(i).padStart(5, '0')}`, flags: ['modified'] })) }],
    ['content leaked', { ...batch, changes: [{ path: 'a', flags: ['modified'], sha256: 'x' }] }],
    ['bad reason', { v: 1, t: 'must-rescan', worktree: W, seq: 1, path: '', reason: 'seq-gap', eventIdTo: null }],
    ['bad worktree', { v: 1, t: 'heartbeat', at: -1 }],
    ['v2', { v: 2, t: 'bye' }],
    ['unknown t', { v: 1, t: 'file-content' }],
  ];
  for (const [name, x] of cases) assert.equal(parseFsMessage(x).ok, false, name);
  assert.equal(parseFsCommand({ v: 1, t: 'watch', worktree: W, root: 'relative/root', sinceEventId: null }).ok, false);
  assert.equal(parseFsCommand({ v: 1, t: 'watch', worktree: 'x', root: '/r', sinceEventId: null }).ok, false);
  assert.equal(parseFsCommand({ v: 1, t: 'watch', worktree: W, root: '/r', sinceEventId: 5 }).ok, false);
});

test('isRelPath', () => {
  for (const p of ['a', 'a/b', '.git/HEAD', 'ü/x y']) assert.equal(isRelPath(p), true, p);
  for (const p of ['', '/a', './a', 'a/./b', 'a//b', 'a/', '..', 'a\0b', 'x'.repeat(1025)]) assert.equal(isRelPath(p), false, p);
});
```

`packages/core/test/contracts/attribution.contract.test.ts` (complete file):

```ts
// packages/core/test/contracts/attribution.contract.test.ts — M7 Task 7.0: AttributionV1 goldens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAttribution, sourceKey, SOURCE_KINDS } from '../../src/contracts/attribution.ts';

const load = (f: string) => JSON.parse(readFileSync(new URL(`../../../../testdata/contracts/attribution/v1/${f}`, import.meta.url), 'utf8'));
const valid = load('valid.json') as { name: string; value: Record<string, unknown> }[];
const invalid = load('invalid.json') as { name: string; error: string; patch: Record<string, unknown> }[];

test('every valid golden parses unchanged', () => {
  for (const g of valid) assert.deepEqual(parseAttribution(g.value), { ok: true, value: g.value }, g.name);
});

test('one golden per source kind except the BLOCKED cursor-tab', () => {
  const kinds = new Set(valid.map((g) => (g.value.source as { kind: string }).kind));
  for (const k of SOURCE_KINDS) if (k !== 'cursor-tab') assert.ok(kinds.has(k), k);
});

test('every invalid golden fails with its named error', () => {
  const base = valid[0].value;
  for (const g of invalid) assert.deepEqual(parseAttribution({ ...base, ...g.patch }), { ok: false, error: g.error }, g.name);
});

test('sourceKey: agents by app+session, all unknowns are one source', () => {
  const e = 'a'.repeat(64);
  assert.equal(sourceKey({ kind: 'agent-edit-tool', app: 'claude', sessionId: 's', spoolEventId: e as never, tool: 'Edit' }),
    sourceKey({ kind: 'agent-shell-window', app: 'claude', sessionId: 's', spoolEventId: e as never, tool: 'Bash' }));
  assert.equal(sourceKey({ kind: 'unknown' }), 'unknown');
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/core/test/contracts/fswatch.contract.test.ts packages/core/test/contracts/attribution.contract.test.ts`
Expected: FAIL — `ENOENT` for `testdata/contracts/fswatch/v1/messages.json` / `ERR_MODULE_NOT_FOUND` for `../../src/contracts/fswatch.ts`.

- [ ] **Step 3: Write the contract modules**

`packages/core/src/contracts/fswatch.ts` (complete file):

```ts
// packages/core/src/contracts/fswatch.ts — aihub-fswatch helper <-> daemon stream (contract m7-attribution.md §1, draft v1).
// Pure: types, vocabularies and strict runtime validators. Lines on the pipe are CRC-framed (frame.ts).
import type { EpochMs } from './attribution.ts';
import type { WorktreeId } from '../types.ts';

export const FSWATCH_CONTRACT = Object.freeze({ name: 'fswatch', version: 1 });

export const FS_FLAGS = Object.freeze([
  'created', 'removed', 'renamed', 'modified', 'inode-meta', 'xattr', 'owner', 'is-dir', 'is-file', 'is-symlink', 'git-meta',
] as const);
export type FsFlag = (typeof FS_FLAGS)[number];
export const RESCAN_REASONS = Object.freeze([
  'must-scan-subdirs', 'user-dropped', 'kernel-dropped', 'root-changed', 'event-id-wrapped', 'overflow', 'history-done-gap',
] as const);
export type RescanReason = (typeof RESCAN_REASONS)[number];
export const FS_ERROR_CODES = Object.freeze(['root-missing', 'stream-failed', 'bad-command'] as const);
export type FsErrorCode = (typeof FS_ERROR_CODES)[number];

export const MAX_FLUSH_PATHS = 10_000;   // more distinct paths in one flush -> must-rescan 'overflow'
export const MAX_BATCH_CHANGES = 1_000;  // changes per batch part
export const MAX_PATH_BYTES = 1_024;     // a longer path makes the flush 'overflow'
export const MAX_LINE_BYTES = 1_048_576; // no line on the pipe is longer

export interface FsChange { path: string; flags: FsFlag[] }
export type FsCommand =
  | { v: 1; t: 'watch'; worktree: WorktreeId; root: string; sinceEventId: string | null }
  | { v: 1; t: 'unwatch'; worktree: WorktreeId }
  | { v: 1; t: 'shutdown' };
export type FsMessage =
  | { v: 1; t: 'hello'; helperVersion: string; pid: number }
  | { v: 1; t: 'watching'; worktree: WorktreeId; deviceUuid: string | null; currentEventId: string }   // reply to watch
  | { v: 1; t: 'batch'; worktree: WorktreeId; seq: number; eventIdFrom: string; eventIdTo: string; at: EpochMs;
      changes: FsChange[]; coalesced: number; part: number; parts: number }
  | { v: 1; t: 'must-rescan'; worktree: WorktreeId; seq: number; path: string; reason: RescanReason; eventIdTo: string | null }
  | { v: 1; t: 'error'; worktree: WorktreeId | null; code: FsErrorCode; message: string }
  | { v: 1; t: 'heartbeat'; at: EpochMs }
  | { v: 1; t: 'bye' };

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const HEX64 = /^[0-9a-f]{64}$/;
const DEC_U64 = /^(0|[1-9][0-9]{0,19})$/;
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const isNat = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const isPos = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 1;
const isU64 = (x: unknown): x is string => typeof x === 'string' && DEC_U64.test(x) && BigInt(x) <= 18446744073709551615n;
const isWid = (x: unknown): x is WorktreeId => typeof x === 'string' && HEX64.test(x);

/** Worktree-relative POSIX path: non-empty, no leading '/', no '.' or '..' segment, no NUL, <= MAX_PATH_BYTES. */
export function isRelPath(x: unknown): x is string {
  if (typeof x !== 'string' || x === '' || x.startsWith('/') || x.includes('\0')) return false;
  if (Buffer.byteLength(x) > MAX_PATH_BYTES) return false;
  return x.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

function exactKeys(o: Record<string, unknown>, keys: string[]): string | null {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length > 0) return `unknown keys: ${extra.length}`;
  const missing = keys.filter((k) => !(k in o));
  return missing.length > 0 ? `missing ${missing.join(',')}` : null;
}

function parseChange(x: unknown): boolean {
  if (!isObj(x) || exactKeys(x, ['path', 'flags']) !== null || !isRelPath(x.path) || !Array.isArray(x.flags)) return false;
  const seen = new Set<string>();
  let last = -1;
  for (const f of x.flags) {
    const i = (FS_FLAGS as readonly unknown[]).indexOf(f);
    if (i < 0 || seen.has(f as string) || i < last) return false;   // known, unique, vocabulary order
    seen.add(f as string); last = i;
  }
  return x.flags.length > 0;
}

export function parseFsCommand(x: unknown): Parsed<FsCommand> {
  if (!isObj(x) || x.v !== 1) return { ok: false, error: 'not a v1 object' };
  const bad = (e: string) => ({ ok: false as const, error: e });
  switch (x.t) {
    case 'watch': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'root', 'sinceEventId']); if (k) return bad(k);
      if (!isWid(x.worktree)) return bad('worktree');
      if (typeof x.root !== 'string' || !x.root.startsWith('/') || x.root.includes('\0')) return bad('root');
      if (x.sinceEventId !== null && !isU64(x.sinceEventId)) return bad('sinceEventId');
      return { ok: true, value: x as unknown as FsCommand };
    }
    case 'unwatch': { const k = exactKeys(x, ['v', 't', 'worktree']); if (k) return bad(k); if (!isWid(x.worktree)) return bad('worktree'); return { ok: true, value: x as unknown as FsCommand }; }
    case 'shutdown': { const k = exactKeys(x, ['v', 't']); if (k) return bad(k); return { ok: true, value: x as unknown as FsCommand }; }
    default: return bad('unknown t');
  }
}

export function parseFsMessage(x: unknown): Parsed<FsMessage> {
  if (!isObj(x) || x.v !== 1) return { ok: false, error: 'not a v1 object' };
  const bad = (e: string) => ({ ok: false as const, error: e });
  const ok = () => ({ ok: true as const, value: x as unknown as FsMessage });
  switch (x.t) {
    case 'hello': {
      const k = exactKeys(x, ['v', 't', 'helperVersion', 'pid']); if (k) return bad(k);
      return typeof x.helperVersion === 'string' && x.helperVersion !== '' && isPos(x.pid) ? ok() : bad('hello fields');
    }
    case 'watching': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'deviceUuid', 'currentEventId']); if (k) return bad(k);
      if (!isWid(x.worktree) || !isU64(x.currentEventId)) return bad('watching fields');
      return x.deviceUuid === null || (typeof x.deviceUuid === 'string' && /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(x.deviceUuid)) ? ok() : bad('deviceUuid');
    }
    case 'batch': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'seq', 'eventIdFrom', 'eventIdTo', 'at', 'changes', 'coalesced', 'part', 'parts']); if (k) return bad(k);
      if (!isWid(x.worktree) || !isPos(x.seq) || !isU64(x.eventIdFrom) || !isU64(x.eventIdTo) || !isNat(x.at)) return bad('batch header');
      if (BigInt(x.eventIdFrom) > BigInt(x.eventIdTo)) return bad('event id range');
      if (!isPos(x.part) || !isPos(x.parts) || x.part > x.parts) return bad('part');
      if (!Array.isArray(x.changes) || x.changes.length === 0 || x.changes.length > MAX_BATCH_CHANGES) return bad('changes length');
      if (!isNat(x.coalesced)) return bad('coalesced');
      let prev: string | null = null;
      for (const c of x.changes) {
        if (!parseChange(c)) return bad('change');
        const p = (c as FsChange).path;
        if (prev !== null && Buffer.compare(Buffer.from(prev), Buffer.from(p)) >= 0) return bad('changes not sorted/unique');
        prev = p;
      }
      return ok();
    }
    case 'must-rescan': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'seq', 'path', 'reason', 'eventIdTo']); if (k) return bad(k);
      if (!isWid(x.worktree) || !isPos(x.seq)) return bad('rescan header');
      if (x.path !== '' && !isRelPath(x.path)) return bad('path');
      if (!(RESCAN_REASONS as readonly unknown[]).includes(x.reason)) return bad('reason');
      if (x.eventIdTo !== null && !isU64(x.eventIdTo)) return bad('eventIdTo');
      return ok();
    }
    case 'error': {
      const k = exactKeys(x, ['v', 't', 'worktree', 'code', 'message']); if (k) return bad(k);
      if (x.worktree !== null && !isWid(x.worktree)) return bad('worktree');
      return (FS_ERROR_CODES as readonly unknown[]).includes(x.code) && typeof x.message === 'string' ? ok() : bad('error fields');
    }
    case 'heartbeat': { const k = exactKeys(x, ['v', 't', 'at']); if (k) return bad(k); return isNat(x.at) ? ok() : bad('at'); }
    case 'bye': { const k = exactKeys(x, ['v', 't']); return k ? bad(k) : ok(); }
    default: return bad('unknown t');
  }
}
```

`packages/core/src/contracts/attribution.ts` (complete file):

```ts
// packages/core/src/contracts/attribution.ts — attribution result (contract m7-attribution.md §2, draft v1). Pure.
import { isApp } from '../types.ts';
import type { App, EventId, Ulid, WorktreeId } from '../types.ts';

export type EpochMs = number;
export type Sha256Hex = string;

export const ATTRIBUTION_CONTRACT = Object.freeze({ name: 'attribution', version: 1 });

export type AttributionSource =
  | { kind: 'agent-edit-tool'; app: App; sessionId: string; spoolEventId: EventId; tool: string }
  | { kind: 'agent-shell-window'; app: App; sessionId: string; spoolEventId: EventId; tool: string }
  | { kind: 'agent-mcp'; app: App; sessionId: string; spoolEventId: EventId; tool: string }
  | { kind: 'cursor-tab'; sessionId: string | null }   // BLOCKED: never produced until afterTabFileEdit is verified
  | { kind: 'hub-restore'; snapshot: Ulid }
  | { kind: 'unknown' };
export type SourceKind = AttributionSource['kind'];
export const SOURCE_KINDS: readonly SourceKind[] = Object.freeze(
  ['agent-edit-tool', 'agent-shell-window', 'agent-mcp', 'cursor-tab', 'hub-restore', 'unknown'] as const);
export type Confidence = 'exact' | 'window' | 'none';
export type ChangeKind = 'created' | 'modified' | 'removed' | 'renamed';

export interface AttributionV1 {
  v: 1; id: Ulid; worktree: WorktreeId;
  path: string;                     // worktree-relative POSIX, or 'secret:<sha256 of canonical absolute path>'
  at: EpochMs;
  change: ChangeKind;
  contentSha256: Sha256Hex | null;
  blob: string | null;              // git blob id (sha1, 40 hex) of the same content: compared with M6 snapshot trees (7.3)
  source: AttributionSource;
  confidence: Confidence;
  candidates: AttributionSource[];
  evidence: EventId[];
  revertOf: { snapshot: Ulid; snapshotAt: EpochMs; overwrote: AttributionSource } | null;
  conflict: { otherSources: AttributionSource[]; windowMs: number } | null;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string' && x !== '';
const isNat = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

/** Stable identity of a source for "distinct source" comparisons (conflicts, reverts). Two unknowns are one source. */
export function sourceKey(s: AttributionSource): string {
  switch (s.kind) {
    case 'agent-edit-tool': case 'agent-shell-window': case 'agent-mcp': return `agent:${s.app}:${s.sessionId}`;
    case 'cursor-tab': return `cursor-tab:${s.sessionId ?? ''}`;
    case 'hub-restore': return `hub-restore:${s.snapshot}`;
    case 'unknown': return 'unknown';
  }
}

export function isAttributionSource(x: unknown): x is AttributionSource {
  if (!isObj(x)) return false;
  switch (x.kind) {
    case 'agent-edit-tool': case 'agent-shell-window': case 'agent-mcp':
      return isApp(x.app) && isStr(x.sessionId) && typeof x.spoolEventId === 'string' && HEX64.test(x.spoolEventId) && isStr(x.tool);
    case 'cursor-tab': return x.sessionId === null || isStr(x.sessionId);
    case 'hub-restore': return typeof x.snapshot === 'string' && ULID.test(x.snapshot);
    case 'unknown': return Object.keys(x).length === 1;
    default: return false;   // e.g. 'user': the hub never attributes a change to the user
  }
}

export function isAttributionPath(x: unknown): x is string {
  if (typeof x !== 'string' || x === '') return false;
  if (x.startsWith('secret:')) return HEX64.test(x.slice(7));
  return !x.startsWith('/') && !x.includes('\0') && x.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

export function parseAttribution(x: unknown): { ok: true; value: AttributionV1 } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error });
  if (!isObj(x) || x.v !== 1) return bad('not a v1 object');
  if (typeof x.id !== 'string' || !ULID.test(x.id)) return bad('id');
  if (typeof x.worktree !== 'string' || !HEX64.test(x.worktree)) return bad('worktree');
  if (!isAttributionPath(x.path)) return bad('path');
  if (!isNat(x.at)) return bad('at');
  if (!['created', 'modified', 'removed', 'renamed'].includes(x.change as string)) return bad('change');
  if (x.contentSha256 !== null && !(typeof x.contentSha256 === 'string' && HEX64.test(x.contentSha256))) return bad('contentSha256');
  if (x.blob !== null && !(typeof x.blob === 'string' && HEX40.test(x.blob))) return bad('blob');
  if ((x.contentSha256 === null) !== (x.blob === null)) return bad('hash pair');
  if (x.change === 'removed' && x.contentSha256 !== null) return bad('removed file has a hash');
  if (typeof x.path === 'string' && x.path.startsWith('secret:') && x.contentSha256 !== null) return bad('secret file hashed');
  if (!isAttributionSource(x.source)) return bad('source');
  if (!['exact', 'window', 'none'].includes(x.confidence as string)) return bad('confidence');
  const s = x.source as AttributionSource;
  if (x.confidence === 'exact' && !(s.kind === 'agent-edit-tool' || s.kind === 'hub-restore')) return bad('exact needs an edit tool or a hub restore');
  if (x.confidence === 'window' && !(s.kind === 'agent-shell-window' || s.kind === 'agent-mcp' || s.kind === 'agent-edit-tool')) return bad('window needs an agent source');
  if (x.confidence === 'none' && s.kind !== 'unknown' && s.kind !== 'cursor-tab') return bad('none needs unknown');
  if (s.kind === 'agent-shell-window' && x.confidence === 'exact') return bad('shell is never exact');
  if (!Array.isArray(x.candidates) || !x.candidates.every(isAttributionSource)) return bad('candidates');
  if (!Array.isArray(x.evidence) || !x.evidence.every((e) => typeof e === 'string' && HEX64.test(e))) return bad('evidence');
  if ((s.kind === 'agent-edit-tool' || s.kind === 'agent-shell-window' || s.kind === 'agent-mcp') && !x.evidence.includes(s.spoolEventId)) return bad('evidence lacks the source event');
  if (x.confidence === 'exact' && s.kind === 'agent-edit-tool' && x.evidence.length < 2) return bad('exact needs Pre and Post evidence');
  if (x.revertOf !== null) {
    const r = x.revertOf;
    if (!isObj(r) || typeof r.snapshot !== 'string' || !ULID.test(r.snapshot) || !isNat(r.snapshotAt) || !isAttributionSource(r.overwrote)) return bad('revertOf');
  }
  if (x.conflict !== null) {
    const c = x.conflict;
    if (!isObj(c) || !Array.isArray(c.otherSources) || c.otherSources.length === 0 || !c.otherSources.every(isAttributionSource) || !isNat(c.windowMs) || c.windowMs === 0) return bad('conflict');
  }
  return { ok: true, value: x as unknown as AttributionV1 };
}
```

- [ ] **Step 4: Write the golden generator and generate the fswatch goldens**

`scripts/gen-contract-goldens-m7.ts` (complete file):

```ts
// scripts/gen-contract-goldens-m7.ts — writes testdata/contracts/fswatch/v1/messages.json (M7 Task 7.0).
// Re-run only when the contract version changes: node scripts/gen-contract-goldens-m7.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { encodeFrame } from '../packages/core/src/frame.ts';

const W = '990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad';
const valid: [string, object][] = [
  ['hello', { v: 1, t: 'hello', helperVersion: '0.7.0', pid: 4242 }],
  ['watching', { v: 1, t: 'watching', worktree: W, deviceUuid: '6B29FC40-CA47-1067-B31D-00DD010662DA', currentEventId: '18446744073709551000' }],
  ['batch', { v: 1, t: 'batch', worktree: W, seq: 1, eventIdFrom: '18446744073709551000', eventIdTo: '18446744073709551615', at: 1700000000000,
    changes: [{ path: '.git/HEAD', flags: ['modified', 'is-file', 'git-meta'] }, { path: 'src/ünïcode "q".ts', flags: ['created', 'modified', 'is-file'] }],
    coalesced: 7, part: 1, parts: 1 }],
  ['must-rescan-overflow', { v: 1, t: 'must-rescan', worktree: W, seq: 2, path: '', reason: 'overflow', eventIdTo: '99' }],
  ['must-rescan-subdir', { v: 1, t: 'must-rescan', worktree: W, seq: 3, path: 'build/out', reason: 'must-scan-subdirs', eventIdTo: null }],
  ['error', { v: 1, t: 'error', worktree: null, code: 'bad-command', message: 'unknown t' }],
  ['heartbeat', { v: 1, t: 'heartbeat', at: 1700000010000 }],
  ['bye', { v: 1, t: 'bye' }],
];
const commands: [string, object][] = [
  ['watch', { v: 1, t: 'watch', worktree: W, root: '/Users/fake/dev/lab-repo', sinceEventId: '123456789012345678' }],
  ['watch-now', { v: 1, t: 'watch', worktree: W, root: '/Users/fake/dev/lab-repo', sinceEventId: null }],
  ['unwatch', { v: 1, t: 'unwatch', worktree: W }],
  ['shutdown', { v: 1, t: 'shutdown' }],
];
const out = {
  messages: valid.map(([name, value]) => ({ name, value, line: encodeFrame(value) })),
  commands: commands.map(([name, value]) => ({ name, value, line: encodeFrame(value) })),
};
mkdirSync(new URL('../testdata/contracts/fswatch/v1/', import.meta.url), { recursive: true });
writeFileSync(new URL('../testdata/contracts/fswatch/v1/messages.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${out.messages.length} messages, ${out.commands.length} commands`);
```

Run: `node scripts/gen-contract-goldens-m7.ts`
Expected: `wrote 8 messages, 4 commands`; `testdata/contracts/fswatch/v1/messages.json` exists (the Swift tests in Task 7.1a read the same file).

- [ ] **Step 5: Write the attribution goldens**

`testdata/contracts/attribution/v1/valid.json` (complete file):

```json
[
 {"name":"edit-exact","value":{"v":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","path":"src/app.ts","at":1700000001000,"change":"modified","contentSha256":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","blob":"aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d","source":{"kind":"agent-edit-tool","app":"claude","sessionId":"s-1","spoolEventId":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","tool":"Edit"},"confidence":"exact","candidates":[],"evidence":["ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","1111111111111111111111111111111111111111111111111111111111111111"],"revertOf":null,"conflict":null}},
 {"name":"shell-window","value":{"v":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAW","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","path":"dist/out.js","at":1700000002000,"change":"created","contentSha256":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","blob":"aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d","source":{"kind":"agent-shell-window","app":"codex","sessionId":"c-9","spoolEventId":"1111111111111111111111111111111111111111111111111111111111111111","tool":"Bash"},"confidence":"window","candidates":[],"evidence":["1111111111111111111111111111111111111111111111111111111111111111"],"revertOf":null,"conflict":null}},
 {"name":"mcp-window","value":{"v":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAX","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","path":"notes.md","at":1700000002500,"change":"modified","contentSha256":null,"blob":null,"source":{"kind":"agent-mcp","app":"claude","sessionId":"s-1","spoolEventId":"1111111111111111111111111111111111111111111111111111111111111111","tool":"mcp__fs__write"},"confidence":"window","candidates":[],"evidence":["1111111111111111111111111111111111111111111111111111111111111111"],"revertOf":null,"conflict":null}},
 {"name":"unknown-ambiguous","value":{"v":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAY","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","path":"a.txt","at":1700000003000,"change":"removed","contentSha256":null,"blob":null,"source":{"kind":"unknown"},"confidence":"none","candidates":[{"kind":"agent-shell-window","app":"claude","sessionId":"s-1","spoolEventId":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","tool":"Bash"},{"kind":"agent-shell-window","app":"codex","sessionId":"c-9","spoolEventId":"1111111111111111111111111111111111111111111111111111111111111111","tool":"Bash"}],"evidence":[],"revertOf":null,"conflict":null}},
 {"name":"hub-restore","value":{"v":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAZ","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","path":"src/app.ts","at":1700000004000,"change":"modified","contentSha256":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","blob":"aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d","source":{"kind":"hub-restore","snapshot":"01ARZ3NDEKTSV4RRFFQ69G5FA0"},"confidence":"exact","candidates":[],"evidence":[],"revertOf":null,"conflict":null}},
 {"name":"secret-path","value":{"v":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FB0","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","path":"secret:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","at":1700000005000,"change":"modified","contentSha256":null,"blob":null,"source":{"kind":"unknown"},"confidence":"none","candidates":[],"evidence":[],"revertOf":null,"conflict":null}},
 {"name":"revert-and-conflict","value":{"v":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FB1","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","path":"src/app.ts","at":1700000006000,"change":"modified","contentSha256":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","blob":"aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d","source":{"kind":"unknown"},"confidence":"none","candidates":[],"evidence":[],"revertOf":{"snapshot":"01ARZ3NDEKTSV4RRFFQ69G5FA0","snapshotAt":1699999990000,"overwrote":{"kind":"agent-edit-tool","app":"claude","sessionId":"s-1","spoolEventId":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","tool":"Edit"}},"conflict":{"otherSources":[{"kind":"agent-edit-tool","app":"claude","sessionId":"s-1","spoolEventId":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","tool":"Edit"}],"windowMs":60000}}},
 {"name":"edit-window-pre-only","value":{"v":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FB2","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","path":"src/app.ts","at":1700000001000,"change":"modified","contentSha256":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","blob":"aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d","source":{"kind":"agent-edit-tool","app":"claude","sessionId":"s-1","spoolEventId":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","tool":"Edit"},"confidence":"window","candidates":[],"evidence":["ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08"],"revertOf":null,"conflict":null}}
]
```

`testdata/contracts/attribution/v1/invalid.json` (complete file):

```json
[
 {"name":"user-source","error":"source","patch":{"source":{"kind":"user"}}},
 {"name":"shell-exact","error":"exact needs an edit tool or a hub restore","patch":{"source":{"kind":"agent-shell-window","app":"claude","sessionId":"s-1","spoolEventId":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","tool":"Bash"}}},
 {"name":"unknown-exact","error":"exact needs an edit tool or a hub restore","patch":{"source":{"kind":"unknown"}}},
 {"name":"absolute-path","error":"path","patch":{"path":"/Users/fake/dev/lab-repo/src/app.ts"}},
 {"name":"dotdot-path","error":"path","patch":{"path":"src/../x"}},
 {"name":"secret-hashed","error":"secret file hashed","patch":{"path":"secret:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"}},
 {"name":"removed-hashed","error":"removed file has a hash","patch":{"change":"removed"}},
 {"name":"evidence-missing","error":"evidence lacks the source event","patch":{"evidence":["1111111111111111111111111111111111111111111111111111111111111111"]}},
 {"name":"version-2","error":"not a v1 object","patch":{"v":2}},
 {"name":"empty-conflict","error":"conflict","patch":{"conflict":{"otherSources":[],"windowMs":60000}}},
 {"name":"blob-without-sha","error":"hash pair","patch":{"contentSha256":null}},
 {"name":"blob-not-hex40","error":"blob","patch":{"blob":"xyz"}},
 {"name":"exact-pre-only","error":"exact needs Pre and Post evidence","patch":{"evidence":["ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08"]}}
]
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `node --test packages/core/test/contracts/fswatch.contract.test.ts packages/core/test/contracts/attribution.contract.test.ts`
Expected: `ℹ pass 7`, `ℹ fail 0`.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/contracts/fswatch.ts packages/core/src/contracts/attribution.ts scripts/gen-contract-goldens-m7.ts testdata/contracts/fswatch/v1/messages.json testdata/contracts/attribution/v1/valid.json testdata/contracts/attribution/v1/invalid.json packages/core/test/contracts/fswatch.contract.test.ts packages/core/test/contracts/attribution.contract.test.ts
git commit -m "feat(core): M7 contracts — fswatch stream and attribution result with goldens

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 7.1a: Swift helper core — protocol, path rules, flag map, coalescer

**Files:**
- Create: `swift/Sources/AIHubFSWatchCore/FSWatchProtocol.swift`
- Create: `swift/Sources/AIHubFSWatchCore/PathRules.swift`
- Create: `swift/Sources/AIHubFSWatchCore/FlagMap.swift`
- Create: `swift/Sources/AIHubFSWatchCore/Coalescer.swift`
- Modify: `swift/Package.swift`
- Test: `swift/Tests/AIHubFSWatchCoreTests/ProtocolTests.swift`
- Test: `swift/Tests/AIHubFSWatchCoreTests/CoalescerTests.swift`

**Interfaces:**
- Consumes: M2 `AIHubHookCore` (`Frame.encode(json:)`, `Frame.decode(line:) -> FrameVerdict`, `JSONValue`,
  `JSONWriter.write`, `CRC32`) from M2 Task 2.0; `testdata/contracts/fswatch/v1/messages.json` (Task 7.0).
- Produces: `FSWatchLimits`, `FSFlag` (contract order, `Comparable`), `RescanReason`, `FSChange(path:flags:)` (flags
  sorted), `FSMessage` (`.json`, `.line`), `FSCommand.parse(line:) -> Result<FSCommand, ParseError>`,
  `worktreeIdOf(canonicalRoot:)`, `PathRules.classify(root:absolute:) -> RelPath`, `FSEventBits`,
  `FlagMap.flags(_:) -> Set<FSFlag>`, `FlagMap.rescan(_:) -> RescanReason?`, `Coalescer(worktree:root:maxFlushPaths:)` with
  `add(path:rawFlags:eventId:)`, `addRescan(path:reason:)`, `flush(nowMs:) -> [FSMessage]`, `seq`, `dropped`, `isEmpty`,
  `lastEventId`, `static chunk(_:)`.

- [ ] **Step 1: Update the package manifest**

Add the library, executable and test target (the executable's sources come in Task 7.1b; create an empty `swift/Sources/aihub-fswatch/main.swift` containing only `// filled in Task 7.1b` so the manifest builds).

`swift/Package.swift` (complete file):

```swift
// swift-tools-version: 6.0
import PackageDescription

// M2: the M1 placeholder `AIHubHook` stays (nothing is deleted); all fast-path logic lives in `AIHubHookCore`.
// M7: the FSEvents helper `aihub-fswatch` (pure logic in `AIHubFSWatchCore`, which reuses M2's CRC/Frame/JSONWriter).
let package = Package(
    name: "AIHub",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "AIHubHook", targets: ["AIHubHook"]),
        .library(name: "AIHubHookCore", targets: ["AIHubHookCore"]),
        .library(name: "AIHubFSWatchCore", targets: ["AIHubFSWatchCore"]),
        .executable(name: "aihub-hook", targets: ["aihub-hook"]),
        .executable(name: "aihub-spool-stress", targets: ["aihub-spool-stress"]),
        .executable(name: "aihub-fswatch", targets: ["aihub-fswatch"]),
    ],
    targets: [
        .target(name: "AIHubHook"),
        .target(name: "AIHubHookCore"),
        .target(name: "AIHubFSWatchCore", dependencies: ["AIHubHookCore"]),
        .executableTarget(name: "aihub-hook", dependencies: ["AIHubHookCore"]),
        .executableTarget(name: "aihub-spool-stress", dependencies: ["AIHubHookCore"]),
        .executableTarget(name: "aihub-fswatch", dependencies: ["AIHubFSWatchCore"]),
        .testTarget(name: "AIHubHookTests", dependencies: ["AIHubHook"]),
        .testTarget(name: "AIHubHookCoreTests", dependencies: ["AIHubHookCore", "aihub-hook", "aihub-spool-stress"]),
        .testTarget(name: "AIHubFSWatchCoreTests", dependencies: ["AIHubFSWatchCore", "AIHubHookCore", "aihub-fswatch"]),
    ]
)
```

- [ ] **Step 2: Write the failing tests**

`swift/Tests/AIHubFSWatchCoreTests/ProtocolTests.swift` (complete file):

```swift
// ProtocolTests.swift — M7 Task 7.1a: Swift encodes the golden messages byte-for-byte like the TS encodeFrame, and
// parses the golden commands (testdata/contracts/fswatch/v1/messages.json).
import Foundation
import Testing
import AIHubHookCore
@testable import AIHubFSWatchCore

let repoRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().path

private struct Golden: Decodable { struct Entry: Decodable { let name: String; let line: String }; let messages: [Entry]; let commands: [Entry] }
private func golden() throws -> Golden {
    try JSONDecoder().decode(Golden.self, from: Data(contentsOf: URL(fileURLWithPath: repoRoot + "/testdata/contracts/fswatch/v1/messages.json")))
}
private let W = "990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad"

@Test func encodesEveryGoldenMessageByteExactly() throws {
    let g = try golden()
    let built: [String: FSMessage] = [
        "hello": .hello(helperVersion: "0.7.0", pid: 4242),
        "watching": .watching(worktree: W, deviceUuid: "6B29FC40-CA47-1067-B31D-00DD010662DA", currentEventId: 18446744073709551000),
        "batch": .batch(worktree: W, seq: 1, eventIdFrom: 18446744073709551000, eventIdTo: UInt64.max, at: 1700000000000,
                        changes: [FSChange(path: ".git/HEAD", flags: [.gitMeta, .isFile, .modified]),
                                  FSChange(path: "src/ünïcode \"q\".ts", flags: [.isFile, .modified, .created])],
                        coalesced: 7, part: 1, parts: 1),
        "must-rescan-overflow": .mustRescan(worktree: W, seq: 2, path: "", reason: .overflow, eventIdTo: 99),
        "must-rescan-subdir": .mustRescan(worktree: W, seq: 3, path: "build/out", reason: .mustScanSubdirs, eventIdTo: nil),
        "error": .error(worktree: nil, code: "bad-command", message: "unknown t"),
        "heartbeat": .heartbeat(at: 1700000010000),
        "bye": .bye,
    ]
    #expect(built.count == g.messages.count)
    for e in g.messages {
        let m = try #require(built[e.name], "\(e.name)")
        #expect(String(decoding: m.line, as: UTF8.self) == e.line, "\(e.name)")
    }
}

@Test func parsesEveryGoldenCommand() throws {
    let g = try golden()
    let want: [String: FSCommand] = [
        "watch": .watch(worktree: W, root: "/Users/fake/dev/lab-repo", sinceEventId: 123456789012345678),
        "watch-now": .watch(worktree: W, root: "/Users/fake/dev/lab-repo", sinceEventId: nil),
        "unwatch": .unwatch(worktree: W),
        "shutdown": .shutdown,
    ]
    for e in g.commands { #expect(try FSCommand.parse(line: Array(e.line.utf8)).get() == want[e.name], "\(e.name)") }
}

@Test func rejectsBadCommands() {
    func frame(_ s: String) -> [UInt8] { Frame.encode(json: Array(s.utf8)) }
    #expect(FSCommand.parse(line: Array("{\"v\":1,\"t\":\"shutdown\"}\t00000000\n".utf8)) == .failure(.frame("bad-crc")))
    #expect(FSCommand.parse(line: frame("{\"v\":2,\"t\":\"shutdown\"}")) == .failure(.shape("not a v1 command")))
    #expect(FSCommand.parse(line: frame("{\"v\":1,\"t\":\"shutdown\",\"x\":1}")) == .failure(.shape("shutdown fields")))
    #expect(FSCommand.parse(line: frame("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(W)\",\"root\":\"rel\",\"sinceEventId\":null}")) == .failure(.shape("watch fields")))
    #expect(FSCommand.parse(line: frame("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(W)\",\"root\":\"/r\",\"sinceEventId\":\"007\"}")) == .failure(.shape("sinceEventId")))
    #expect(FSCommand.parse(line: frame("{\"v\":1,\"t\":\"cat\"}")) == .failure(.shape("unknown t")))
}

@Test func worktreeIdMatchesTheM2Rule() {
    // M2 vector (m2-formats §1 example): sha256("/Users/fake/dev/lab-repo")
    #expect(worktreeIdOf(canonicalRoot: "/Users/fake/dev/lab-repo") == W)
}
```

`swift/Tests/AIHubFSWatchCoreTests/CoalescerTests.swift` (complete file):

```swift
// CoalescerTests.swift — M7 Task 7.1a: path rules, flag mapping, coalescing, overflow, splitting, seq.
import Testing
import AIHubHookCore
@testable import AIHubFSWatchCore

private let root = "/Users/fake/dev/lab-repo"
private let B = FSEventBits.self
private func batches(_ ms: [FSMessage]) -> [(seq: Int, changes: [FSChange], part: Int, parts: Int, coalesced: Int)] {
    ms.compactMap { if case let .batch(_, seq, _, _, _, c, co, p, ps) = $0 { return (seq, c, p, ps, co) }; return nil }
}

@Test func pathRules() {
    #expect(PathRules.classify(root: root, absolute: root + "/src/a.ts") == .path("src/a.ts", gitMeta: false))
    #expect(PathRules.classify(root: root, absolute: root) == .drop)
    #expect(PathRules.classify(root: root, absolute: "/Users/fake/dev/lab-repo2/x") == .outside)
    #expect(PathRules.classify(root: root, absolute: root + "/.git/HEAD") == .path(".git/HEAD", gitMeta: true))
    #expect(PathRules.classify(root: root, absolute: root + "/.git/index") == .path(".git/index", gitMeta: true))
    #expect(PathRules.classify(root: root, absolute: root + "/.git/packed-refs") == .path(".git/packed-refs", gitMeta: true))
    #expect(PathRules.classify(root: root, absolute: root + "/.git/refs/heads/main") == .path(".git/refs/heads/main", gitMeta: true))
    #expect(PathRules.classify(root: root, absolute: root + "/.git/refs") == .drop)
    #expect(PathRules.classify(root: root, absolute: root + "/.git/objects/ab/cdef") == .drop)
    #expect(PathRules.classify(root: root, absolute: root + "/.git/index.lock") == .drop)
    #expect(PathRules.classify(root: root, absolute: root + "/.git") == .drop)
    #expect(PathRules.classify(root: root, absolute: root + "/.gitignore") == .path(".gitignore", gitMeta: false))
    #expect(PathRules.classify(root: root, absolute: root + "/" + String(repeating: "x", count: 1025)) == .tooLong)
}

@Test func flagMapping() {
    #expect(FlagMap.flags(B.itemCreated | B.itemModified | B.itemIsFile) == [.created, .modified, .isFile])
    #expect(FlagMap.flags(B.itemFinderInfoMod) == [.xattr])
    #expect(FlagMap.flags(B.itemRenamed | B.itemIsSymlink | B.itemChangeOwner | B.itemInodeMetaMod) == [.renamed, .isSymlink, .owner, .inodeMeta])
    #expect(FlagMap.rescan(B.mustScanSubDirs | B.userDropped) == .userDropped)
    #expect(FlagMap.rescan(B.rootChanged) == .rootChanged)
    #expect(FlagMap.rescan(B.itemModified) == nil)
}

@Test func coalescesRepeatedEventsIntoOneEntryWithMergedFlags() {
    let c = Coalescer(worktree: "w", root: root)
    for i in 0..<100 { c.add(path: root + "/a.txt", rawFlags: B.itemModified | B.itemIsFile, eventId: UInt64(10 + i)) }
    c.add(path: root + "/a.txt", rawFlags: B.itemCreated | B.itemIsFile, eventId: 200)
    c.add(path: root + "/.git/objects/x", rawFlags: B.itemCreated, eventId: 201)
    let out = batches(c.flush(nowMs: 5))
    #expect(out.count == 1)
    #expect(out[0].changes == [FSChange(path: "a.txt", flags: [.created, .modified, .isFile])])
    #expect(out[0].coalesced == 102)
    #expect(c.dropped == 1)
    #expect(c.flush(nowMs: 6).isEmpty)
}

@Test func sortsByUtf8BytesAndSplitsIntoPartsWithTheirOwnSeq() {
    let c = Coalescer(worktree: "w", root: root)
    for i in (0..<2_500).reversed() { c.add(path: root + "/f\(i)", rawFlags: B.itemCreated, eventId: UInt64(i + 1)) }
    let ms = c.flush(nowMs: 1)
    let b = batches(ms)
    #expect(b.map(\.seq) == [1, 2, 3])
    #expect(b.map(\.parts) == [3, 3, 3])
    #expect(b.map(\.changes.count) == [1_000, 1_000, 500])
    let all = b.flatMap(\.changes).map(\.path)
    #expect(all == all.sorted { Array($0.utf8).lexicographicallyPrecedes(Array($1.utf8)) })
    #expect(Set(all).count == 2_500)
    if case let .batch(_, _, from, to, _, _, _, _, _) = ms[0] { #expect(from == 2_500 && to == 2_500) }   // first seen / max id
}

@Test func moreThanTenThousandPathsBecomeOneOverflowRescan() {
    let c = Coalescer(worktree: "w", root: root)
    for i in 0..<10_001 { c.add(path: root + "/f\(i)", rawFlags: B.itemCreated, eventId: UInt64(i + 1)) }
    #expect(c.flush(nowMs: 1) == [.mustRescan(worktree: "w", seq: 1, path: "", reason: .overflow, eventIdTo: 10_001)])
    let d = Coalescer(worktree: "w", root: root)
    for i in 0..<10_000 { d.add(path: root + "/f\(i)", rawFlags: B.itemCreated, eventId: UInt64(i + 1)) }
    #expect(batches(d.flush(nowMs: 1)).count == 10)
}

@Test func streamConditionsBecomeRescansBeforeBatches() {
    let c = Coalescer(worktree: "w", root: root)
    c.add(path: root + "/a", rawFlags: B.itemModified, eventId: 1)
    c.add(path: root + "/build/out", rawFlags: B.mustScanSubDirs, eventId: 2)
    c.add(path: root, rawFlags: B.kernelDropped, eventId: 3)
    c.add(path: root, rawFlags: B.historyDone, eventId: 4)
    let ms = c.flush(nowMs: 9)
    #expect(ms.count == 3)
    #expect(ms[0] == .mustRescan(worktree: "w", seq: 1, path: "build/out", reason: .mustScanSubdirs, eventIdTo: 4))
    #expect(ms[1] == .mustRescan(worktree: "w", seq: 2, path: "", reason: .kernelDropped, eventIdTo: 4))
    #expect(batches([ms[2]]).first?.seq == 3)
}

@Test func tooLongPathOverflowsTheFlush() {
    let c = Coalescer(worktree: "w", root: root)
    c.add(path: root + "/ok", rawFlags: B.itemModified, eventId: 1)
    c.add(path: root + "/" + String(repeating: "y", count: 2_000), rawFlags: B.itemModified, eventId: 2)
    #expect(c.flush(nowMs: 1) == [.mustRescan(worktree: "w", seq: 1, path: "", reason: .overflow, eventIdTo: 2)])
}

@Test func everyBatchLineStaysUnderOneMiB() {
    let c = Coalescer(worktree: String(repeating: "a", count: 64), root: root)
    for i in 0..<10_000 { c.add(path: root + "/" + String(repeating: "p", count: 1_000) + "\(i)", rawFlags: 0x1F_FF00, eventId: UInt64(i)) }
    for m in c.flush(nowMs: 1) { #expect(m.line.count < FSWatchLimits.maxLineBytes) }
}
```

The test target also holds `HelperProcessTests.swift` from Task 7.1b; until then run with `--filter` as below.

- [ ] **Step 3: Run them to verify they fail**

Run: `swift test --package-path swift --filter 'AIHubFSWatchCoreTests.(ProtocolTests|CoalescerTests)'`
Expected: build FAILS — `cannot find type 'FSMessage' in scope` (and the other new names).

- [ ] **Step 4: Write the core sources**

`swift/Sources/AIHubFSWatchCore/FSWatchProtocol.swift` (complete file):

```swift
// FSWatchProtocol.swift — the aihub-fswatch <-> daemon stream (contract m7-attribution.md §1, draft v1).
// Messages are built as JSONValue in contract key order and CRC-framed with AIHubHookCore.Frame, so the bytes equal
// encodeFrame() in packages/core/src/frame.ts (golden: testdata/contracts/fswatch/v1/messages.json).
import CryptoKit
import Foundation
import AIHubHookCore

public enum FSWatchLimits {
    public static let maxFlushPaths = 10_000
    public static let maxBatchChanges = 1_000
    public static let maxPathBytes = 1_024
    public static let maxLineBytes = 1_048_576
}

/// Vocabulary order is significant: a change's flags are emitted in this order.
public enum FSFlag: String, CaseIterable, Sendable, Comparable {
    case created, removed, renamed, modified
    case inodeMeta = "inode-meta", xattr, owner
    case isDir = "is-dir", isFile = "is-file", isSymlink = "is-symlink", gitMeta = "git-meta"
    var rank: Int { FSFlag.allCases.firstIndex(of: self)! }
    public static func < (a: FSFlag, b: FSFlag) -> Bool { a.rank < b.rank }
}

public enum RescanReason: String, Sendable {
    case mustScanSubdirs = "must-scan-subdirs", userDropped = "user-dropped", kernelDropped = "kernel-dropped"
    case rootChanged = "root-changed", eventIdWrapped = "event-id-wrapped", overflow, historyDoneGap = "history-done-gap"
}

public struct FSChange: Equatable, Sendable {
    public let path: String
    public let flags: [FSFlag]
    public init(path: String, flags: [FSFlag]) { self.path = path; self.flags = flags.sorted() }
}

public enum FSMessage: Equatable, Sendable {
    case hello(helperVersion: String, pid: Int)
    case watching(worktree: String, deviceUuid: String?, currentEventId: UInt64)
    case batch(worktree: String, seq: Int, eventIdFrom: UInt64, eventIdTo: UInt64, at: Int, changes: [FSChange], coalesced: Int, part: Int, parts: Int)
    case mustRescan(worktree: String, seq: Int, path: String, reason: RescanReason, eventIdTo: UInt64?)
    case error(worktree: String?, code: String, message: String)
    case heartbeat(at: Int)
    case bye

    public var json: JSONValue {
        switch self {
        case let .hello(v, pid):
            return .object([("v", .int(1)), ("t", .string("hello")), ("helperVersion", .string(v)), ("pid", .int(pid))])
        case let .watching(w, uuid, current):
            return .object([("v", .int(1)), ("t", .string("watching")), ("worktree", .string(w)),
                            ("deviceUuid", uuid.map { .string($0) } ?? .null), ("currentEventId", .string(String(current)))])
        case let .batch(w, seq, from, to, at, changes, coalesced, part, parts):
            let cs: [JSONValue] = changes.map { .object([("path", .string($0.path)), ("flags", .array($0.flags.map { .string($0.rawValue) }))]) }
            return .object([("v", .int(1)), ("t", .string("batch")), ("worktree", .string(w)), ("seq", .int(seq)),
                            ("eventIdFrom", .string(String(from))), ("eventIdTo", .string(String(to))), ("at", .int(at)),
                            ("changes", .array(cs)), ("coalesced", .int(coalesced)), ("part", .int(part)), ("parts", .int(parts))])
        case let .mustRescan(w, seq, path, reason, to):
            return .object([("v", .int(1)), ("t", .string("must-rescan")), ("worktree", .string(w)), ("seq", .int(seq)),
                            ("path", .string(path)), ("reason", .string(reason.rawValue)), ("eventIdTo", to.map { .string(String($0)) } ?? .null)])
        case let .error(w, code, message):
            return .object([("v", .int(1)), ("t", .string("error")), ("worktree", w.map { .string($0) } ?? .null),
                            ("code", .string(code)), ("message", .string(message))])
        case let .heartbeat(at):
            return .object([("v", .int(1)), ("t", .string("heartbeat")), ("at", .int(at))])
        case .bye:
            return .object([("v", .int(1)), ("t", .string("bye"))])
        }
    }

    /// One CRC-framed line, `<json>\t<crc32>\n`.
    public var line: [UInt8] { Frame.encode(json: JSONWriter.write(json)) }
}

public enum FSCommand: Equatable, Sendable {
    case watch(worktree: String, root: String, sinceEventId: UInt64?)
    case unwatch(worktree: String)
    case shutdown

    public enum ParseError: Error, Equatable { case frame(String), shape(String) }

    /// Parse one framed line from the daemon. Strict: unknown keys or types are rejected.
    public static func parse(line: [UInt8]) -> Result<FSCommand, ParseError> {
        let verdict = Frame.decode(line: line)
        guard verdict == .ok else { return .failure(.frame(verdict.reason ?? "?")) }
        var body = line
        if body.last == UInt8(ascii: "\n") { body.removeLast() }
        if body.last == UInt8(ascii: "\r") { body.removeLast() }
        let json = Array(body[..<body.lastIndex(of: UInt8(ascii: "\t"))!])
        guard let o = try? JSONSerialization.jsonObject(with: Data(json)) as? [String: Any],
              (o["v"] as? NSNumber)?.intValue == 1, let t = o["t"] as? String else { return .failure(.shape("not a v1 command")) }
        func keys(_ k: Set<String>) -> Bool { Set(o.keys) == k }
        switch t {
        case "watch":
            guard keys(["v", "t", "worktree", "root", "sinceEventId"]), let w = o["worktree"] as? String, isWorktreeId(w),
                  let root = o["root"] as? String, root.hasPrefix("/") else { return .failure(.shape("watch fields")) }
            if o["sinceEventId"] is NSNull { return .success(.watch(worktree: w, root: root, sinceEventId: nil)) }
            guard let s = o["sinceEventId"] as? String, let id = UInt64(s), String(id) == s else { return .failure(.shape("sinceEventId")) }
            return .success(.watch(worktree: w, root: root, sinceEventId: id))
        case "unwatch":
            guard keys(["v", "t", "worktree"]), let w = o["worktree"] as? String, isWorktreeId(w) else { return .failure(.shape("unwatch fields")) }
            return .success(.unwatch(worktree: w))
        case "shutdown":
            return keys(["v", "t"]) ? .success(.shutdown) : .failure(.shape("shutdown fields"))
        default:
            return .failure(.shape("unknown t"))
        }
    }

    static func isWorktreeId(_ s: String) -> Bool {
        s.utf8.count == 64 && s.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }
}

/// M2 rule: worktreeId = lowercase hex sha256 of the UTF-8 bytes of the canonical root.
public func worktreeIdOf(canonicalRoot: String) -> String {
    SHA256.hash(data: Data(canonicalRoot.utf8)).map { String(format: "%02x", $0) }.joined()
}
```

`swift/Sources/AIHubFSWatchCore/PathRules.swift` (complete file):

```swift
// PathRules.swift — turn an FSEvents absolute path into a worktree-relative path, keeping only git metadata that
// matters for freshness (HEAD, index, packed-refs, refs/**) and dropping every other .git internal.
public enum RelPath: Equatable, Sendable {
    case path(String, gitMeta: Bool)
    case drop          // .git internals, the root itself
    case outside       // not under the root (should not happen; counted)
    case tooLong       // > maxPathBytes: the flush becomes an overflow
}

public enum PathRules {
    public static func classify(root: String, absolute: String) -> RelPath {
        let r = root.hasSuffix("/") ? String(root.dropLast()) : root
        guard absolute.hasPrefix(r + "/") else { return absolute == r ? .drop : .outside }
        var rel = String(absolute.dropFirst(r.count + 1))
        while rel.hasSuffix("/") { rel.removeLast() }
        let parts = rel.split(separator: "/", omittingEmptySubsequences: false)
        if rel.isEmpty || parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) { return .drop }
        if rel.utf8.count > FSWatchLimits.maxPathBytes { return .tooLong }
        if parts[0] == ".git" {
            if rel == ".git/HEAD" || rel == ".git/index" || rel == ".git/packed-refs" { return .path(rel, gitMeta: true) }
            if parts.count >= 3 && parts[1] == "refs" { return .path(rel, gitMeta: true) }
            return .drop
        }
        return .path(rel, gitMeta: false)
    }
}
```

`swift/Sources/AIHubFSWatchCore/FlagMap.swift` (complete file):

```swift
// FlagMap.swift — FSEvents flag bits (CoreServices FSEvents.h) to the contract vocabulary.
public enum FSEventBits {
    public static let mustScanSubDirs: UInt32 = 0x0000_0001
    public static let userDropped: UInt32 = 0x0000_0002
    public static let kernelDropped: UInt32 = 0x0000_0004
    public static let eventIdsWrapped: UInt32 = 0x0000_0008
    public static let historyDone: UInt32 = 0x0000_0010
    public static let rootChanged: UInt32 = 0x0000_0020
    public static let itemCreated: UInt32 = 0x0000_0100
    public static let itemRemoved: UInt32 = 0x0000_0200
    public static let itemInodeMetaMod: UInt32 = 0x0000_0400
    public static let itemRenamed: UInt32 = 0x0000_0800
    public static let itemModified: UInt32 = 0x0000_1000
    public static let itemFinderInfoMod: UInt32 = 0x0000_2000
    public static let itemChangeOwner: UInt32 = 0x0000_4000
    public static let itemXattrMod: UInt32 = 0x0000_8000
    public static let itemIsFile: UInt32 = 0x0001_0000
    public static let itemIsDir: UInt32 = 0x0002_0000
    public static let itemIsSymlink: UInt32 = 0x0004_0000
}

public enum FlagMap {
    /// Item flags of one event. Finder-info changes count as xattr changes.
    public static func flags(_ raw: UInt32) -> Set<FSFlag> {
        var s = Set<FSFlag>()
        let B = FSEventBits.self
        if raw & B.itemCreated != 0 { s.insert(.created) }
        if raw & B.itemRemoved != 0 { s.insert(.removed) }
        if raw & B.itemRenamed != 0 { s.insert(.renamed) }
        if raw & B.itemModified != 0 { s.insert(.modified) }
        if raw & B.itemInodeMetaMod != 0 { s.insert(.inodeMeta) }
        if raw & (B.itemXattrMod | B.itemFinderInfoMod) != 0 { s.insert(.xattr) }
        if raw & B.itemChangeOwner != 0 { s.insert(.owner) }
        if raw & B.itemIsDir != 0 { s.insert(.isDir) }
        if raw & B.itemIsFile != 0 { s.insert(.isFile) }
        if raw & B.itemIsSymlink != 0 { s.insert(.isSymlink) }
        return s
    }

    /// The stream-level condition an event signals, if any (checked before item flags).
    public static func rescan(_ raw: UInt32) -> RescanReason? {
        let B = FSEventBits.self
        if raw & B.rootChanged != 0 { return .rootChanged }
        if raw & B.eventIdsWrapped != 0 { return .eventIdWrapped }
        if raw & B.kernelDropped != 0 { return .kernelDropped }
        if raw & B.userDropped != 0 { return .userDropped }
        if raw & B.mustScanSubDirs != 0 { return .mustScanSubdirs }
        return nil
    }
}
```

`swift/Sources/AIHubFSWatchCore/Coalescer.swift` (complete file):

```swift
// Coalescer.swift — per-worktree accumulation of raw FSEvents between flushes, and the flush into contract messages
// (one entry per path, flags merged; > maxFlushPaths or a too-long path -> one must-rescan 'overflow'; parts of
// <= maxBatchChanges). Owns the per-worktree seq counter. Not thread-safe: the helper drives it from one queue.
import AIHubHookCore

public final class Coalescer {
    public let worktree: String
    public let root: String
    private var pending: [String: Set<FSFlag>] = [:]
    private var raw = 0
    private var overflowed = false
    private var fromId: UInt64? = nil
    private var toId: UInt64 = 0
    private var rescans: [(path: String, reason: RescanReason)] = []
    public private(set) var seq = 0
    public private(set) var dropped = 0

    private let maxFlushPaths: Int
    public init(worktree: String, root: String, maxFlushPaths: Int = FSWatchLimits.maxFlushPaths) {
        self.worktree = worktree; self.root = root; self.maxFlushPaths = maxFlushPaths
    }

    public var isEmpty: Bool { pending.isEmpty && rescans.isEmpty && !overflowed }

    /// Feed one raw FSEvents event.
    public func add(path: String, rawFlags: UInt32, eventId: UInt64) {
        if fromId == nil { fromId = eventId }
        toId = max(toId, eventId)
        raw += 1
        if rawFlags & FSEventBits.historyDone != 0 && rawFlags & ~FSEventBits.historyDone == 0 { return }   // marker only
        if let reason = FlagMap.rescan(rawFlags) {
            var rel = ""
            if case let .path(p, _) = PathRules.classify(root: root, absolute: path) { rel = p }
            rescans.append((reason == .mustScanSubdirs ? rel : "", reason))
            return
        }
        switch PathRules.classify(root: root, absolute: path) {
        case let .path(rel, gitMeta):
            if overflowed { return }
            var f = FlagMap.flags(rawFlags)
            if gitMeta { f.insert(.gitMeta) }
            if f.isEmpty { f.insert(.modified) }   // an item event with no item bits still means "something changed"
            pending[rel, default: []].formUnion(f)
            if pending.count > maxFlushPaths { overflowed = true; pending.removeAll() }
        case .tooLong:
            overflowed = true; pending.removeAll()
        case .drop, .outside:
            dropped += 1
        }
    }

    /// Record a gap reported outside of an event (e.g. HistoryDone with a sinceEventId older than the journal).
    public func addRescan(path: String, reason: RescanReason) { rescans.append((path, reason)) }

    /// Messages for everything collected since the last flush; resets the accumulator.
    public func flush(nowMs: Int) -> [FSMessage] {
        var out: [FSMessage] = []
        let to = fromId == nil ? nil : Optional(toId)
        for r in rescans { seq += 1; out.append(.mustRescan(worktree: worktree, seq: seq, path: r.path, reason: r.reason, eventIdTo: to)) }
        if overflowed {
            seq += 1
            out.append(.mustRescan(worktree: worktree, seq: seq, path: "", reason: .overflow, eventIdTo: to))
        } else if !pending.isEmpty {
            let changes = pending.map { FSChange(path: $0.key, flags: Array($0.value)) }
                .sorted { Array($0.path.utf8).lexicographicallyPrecedes(Array($1.path.utf8)) }
            let chunks = Coalescer.chunk(changes)
            for (i, c) in chunks.enumerated() {
                seq += 1
                out.append(.batch(worktree: worktree, seq: seq, eventIdFrom: fromId ?? toId, eventIdTo: toId, at: nowMs,
                                  changes: c, coalesced: i == 0 ? raw : 0, part: i + 1, parts: chunks.count))
            }
        }
        pending.removeAll(); rescans.removeAll(); overflowed = false; raw = 0; fromId = nil
        return out
    }

    /// Split into parts of <= maxBatchChanges changes whose encoded size stays under maxPartBytes (a path is at most
    /// 1 024 bytes, JSON-escaped at most 6x for control bytes; flags at most ~120 bytes), so no line exceeds 1 MiB.
    static let maxPartBytes = 900_000
    static func chunk(_ changes: [FSChange]) -> [[FSChange]] {
        var out: [[FSChange]] = [], cur: [FSChange] = [], bytes = 0
        for c in changes {
            let size = JSONWriter.write(.string(c.path)).count + 32 + c.flags.reduce(0) { $0 + $1.rawValue.utf8.count + 3 }
            if !cur.isEmpty && (cur.count == FSWatchLimits.maxBatchChanges || bytes + size > maxPartBytes) { out.append(cur); cur = []; bytes = 0 }
            cur.append(c); bytes += size
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }

    /// The last event id seen (for the daemon's resume point; also carried in every batch).
    public var lastEventId: UInt64 { toId }
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `swift test --package-path swift --filter 'AIHubFSWatchCoreTests.(ProtocolTests|CoalescerTests)'`
Expected: 12 tests pass (`encodesEveryGoldenMessageByteExactly` (incl. `watching`), `parsesEveryGoldenCommand`, `rejectsBadCommands`, `worktreeIdMatchesTheM2Rule`, `pathRules`, `flagMapping`, `coalescesRepeatedEventsIntoOneEntryWithMergedFlags`, `sortsByUtf8BytesAndSplitsIntoPartsWithTheirOwnSeq`, `moreThanTenThousandPathsBecomeOneOverflowRescan`, `streamConditionsBecomeRescansBeforeBatches`, `tooLongPathOverflowsTheFlush`, `everyBatchLineStaysUnderOneMiB`).

- [ ] **Step 6: Commit**

```bash
git add swift/Package.swift swift/Sources/AIHubFSWatchCore swift/Sources/aihub-fswatch/main.swift swift/Tests/AIHubFSWatchCoreTests/ProtocolTests.swift swift/Tests/AIHubFSWatchCoreTests/CoalescerTests.swift
git commit -m "feat(swift): M7 FSEvents helper core — protocol, path rules, coalescer

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 7.1b: `aihub-fswatch` executable (FSEvents streams, flush timer, heartbeat, command loop)

**Files:**
- Create: `swift/Sources/AIHubFSWatchCore/Watcher.swift`
- Modify: `swift/Sources/aihub-fswatch/main.swift`
- Test: `swift/Tests/AIHubFSWatchCoreTests/HelperProcessTests.swift`

**Interfaces:**
- Consumes: Task 7.1a (`Coalescer`, `FSCommand`, `FSMessage`, `worktreeIdOf`), CoreServices FSEvents.
- Produces: `Watcher(flushMs:heartbeatMs:latency:maxFlushPaths:now:emit:)` with `start()`, `handle(line:) -> Bool`,
  `shutdown()`, `Watcher.helperVersion = "0.7.0"`, `Watcher.deviceUuid(of:)`; on every `watch` the reply `watching
  {deviceUuid, currentEventId}` and, when `sinceEventId` is newer than the volume's current id, a `history-done-gap`
  rescan; FSEvents owns the callback box (retain/release callbacks). The executable `swift/.build/debug/aihub-fswatch`
  (stdin commands, stdout messages, exit 0 on `shutdown` or EOF). Task 7.1c spawns it.

- [ ] **Step 1: Write the failing process tests**

`swift/Tests/AIHubFSWatchCoreTests/HelperProcessTests.swift` (complete file):

```swift
// HelperProcessTests.swift — M7 Task 7.1b: the real aihub-fswatch process against a temp tree. Burst of 10 000
// created files + 1 000 rewrites of one file: no crash, every file reported (or one whole-tree rescan), coalesced.
import Darwin
import Foundation
import Testing
import AIHubHookCore
@testable import AIHubFSWatchCore

private final class Helper: @unchecked Sendable {
    let p = Process()
    let inPipe = Pipe(), outPipe = Pipe(), errPipe = Pipe()
    private let lock = NSLock()
    private var buffer: [UInt8] = []
    private var lines: [[String: Any]] = []
    private(set) var badLines = 0

    init() throws {
        p.executableURL = URL(fileURLWithPath: repoRoot + "/swift/.build/debug/aihub-fswatch")
        p.standardInput = inPipe; p.standardOutput = outPipe; p.standardError = errPipe
        outPipe.fileHandleForReading.readabilityHandler = { [weak self] h in self?.take(Array(h.availableData)) }
        try p.run()
    }
    private func take(_ data: [UInt8]) {
        lock.lock(); defer { lock.unlock() }
        buffer += data
        while let nl = buffer.firstIndex(of: 10) {
            let line = Array(buffer[...nl]); buffer.removeSubrange(...nl)
            guard Frame.decode(line: line) == .ok, let tab = line.lastIndex(of: 9),
                  let o = try? JSONSerialization.jsonObject(with: Data(line[..<tab])) as? [String: Any] else { badLines += 1; continue }
            lines.append(o)
        }
    }
    var messages: [[String: Any]] { lock.lock(); defer { lock.unlock() }; return lines }
    func send(_ json: String) { inPipe.fileHandleForWriting.write(Data(Frame.encode(json: Array(json.utf8)))) }
    func waitFor(_ timeout: Double, _ cond: ([[String: Any]]) -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end { if cond(messages) { return true }; usleep(50_000) }
        return cond(messages)
    }
}

private func tempRoot() -> String {
    let base = NSTemporaryDirectory() + "aihub-fswatch-\(getpid())-\(UInt32.random(in: 0...UInt32.max))"
    try! FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
    // realpath(3), not URL.resolvingSymlinksInPath (which strips "/private" and so is not canonical)
    let r = realpath(base, nil)!; defer { free(r) }
    return String(cString: r)
}

@Test(.timeLimit(.minutes(2))) func burstOfFiveThousandFilesIsDeliveredInFullAndCoalesced() throws {
    // 5 001 distinct paths stay under the 10 000-path flush limit, so the helper must deliver every one (no overflow
    // allowed here); 1 000 rewrites of one file must collapse into a few entries.
    let root = tempRoot()
    let wid = worktreeIdOf(canonicalRoot: root)
    let h = try Helper()
    #expect(h.waitFor(5) { $0.contains { $0["t"] as? String == "hello" } })
    h.send("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":null}")
    #expect(h.waitFor(5) { $0.contains { $0["t"] as? String == "watching" && $0["deviceUuid"] is String } })
    usleep(300_000)
    try FileManager.default.createDirectory(atPath: root + "/d", withIntermediateDirectories: true)
    for i in 0..<5_000 { FileManager.default.createFile(atPath: root + "/d/f\(i)", contents: Data("x".utf8)) }
    for i in 0..<1_000 { try Data("v\(i)".utf8).write(to: URL(fileURLWithPath: root + "/hot.txt")) }

    // FSEvents itself may coalesce a burst into MustScanSubDirs (or drop events): the helper must then send a rescan
    // covering the files. What it must NOT do is overflow (5 001 < 10 000) or lose a file without any rescan.
    func reported(_ ms: [[String: Any]]) -> (paths: Set<String>, hot: Int, overflow: Bool, coveredDirs: Set<String>, reasons: [String]) {
        var s = Set<String>(), hot = 0, overflow = false, dirs = Set<String>(), reasons: [String] = []
        for m in ms {
            if m["t"] as? String == "must-rescan" {
                reasons.append("\(m["reason"] ?? "?"):\(m["path"] ?? "?")")
                if m["reason"] as? String == "overflow" { overflow = true }
                dirs.insert(m["path"] as? String ?? "")
            }
            for c in (m["changes"] as? [[String: Any]]) ?? [] { let p = c["path"] as! String; s.insert(p); if p == "hot.txt" { hot += 1 } }
        }
        return (s, hot, overflow, dirs, reasons)
    }
    func covered(_ r: (paths: Set<String>, hot: Int, overflow: Bool, coveredDirs: Set<String>, reasons: [String])) -> Bool {
        r.coveredDirs.contains("") || r.coveredDirs.contains("d") || (0..<5_000).allSatisfy { r.paths.contains("d/f\($0)") }
    }
    #expect(h.waitFor(60) { ms in let r = reported(ms); return covered(r) && (r.hot > 0 || r.coveredDirs.contains("")) })
    #expect(h.p.isRunning)
    let r = reported(h.messages)
    #expect(!r.overflow, "5 001 paths must not overflow; rescans seen: \(r.reasons)")
    #expect(covered(r), "every file reported or covered by a rescan; rescans seen: \(r.reasons)")
    #expect(r.hot <= 10, "1 000 rewrites of one file are coalesced into a few batch entries, got \(r.hot)")
    let seqs = h.messages.filter { ($0["worktree"] as? String) == wid }.compactMap { $0["seq"] as? Int }
    #expect(seqs == Array(1...max(1, seqs.count)).prefix(seqs.count).map { $0 })
    #expect(h.badLines == 0)
    for m in h.messages { for c in (m["changes"] as? [[String: Any]]) ?? [] { #expect(Set(c.keys) == ["path", "flags"]) } }
    h.send("{\"v\":1,\"t\":\"shutdown\"}")
    #expect(h.waitFor(10) { $0.contains { $0["t"] as? String == "bye" } })
    h.p.waitUntilExit()
    #expect(h.p.terminationStatus == 0)
}

private final class Sink: @unchecked Sendable {
    private let lock = NSLock(); private var lines: [[String: Any]] = []
    func add(_ bytes: [UInt8]) {
        guard let tab = bytes.lastIndex(of: 9), let o = try? JSONSerialization.jsonObject(with: Data(bytes[..<tab])) as? [String: Any] else { return }
        lock.lock(); lines.append(o); lock.unlock()
    }
    var all: [[String: Any]] { lock.lock(); defer { lock.unlock() }; return lines }
    func waitFor(_ t: Double, _ f: ([[String: Any]]) -> Bool) -> Bool {
        let end = Date().addingTimeInterval(t); while Date() < end { if f(all) { return true }; usleep(50_000) }; return f(all)
    }
}

@Test(.timeLimit(.minutes(1))) func overflowingTheFlushLimitWithRealFSEventsSendsOneWholeTreeRescan() throws {
    // Same code path as > 10 000 paths, with the limit lowered to 100 so FSEvents reliably exceeds it in one flush.
    let root = tempRoot(), wid = worktreeIdOf(canonicalRoot: root), sink = Sink()
    let w = Watcher(flushMs: 2_000, maxFlushPaths: 100, emit: { sink.add($0) })
    w.start()
    w.handle(line: Frame.encode(json: Array("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":null}".utf8)))
    usleep(300_000)
    for i in 0..<500 { FileManager.default.createFile(atPath: root + "/g\(i)", contents: Data("x".utf8)) }
    #expect(sink.waitFor(10) { $0.contains { $0["t"] as? String == "must-rescan" && $0["reason"] as? String == "overflow" && $0["path"] as? String == "" } })
    w.shutdown()
    #expect(sink.all.last?["t"] as? String == "bye")
}

@Test(.timeLimit(.minutes(1))) func resumingFromAnEventIdNewerThanTheVolumeSendsAHistoryGapRescan() throws {
    let root = tempRoot(), wid = worktreeIdOf(canonicalRoot: root), sink = Sink()
    let w = Watcher(flushMs: 200, emit: { sink.add($0) })
    w.start()
    w.handle(line: Frame.encode(json: Array("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":\"18446744073709551000\"}".utf8)))
    #expect(sink.waitFor(5) { $0.contains { $0["t"] as? String == "must-rescan" && $0["reason"] as? String == "history-done-gap" } })
    let watching = sink.all.first { $0["t"] as? String == "watching" }
    #expect(watching?["deviceUuid"] is String)
    #expect(UInt64(watching?["currentEventId"] as? String ?? "") ?? UInt64.max < 18446744073709551000)
    w.shutdown()
}

@Test(.timeLimit(.minutes(1))) func badCommandsAreAnsweredAndEofShutsDown() throws {
    let h = try Helper()
    h.inPipe.fileHandleForWriting.write(Data("not a frame\n".utf8))
    h.send("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(String(repeating: "0", count: 64))\",\"root\":\"/nonexistent-aihub-root\",\"sinceEventId\":null}")
    let root = tempRoot()
    h.send("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(String(repeating: "0", count: 64))\",\"root\":\"\(root)\",\"sinceEventId\":null}")
    #expect(h.waitFor(5) { ms in ms.filter { $0["t"] as? String == "error" }.count == 3 })
    let codes = h.messages.filter { $0["t"] as? String == "error" }.compactMap { $0["code"] as? String }
    #expect(codes == ["bad-command", "root-missing", "bad-command"])
    try h.inPipe.fileHandleForWriting.close()
    h.p.waitUntilExit()
    #expect(h.p.terminationStatus == 0)
    #expect(h.messages.last?["t"] as? String == "bye")
}

@Test(.timeLimit(.minutes(1))) func gitMetadataIsReportedAndObjectsAreDropped() throws {
    let root = tempRoot()
    try FileManager.default.createDirectory(atPath: root + "/.git/refs/heads", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: root + "/.git/objects/ab", withIntermediateDirectories: true)
    let wid = worktreeIdOf(canonicalRoot: root)
    let h = try Helper()
    h.send("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":null}")
    usleep(500_000)
    try Data("ref: refs/heads/x\n".utf8).write(to: URL(fileURLWithPath: root + "/.git/HEAD"))
    try Data("0".utf8).write(to: URL(fileURLWithPath: root + "/.git/refs/heads/x"))
    try Data("o".utf8).write(to: URL(fileURLWithPath: root + "/.git/objects/ab/cd"))
    try Data("w".utf8).write(to: URL(fileURLWithPath: root + "/work.txt"))
    func paths() -> [String: [String]] {
        var d: [String: [String]] = [:]
        for m in h.messages { for c in (m["changes"] as? [[String: Any]]) ?? [] { d[c["path"] as! String] = c["flags"] as? [String] } }
        return d
    }
    #expect(h.waitFor(10) { _ in let p = paths(); return p[".git/HEAD"] != nil && p[".git/refs/heads/x"] != nil && p["work.txt"] != nil })
    let p = paths()
    #expect(p[".git/HEAD"]?.contains("git-meta") == true)
    #expect(p["work.txt"]?.contains("git-meta") == false)
    #expect(p[".git/objects/ab/cd"] == nil)
    h.send("{\"v\":1,\"t\":\"shutdown\"}")
    h.p.waitUntilExit()
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `swift test --package-path swift --filter AIHubFSWatchCoreTests.HelperProcessTests`
Expected: build FAILS — `cannot find 'Watcher' in scope` (the in-process overflow and history-gap tests construct it).

- [ ] **Step 3: Write the watcher and the executable**

`swift/Sources/AIHubFSWatchCore/Watcher.swift` (complete file):

```swift
// Watcher.swift — FSEvents streams per worktree feeding Coalescers, a 0.5 s flush timer, a 10 s heartbeat, and the
// command loop. Every callback and timer runs on one serial queue, so the Coalescers need no locks. Output goes through
// a caller-supplied sink (stdout in the executable, an array in tests).
import CoreServices
import Darwin
import Foundation

public final class Watcher: @unchecked Sendable {
    public static let helperVersion = "0.7.0"
    public let queue = DispatchQueue(label: "aihub-fswatch")
    private let emit: @Sendable ([UInt8]) -> Void
    private let now: @Sendable () -> Int
    private var streams: [String: (stream: FSEventStreamRef, box: Box)] = [:]
    private var coalescers: [String: Coalescer] = [:]
    private var timers: [DispatchSourceTimer] = []
    private var stopped = false
    private let flushMs: Int
    private let heartbeatMs: Int
    private let latency: CFTimeInterval
    private let maxFlushPaths: Int

    final class Box { weak var watcher: Watcher?; let worktree: String; init(_ w: Watcher, _ wt: String) { watcher = w; worktree = wt } }

    public init(flushMs: Int = 500, heartbeatMs: Int = 10_000, latency: Double = 0.3, maxFlushPaths: Int = FSWatchLimits.maxFlushPaths,
                now: @escaping @Sendable () -> Int = { Int(Date().timeIntervalSince1970 * 1000) },
                emit: @escaping @Sendable ([UInt8]) -> Void) {
        self.flushMs = flushMs; self.heartbeatMs = heartbeatMs; self.latency = latency; self.maxFlushPaths = maxFlushPaths
        self.now = now; self.emit = emit
    }

    public func start() {
        queue.sync {
            send(.hello(helperVersion: Watcher.helperVersion, pid: Int(getpid())))
            timers.append(repeating(ms: flushMs) { [unowned self] in self.flushAll() })
            timers.append(repeating(ms: heartbeatMs) { [unowned self] in self.send(.heartbeat(at: self.now())) })
        }
    }

    private func repeating(ms: Int, _ f: @escaping () -> Void) -> DispatchSourceTimer {
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + .milliseconds(ms), repeating: .milliseconds(ms))
        t.setEventHandler(handler: f)
        t.resume()
        return t
    }

    private func send(_ m: FSMessage) { if !stopped || m == .bye { emit(m.line) } }

    /// Handle one framed command line. Returns false after `shutdown`.
    @discardableResult
    public func handle(line: [UInt8]) -> Bool {
        queue.sync { () -> Bool in
            switch FSCommand.parse(line: line) {
            case let .failure(e):
                let why: String
                switch e { case let .frame(r): why = "frame: \(r)"; case let .shape(r): why = r }
                send(.error(worktree: nil, code: "bad-command", message: why))
                return true
            case let .success(.watch(w, root, since)):
                watch(worktree: w, root: root, since: since)
                return true
            case let .success(.unwatch(w)):
                unwatch(w, flush: true)
                return true
            case .success(.shutdown):
                shutdownLocked()
                return false
            }
        }
    }

    /// Flush, stop every stream, send `bye`. Idempotent.
    public func shutdown() { queue.sync { shutdownLocked() } }

    private func shutdownLocked() {
        if stopped { return }
        for w in Array(streams.keys) { unwatch(w, flush: true) }
        timers.forEach { $0.cancel() }; timers.removeAll()
        stopped = true
        send(.bye)
    }

    private func watch(worktree: String, root: String, since: UInt64?) {
        let canonical = root.withCString { p -> String? in
            guard let r = realpath(p, nil) else { return nil }
            defer { free(r) }
            return String(cString: r)
        }
        guard let canonical else { send(.error(worktree: worktree, code: "root-missing", message: "root does not exist")); return }
        guard canonical == root, worktreeIdOf(canonicalRoot: canonical) == worktree else {
            send(.error(worktree: worktree, code: "bad-command", message: "root is not canonical or does not match the worktree id")); return
        }
        unwatch(worktree, flush: true)
        let c = Coalescer(worktree: worktree, root: canonical, maxFlushPaths: maxFlushPaths)
        coalescers[worktree] = c
        // FSEvents owns the box through retain/release callbacks, so a callback already queued on `queue` after
        // unwatch still finds a live box (it then sees no coalescer and returns).
        let box = Box(self, worktree)
        var ctx = FSEventStreamContext(version: 0, info: Unmanaged.passUnretained(box).toOpaque(),
                                       retain: { info in _ = Unmanaged<Watcher.Box>.fromOpaque(info!).retain(); return info },
                                       release: { info in Unmanaged<Watcher.Box>.fromOpaque(info!).release() },
                                       copyDescription: nil)
        let flags = UInt32(kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer | kFSEventStreamCreateFlagWatchRoot)
        let cb: FSEventStreamCallback = { _, info, n, paths, flagsPtr, ids in
            guard let info else { return }
            let box = Unmanaged<Watcher.Box>.fromOpaque(info).takeUnretainedValue()
            guard let w = box.watcher, let c = w.coalescers[box.worktree] else { return }
            let cpaths = paths.assumingMemoryBound(to: UnsafePointer<CChar>.self)
            for i in 0..<n { c.add(path: String(cString: cpaths[i]), rawFlags: flagsPtr[i], eventId: ids[i]) }
        }
        guard let stream = FSEventStreamCreate(nil, cb, &ctx, [canonical] as CFArray,
                                               since ?? FSEventStreamEventId(kFSEventStreamEventIdSinceNow), latency, flags) else {
            coalescers[worktree] = nil
            send(.error(worktree: worktree, code: "stream-failed", message: "FSEventStreamCreate failed")); return
        }
        FSEventStreamSetDispatchQueue(stream, queue)
        guard FSEventStreamStart(stream) else {
            FSEventStreamInvalidate(stream); FSEventStreamRelease(stream); coalescers[worktree] = nil
            send(.error(worktree: worktree, code: "stream-failed", message: "FSEventStreamStart failed")); return
        }
        streams[worktree] = (stream, box)
        // Resume check: the FSEvents journal is per volume. The daemon compares the device UUID with the one it stored
        // for this worktree; an event id newer than the volume's current id means the journal was reset.
        let current = FSEventsGetCurrentEventId()
        if let since, since > current { c.addRescan(path: "", reason: .historyDoneGap) }
        send(.watching(worktree: worktree, deviceUuid: Watcher.deviceUuid(of: canonical), currentEventId: current))
    }

    /// FSEvents' UUID of the volume holding `path` (changes when the volume's event database is reset).
    static func deviceUuid(of path: String) -> String? {
        var st = stat()
        guard stat(path, &st) == 0, let u = FSEventsCopyUUIDForDevice(st.st_dev) else { return nil }
        return CFUUIDCreateString(nil, u) as String?
    }

    private func unwatch(_ worktree: String, flush: Bool) {
        if let s = streams.removeValue(forKey: worktree) {
            // No FSEventStreamFlushSync here: it waits for callbacks on `queue`, the queue we are running on (deadlock).
            // Events not yet delivered are replayed after a restart through `sinceEventId` = the last `eventIdTo`.
            FSEventStreamStop(s.stream); FSEventStreamInvalidate(s.stream); FSEventStreamRelease(s.stream)
        }
        if flush, let c = coalescers[worktree] { c.flush(nowMs: now()).forEach(send) }
        coalescers[worktree] = nil
    }

    private func flushAll() {
        for (_, c) in coalescers where !c.isEmpty { c.flush(nowMs: now()).forEach(send) }
    }
}
```

`swift/Sources/aihub-fswatch/main.swift` (complete file):

```swift
// aihub-fswatch — FSEvents helper for aihubd (contract m7-attribution.md §1). Commands on stdin, messages on stdout,
// both CRC-framed NDJSON. Never reads file contents; never logs paths. Exit 0 after `shutdown` or stdin EOF.
import Darwin
import Foundation
import AIHubFSWatchCore

signal(SIGPIPE, SIG_IGN)
let out = FileHandle.standardOutput
let watcher = Watcher(emit: { bytes in
    // A failed write means the daemon is gone: exit quietly (it restarts us if it wants to).
    do { try out.write(contentsOf: Data(bytes)) } catch { exit(0) }
})
watcher.start()

var pending: [UInt8] = []
var buf = [UInt8](repeating: 0, count: 1 << 16)
loop: while true {
    let n = buf.withUnsafeMutableBytes { read(0, $0.baseAddress, $0.count) }
    if n < 0 { if errno == EINTR { continue }; break }
    if n == 0 { break }
    pending += buf[0..<n]
    while let nl = pending.firstIndex(of: UInt8(ascii: "\n")) {
        let line = Array(pending[...nl])
        pending.removeSubrange(...nl)
        if line.count > FSWatchLimits.maxLineBytes { continue }
        if !watcher.handle(line: line) { break loop }
    }
    if pending.count > FSWatchLimits.maxLineBytes { pending.removeAll() }   // garbage without newline: drop
}
watcher.shutdown()
exit(0)
```

- [ ] **Step 4: Run the whole Swift suite**

Run: `swift test --package-path swift`
Expected: all tests pass: the M2 suites plus 17 `AIHubFSWatchCoreTests` (scratch: 17/17 three runs in a row). The 5 000-file burst must be delivered in full with no `overflow`; FSEvents may itself fold a burst into `must-scan-subdirs`, which the test accepts only as a rescan that covers the files. The overflow path is tested in-process with the limit lowered to 100.

- [ ] **Step 5: Commit**

```bash
git add swift/Sources/AIHubFSWatchCore/Watcher.swift swift/Sources/aihub-fswatch/main.swift swift/Tests/AIHubFSWatchCoreTests/HelperProcessTests.swift
git commit -m "feat(swift): aihub-fswatch helper process (FSEvents → framed batches)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 7.1c: Daemon-side helper client (spawn, validate, seq check, watchdog, restart guard)

**Files:**
- Create: `packages/daemon/src/fswatch/client.ts`
- Test: `packages/daemon/test/fswatch/client.test.ts`
- Test: `packages/daemon/test/fswatch/fake-helper.ts`

**Interfaces:**
- Consumes: `frame.ts`, `contracts/fswatch.ts` (Task 7.0); optionally the built helper (Task 7.1b; the real-helper test
  is skipped when it is not built).
- Produces: `FsWatchClient(handlers, opts)` with `start()`, `watch(worktree, root, sinceEventId)`, `unwatch(worktree)`,
  `resumePoint(worktree)`, `stop(timeoutMs?)`, `idle()`, `state: 'starting'|'running'|'restarting'|'tripped'|'stopped'`,
  `counters {badLines, seqGaps, restarts, uncleanExits}`; types `BatchMessage`, `WatchingMessage`, `ClientRescanReason`
  (`RescanReason | 'seq-gap' | 'helper-restart' | 'too-long'`), `FsWatchHandlers {onBatch, onRescan, onWatching?,
  onError?, log?}`, `FsWatchOptions {spawn, silenceMs?, backoffMs?, guardLimit?, guardWindowMs?, now?}`. The resume
  point advances only after the LAST part of a flush; every unclean restart asks for a rescan (`helper-restart`).

- [ ] **Step 1: Write the fake helper and the failing tests**

`packages/daemon/test/fswatch/fake-helper.ts` (complete file):

```ts
// packages/daemon/test/fswatch/fake-helper.ts — scripted stand-in for aihub-fswatch (SCENARIO env var).
// echo:   on each watch → batch seq 1, garbage line, batch seq 3 (gap), must-rescan seq 4; on shutdown → bye, exit 0
// crash:  hello, then exit 1
// silent: hello, then nothing (until killed)
// parts:  first process: part 1 of 2 of a flush (eventIdTo 50), then exit 1; later processes behave like echo
import { encodeFrame, decodeFrame } from '../../../core/src/frame.ts';

const out = (o: object) => process.stdout.write(encodeFrame(o));
const scenario = process.env.SCENARIO ?? 'echo';
out({ v: 1, t: 'hello', helperVersion: 'fake', pid: process.pid });
if (scenario === 'crash') process.exit(1);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d: string) => {
  buf += d;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i + 1); buf = buf.slice(i + 1);
    const f = decodeFrame<{ t: string; worktree: string; sinceEventId: string | null }>(line);
    if (!f.ok) continue;
    const c = f.value;
    if (scenario === 'silent') continue;
    if (c.t === 'watch' && scenario === 'parts' && process.env.FIRST === '1') {
      out({ v: 1, t: 'batch', worktree: c.worktree, seq: 1, eventIdFrom: '40', eventIdTo: '50', at: 1, changes: [{ path: 'a.txt', flags: ['modified'] }], coalesced: 2, part: 1, parts: 2 });
      setTimeout(() => process.exit(1), 50);
      continue;
    }
    if (c.t === 'watch') {
      const w = c.worktree;
      out({ v: 1, t: 'watching', worktree: w, deviceUuid: '6B29FC40-CA47-1067-B31D-00DD010662DA', currentEventId: '100' });
      out({ v: 1, t: 'batch', worktree: w, seq: 1, eventIdFrom: '10', eventIdTo: '11', at: 1, changes: [{ path: 'a.txt', flags: ['modified'] }], coalesced: 2, part: 1, parts: 1 });
      process.stdout.write('garbage-line\n');
      out({ v: 1, t: 'batch', worktree: w, seq: 3, eventIdFrom: '12', eventIdTo: '13', at: 2, changes: [{ path: 'b.txt', flags: ['created'] }], coalesced: 1, part: 1, parts: 1 });
      out({ v: 1, t: 'must-rescan', worktree: w, seq: 4, path: '', reason: 'overflow', eventIdTo: '20' });
      out({ v: 1, t: 'heartbeat', at: 3 });
      if (c.sinceEventId) out({ v: 1, t: 'error', worktree: w, code: 'stream-failed', message: `resumed from ${c.sinceEventId}` });
    }
    if (c.t === 'shutdown') { out({ v: 1, t: 'bye' }); process.exit(0); }
  }
});
process.stdin.on('end', () => process.exit(0));
```

`packages/daemon/test/fswatch/client.test.ts` (complete file):

```ts
// packages/daemon/test/fswatch/client.test.ts — M7 Task 7.1c: helper client against a scripted fake helper, and
// (when built) against the real Swift aihub-fswatch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsWatchClient } from '../../src/fswatch/client.ts';
import type { BatchMessage, ClientRescanReason, WatchingMessage } from '../../src/fswatch/client.ts';

const FAKE = new URL('./fake-helper.ts', import.meta.url).pathname;
const REAL = new URL('../../../../swift/.build/debug/aihub-fswatch', import.meta.url).pathname;
const W = 'a'.repeat(64);
const until = async (f: () => boolean, ms = 5_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return f(); };

function rec() {
  const batches: BatchMessage[] = [], rescans: [string, string, ClientRescanReason][] = [], errors: string[] = [], watching: WatchingMessage[] = [];
  return { batches, rescans, errors, watching, handlers: {
    onWatching: (m: WatchingMessage) => { watching.push(m); },
    onBatch: (m: BatchMessage) => { batches.push(m); },
    onRescan: (w: string, p: string, r: ClientRescanReason) => { rescans.push([w, p, r]); },
    onError: (m: { message: string }) => { errors.push(m.message); },
  } };
}
const fake = (scenario: string, extra: Record<string, string> = {}) => () =>
  spawn(process.execPath, [FAKE], { env: { ...process.env, SCENARIO: scenario, ...extra }, stdio: ['pipe', 'pipe', 'inherit'] });

test('batches are delivered in order; garbage lines are counted; a seq gap triggers a rescan; resume point advances', async () => {
  const r = rec();
  const c = new FsWatchClient(r.handlers, { spawn: fake('echo') });
  c.watch(W, '/r', null);
  c.start();
  try {
  assert.ok(await until(() => r.rescans.some((x) => x[2] === 'overflow')));
  await c.idle();
  assert.deepEqual(r.batches.map((b) => b.seq), [1, 3]);
  assert.deepEqual(r.rescans, [[W, '', 'seq-gap'], [W, '', 'overflow']]);
  assert.equal(c.counters.badLines, 1);
  assert.equal(c.counters.seqGaps, 1);
  assert.equal(c.resumePoint(W), '20');
  assert.equal(c.state, 'running');
  assert.deepEqual(r.watching.map((m) => m.deviceUuid), ['6B29FC40-CA47-1067-B31D-00DD010662DA']);
  } finally { await c.stop(); }
  assert.equal(c.state, 'stopped');
  assert.equal(c.counters.uncleanExits, 0);
});

test('a crashing helper is restarted with backoff, resumes from the last event id, and trips after 5 unclean exits', async () => {
  const r = rec();
  let spawns = 0;
  const c = new FsWatchClient(r.handlers, { spawn: () => { spawns++; return fake('crash')(); }, backoffMs: 5 });
  c.watch(W, '/r', null);
  c.start();
  try {
  assert.ok(await until(() => c.state === 'tripped'));
  assert.equal(spawns, 5);
  assert.equal(c.counters.uncleanExits, 5);
  assert.equal(c.counters.restarts, 4);
  // every unclean restart asks for a rescan
  assert.equal(r.rescans.filter((x) => x[2] === 'helper-restart').length, 4);
  } finally { await c.stop(); }
});

test('a restart re-sends watch with the committed resume point', async () => {
  const r = rec();
  let n = 0;
  const c = new FsWatchClient(r.handlers, { spawn: () => (++n === 1 ? fake('echo')() : fake('echo')()), backoffMs: 5 });
  c.watch(W, '/r', null);
  c.start();
  try {
    assert.ok(await until(() => c.resumePoint(W) === '20'));
    // kill the helper behind the client's back
    (c as unknown as { child: { kill(s: string): void } }).child.kill('SIGKILL');
    assert.ok(await until(() => r.errors.includes('resumed from 20')));
    assert.equal(r.rescans.filter((x) => x[2] === 'helper-restart').length, 1);   // resumed AND flagged
  } finally { await c.stop(); }
});

test('a crash between the parts of one flush does not advance the resume point and forces a rescan', async () => {
  const r = rec();
  let n = 0;
  const c = new FsWatchClient(r.handlers, { spawn: () => fake('parts', { FIRST: ++n === 1 ? '1' : '0' })(), backoffMs: 5 });
  c.watch(W, '/r', null);
  c.start();
  try {
    assert.ok(await until(() => n >= 2 && r.batches.length >= 3));
    await c.idle();
    assert.deepEqual(r.batches[0].part, 1);
    assert.ok(r.rescans.some((x) => x[2] === 'helper-restart'));
    assert.equal(r.errors.some((e) => e.startsWith('resumed from')), false);   // re-watched with no resume point, not 50
  } finally { await c.stop(); }
});

test('a silent helper is killed by the watchdog and restarted', async () => {
  const r = rec();
  let spawns = 0;
  const c = new FsWatchClient(r.handlers, { spawn: () => { spawns++; return fake('silent')(); }, silenceMs: 150, backoffMs: 5 });
  c.start();
  try { assert.ok(await until(() => spawns >= 2, 5_000)); } finally { await c.stop(); }
});

test('real aihub-fswatch: a file write arrives as a batch', { skip: !existsSync(REAL) && 'swift helper not built (swift build --package-path swift)' }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-fsw-')));
  const wid = createHash('sha256').update(root).digest('hex');
  const r = rec();
  const c = new FsWatchClient(r.handlers, { spawn: () => spawn(REAL, [], { stdio: ['pipe', 'pipe', 'inherit'] }) });
  try {
    c.watch(wid, root, null);
    c.start();
    assert.ok(await until(() => c.state === 'running'));
    await new Promise((res) => setTimeout(res, 500));
    writeFileSync(join(root, 'x.txt'), 'hello');
    assert.ok(await until(() => r.batches.some((b) => b.changes.some((ch) => ch.path === 'x.txt'))));
    assert.ok(c.resumePoint(wid) !== null);
  } finally { await c.stop(); rmSync(root, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/fswatch/client.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../../src/fswatch/client.ts`.

- [ ] **Step 3: Write the client**

`packages/daemon/src/fswatch/client.ts` (complete file):

```ts
// packages/daemon/src/fswatch/client.ts — owns the aihub-fswatch process (contract m7-attribution.md §1): framed
// commands out, validated messages in, per-worktree seq check (gap/repeat → rescan), heartbeat watchdog, restart with
// backoff and a crash-loop guard (5 unclean exits in 10 min → tripped, no more restarts until the daemon restarts).
// The resume point advances only after the LAST part of a flush was handled (all parts carry the flush's eventIdTo),
// and every unclean helper restart asks for a rescan: a gap is always flagged, never silently skipped.
import type { ChildProcess } from 'node:child_process';
import { decodeFrame, encodeFrame } from '../../../core/src/frame.ts';
import { MAX_LINE_BYTES, parseFsMessage } from '../../../core/src/contracts/fswatch.ts';
import type { FsCommand, FsMessage } from '../../../core/src/contracts/fswatch.ts';

export type BatchMessage = Extract<FsMessage, { t: 'batch' }>;
export type WatchingMessage = Extract<FsMessage, { t: 'watching' }>;
export type ClientRescanReason = Extract<FsMessage, { t: 'must-rescan' }>['reason'] | 'seq-gap' | 'helper-restart' | 'too-long';
export interface FsWatchHandlers {
  onBatch(m: BatchMessage): Promise<void> | void;
  onRescan(worktree: string, path: string, reason: ClientRescanReason): Promise<void> | void;
  onError?(m: Extract<FsMessage, { t: 'error' }>): void;
  onWatching?(m: WatchingMessage): Promise<void> | void;
  log?(msg: string, fields: Record<string, unknown>): void;
}
export interface FsWatchOptions {
  spawn: () => ChildProcess;
  silenceMs?: number;          // default 30 000: no message for this long → kill and restart
  backoffMs?: number;          // default 1 000, doubling, capped at 60 000
  guardLimit?: number;         // default 5 unclean exits …
  guardWindowMs?: number;      // … within 600 000 ms
  now?: () => number;
}
export type FsWatchState = 'starting' | 'running' | 'restarting' | 'tripped' | 'stopped';

export class FsWatchClient {
  private readonly h: FsWatchHandlers;
  private readonly o: Required<Omit<FsWatchOptions, 'spawn'>> & Pick<FsWatchOptions, 'spawn'>;
  private child: ChildProcess | null = null;
  private buf = '';
  private chain: Promise<void> = Promise.resolve();
  private watches = new Map<string, { root: string; lastEventId: string | null; seq: number }>();
  private exits: number[] = [];
  private restartTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;
  private stopping = false;
  private attempt = 0;
  state: FsWatchState = 'stopped';
  readonly counters = { badLines: 0, seqGaps: 0, restarts: 0, uncleanExits: 0 };

  constructor(handlers: FsWatchHandlers, opts: FsWatchOptions) {
    this.h = handlers;
    this.o = { silenceMs: 30_000, backoffMs: 1_000, guardLimit: 5, guardWindowMs: 600_000, now: Date.now, ...opts };
  }

  start(): void {
    if (this.state !== 'stopped' && this.state !== 'restarting') return;
    const restart = this.state === 'restarting';
    this.stopping = false;
    this.state = 'starting';
    const c = this.o.spawn();
    this.child = c;
    this.buf = '';
    this.lastMessageAt = this.o.now();
    c.stdout!.setEncoding('utf8');
    c.stdout!.on('data', (d: string) => this.onData(d));
    c.stdin!.on('error', () => { /* EPIPE when the helper died; the exit handler restarts it */ });
    c.on('exit', (code, signal) => this.onExit(c, code, signal));
    this.watchdog = setInterval(() => {
      if (this.o.now() - this.lastMessageAt > this.o.silenceMs) { this.log('fswatch silent; killing', {}); c.kill('SIGKILL'); }
    }, Math.max(10, Math.floor(this.o.silenceMs / 3)));
    this.watchdog.unref?.();
    for (const [w, s] of this.watches) {
      s.seq = 0;
      if (restart) this.enqueue(() => this.h.onRescan(w, '', 'helper-restart'));
      this.send({ v: 1, t: 'watch', worktree: w as never, root: s.root, sinceEventId: s.lastEventId });
    }
  }

  watch(worktree: string, root: string, sinceEventId: string | null): void {
    this.watches.set(worktree, { root, lastEventId: sinceEventId, seq: 0 });
    if (this.child) this.send({ v: 1, t: 'watch', worktree: worktree as never, root, sinceEventId });
  }

  unwatch(worktree: string): void {
    if (this.watches.delete(worktree) && this.child) this.send({ v: 1, t: 'unwatch', worktree: worktree as never });
  }

  /** Last event id fully processed for a worktree (the resume point after a restart). */
  resumePoint(worktree: string): string | null { return this.watches.get(worktree)?.lastEventId ?? null; }

  /** Ask the helper to flush and exit; resolves when it has exited (or after `timeoutMs`, then SIGKILL). */
  async stop(timeoutMs = 5_000): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const c = this.child;
    if (!c) { this.state = 'stopped'; return; }
    const exited = new Promise<void>((res) => c.once('exit', () => res()));
    this.send({ v: 1, t: 'shutdown' });
    c.stdin!.end();
    const t = setTimeout(() => c.kill('SIGKILL'), timeoutMs);
    await exited;
    clearTimeout(t);
    await this.chain;
    this.state = 'stopped';
  }

  /** Resolves when every message received so far has been handled. */
  idle(): Promise<void> { return this.chain; }

  private send(cmd: FsCommand): void {
    const c = this.child;
    if (c && c.stdin && !c.stdin.destroyed) c.stdin.write(encodeFrame(cmd));
  }

  private log(msg: string, fields: Record<string, unknown>): void { this.h.log?.(msg, fields); }

  private enqueue(f: () => Promise<void> | void): void {
    this.chain = this.chain.then(f).catch((e) => this.log('fswatch handler failed', { error: String((e as Error)?.message ?? e) }));
  }

  private onData(d: string): void {
    this.lastMessageAt = this.o.now();
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl + 1);
      this.buf = this.buf.slice(nl + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) { this.counters.badLines++; this.rescanAll('too-long'); continue; }
      const f = decodeFrame(line);
      const p = f.ok ? parseFsMessage(f.value) : null;
      if (!p || !p.ok) { this.counters.badLines++; continue; }
      this.onMessage(p.value);
    }
    if (Buffer.byteLength(this.buf) > MAX_LINE_BYTES) { this.buf = ''; this.counters.badLines++; this.rescanAll('too-long'); }
  }

  private rescanAll(reason: ClientRescanReason): void {
    for (const w of this.watches.keys()) this.enqueue(() => this.h.onRescan(w, '', reason));
  }

  private onMessage(m: FsMessage): void {
    if (m.t === 'hello') { this.state = 'running'; this.attempt = 0; return; }
    if (m.t === 'heartbeat' || m.t === 'bye') return;
    if (m.t === 'error') { this.h.onError?.(m); return; }
    if (m.t === 'watching') { if (this.watches.has(m.worktree)) this.enqueue(() => this.h.onWatching?.(m)); return; }
    const w = this.watches.get(m.worktree);
    if (!w) return;                                        // an unwatched worktree's late message
    if (m.seq !== w.seq + 1) {
      this.counters.seqGaps++;
      this.enqueue(() => this.h.onRescan(m.worktree, '', 'seq-gap'));
    }
    w.seq = m.seq;
    if (m.t === 'batch') {
      this.enqueue(async () => {
        await this.h.onBatch(m);
        if (m.part === m.parts && this.watches.get(m.worktree) === w) w.lastEventId = m.eventIdTo;   // only after the last part
      });
    } else {
      this.enqueue(async () => {
        await this.h.onRescan(m.worktree, m.path, m.reason);
        if (m.eventIdTo !== null && this.watches.get(m.worktree) === w) w.lastEventId = m.eventIdTo;
      });
    }
  }

  private onExit(c: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== c) return;
    this.child = null;
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    if (this.stopping) { this.state = 'stopped'; return; }
    const now = this.o.now();
    this.counters.uncleanExits++;
    this.exits = [...this.exits.filter((t) => now - t < this.o.guardWindowMs), now];
    this.log('fswatch exited', { code, signal });
    if (this.exits.length >= this.o.guardLimit) { this.state = 'tripped'; this.log('fswatch restart guard tripped', { exits: this.exits.length }); return; }
    this.state = 'restarting';
    const delay = Math.min(60_000, this.o.backoffMs * 2 ** this.attempt++);
    this.restartTimer = setTimeout(() => { this.restartTimer = null; this.counters.restarts++; this.start(); }, delay);
  }
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/fswatch/client.test.ts`
Expected: `ℹ pass 6` with the helper built (`ℹ pass 5`, `ℹ skipped 1` without it), `ℹ fail 0`, including the crash between the parts of one flush.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/fswatch/client.ts packages/daemon/test/fswatch/client.test.ts packages/daemon/test/fswatch/fake-helper.ts
git commit -m "feat(daemon): fswatch helper client with seq check, watchdog and restart guard

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 7.2: Attribution engine (tool-call windows and the three match rules)

**Files:**
- Create: `packages/daemon/src/attribution/tool-calls.ts`
- Create: `packages/daemon/src/attribution/engine.ts`
- Test: `packages/daemon/test/attribution/helpers.ts`
- Test: `packages/daemon/test/attribution/engine.test.ts`

**Interfaces:**
- Consumes: `contracts/attribution.ts` (Task 7.0); spool events as M3 stores them (`events.payload`, m2-formats §1);
  M6's tool → class table bound as `BaseToolClassifier` (tests use a mirror of m6-snapshots §7, `m6ToolClass`).
- Produces: `SpoolEventView` (incl. `cwd`), `ToolClass`, `BaseToolClassifier`, `classifyTool(base, app, tool)`,
  `ToolCall` (incl. `failed`), `WINDOW {slackMs: 2000, openEditMs: 30000, openShellMs: 120000}` (no slack before the
  Pre), `canonicalSpoolPath(path, cwd, home?)`, `buildToolCalls(events, base, home?): ToolCall[]` (PostToolUseFailure
  closes a call as failed; an expired Pre is dropped only when a younger same-key Pre is open, so it never steals that
  call's Post while a lone long-running call keeps its own);
  `ObservedChange {worktree, at, absPath, secretRef, restoreSnapshot}`, `Match {source, confidence, candidates, evidence}`,
  `matchChange(change, calls): Match`.

- [ ] **Step 1: Write the test helpers and the failing tests**

`packages/daemon/test/attribution/helpers.ts` (complete file):

```ts
// packages/daemon/test/attribution/helpers.ts — synthetic spool events and the M6 tool-class table for M7 tests.
import { eventId } from '../../../core/src/ids.ts';
import type { App, EventId } from '../../../core/src/types.ts';
import type { BaseToolClassifier, SpoolEventView } from '../../src/attribution/tool-calls.ts';

export const W = '990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad';

/** Mirror of the m6-snapshots.md §7 table (draft v4) for tests; production binds M6's function. */
export const m6ToolClass: BaseToolClassifier = (_app, tool) =>
  ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'edit_file', 'write', 'search_replace'].includes(tool) ? 'edit'
  : ['Bash', 'shell', 'local_shell', 'exec_command', 'run_terminal_cmd'].includes(tool) ? 'shell' : 'none';

export type SpoolEvent = 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure';
let seq = 0;
export function ev(p: { app?: App; session?: string; event: SpoolEvent; tool: string; at: number;
  paths?: string[]; decision?: 'allow' | 'deny'; worktree?: string; flags?: string[]; cwd?: string }): SpoolEventView {
  const app = p.app ?? 'claude', sessionId = p.session ?? 's-1';
  return { id: eventId(app, sessionId, p.event, { recordId: `t${++seq}` }) as EventId, at: p.at, app, session: { sessionId },
    event: p.event, worktree: p.worktree ?? W, cwd: p.cwd ?? '/', tool: p.tool, decision: p.decision ?? 'allow',
    paths: p.paths ?? [], flags: p.flags ?? [] };
}
/** A Pre with its Post (or failure, or nothing when `post` is null). */
export function call(p: { app?: App; session?: string; tool: string; pre: number; post: number | null; paths?: string[];
  decision?: 'allow' | 'deny'; worktree?: string; cwd?: string; failed?: boolean }): SpoolEventView[] {
  const pre = ev({ ...p, event: 'PreToolUse', at: p.pre });
  return p.post === null ? [pre] : [pre, ev({ ...p, event: p.failed ? 'PostToolUseFailure' : 'PostToolUse', at: p.post, paths: [] })];
}
```

`packages/daemon/test/attribution/engine.test.ts` (complete file):

```ts
// packages/daemon/test/attribution/engine.test.ts — M7 Task 7.2: pairing, windows, the match rules, and the ways a
// change must NOT be claimed for an agent (failed, rejected, too early, two sources).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildToolCalls, canonicalSpoolPath, WINDOW } from '../../src/attribution/tool-calls.ts';
import { matchChange } from '../../src/attribution/engine.ts';
import { W, call, ev, m6ToolClass } from './helpers.ts';

const F = '/Users/fake/dev/lab-repo/src/app.ts';
const ch = (at: number, absPath = F, secretRef: string | null = null) => ({ worktree: W, at, absPath, secretRef, restoreSnapshot: null });
const calls = (evs: Parameters<typeof buildToolCalls>[0]) => buildToolCalls(evs, m6ToolClass, '/Users/fake');

test('FIFO pairing per (app, session, tool); a failure closes the call; denied and read-only calls are not candidates', () => {
  const evs = [...call({ tool: 'Edit', pre: 100, post: 200, paths: [F] }), ...call({ tool: 'Read', pre: 300, post: 310, paths: [F] }),
    ...call({ tool: 'Bash', pre: 400, post: null, decision: 'deny' })];
  const c = calls(evs);
  assert.equal(c.length, 1);
  assert.equal(c[0].from, 100);                                 // no slack before the Pre
  assert.equal(c[0].to, 200 + WINDOW.slackMs);
  const two = calls([ev({ event: 'PreToolUse', tool: 'Bash', at: 1 }), ev({ event: 'PreToolUse', tool: 'Bash', at: 2 }),
    ev({ event: 'PostToolUseFailure', tool: 'Bash', at: 3 }), ev({ event: 'PostToolUse', tool: 'Bash', at: 4 })]);
  assert.deepEqual(two.map((x) => [x.post?.at ?? null, x.failed]), [[3, true], [4, false]]);
  const open = calls([ev({ event: 'PreToolUse', tool: 'Bash', at: 10 })]);
  assert.equal(open[0].to, 10 + WINDOW.openShellMs);
  // a rejected Pre (no Post) never steals the Post of a later call of the same tool
  const late = calls([ev({ event: 'PreToolUse', tool: 'Edit', at: 0, paths: [F] }), ev({ event: 'PreToolUse', tool: 'Edit', at: 100_000, paths: [F] }),
    ev({ event: 'PostToolUse', tool: 'Edit', at: 100_200 })]);
  assert.deepEqual(late.map((x) => x.post?.at ?? null), [null, 100_200]);
  // …but a lone long-running call (a shell command > 2 min) keeps its own Post and its full window
  const long = calls([ev({ event: 'PreToolUse', tool: 'Bash', at: 0 }), ev({ event: 'PostToolUse', tool: 'Bash', at: 300_000 })]);
  assert.deepEqual([long[0].post?.at, long[0].to], [300_000, 300_000 + WINDOW.slackMs]);
});

test('rule 1: a completed edit naming the path is exact; the same source twice → newest, the other is a candidate', () => {
  const evs = [...call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F] }), ...call({ tool: 'Write', pre: 1_050, post: 1_150, paths: [F] })];
  const m = matchChange(ch(1_120), calls(evs));
  assert.equal(m.confidence, 'exact');
  assert.deepEqual(m.source, { kind: 'agent-edit-tool', app: 'claude', sessionId: 's-1', spoolEventId: evs[2].id, tool: 'Write' });
  assert.equal(m.candidates.length, 1);
  assert.deepEqual(m.evidence, [evs[2].id, evs[3].id]);
});

test('rule 1: two different sessions editing the path in one window → none with both candidates (never a guess)', () => {
  const evs = [...call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F] }),
    ...call({ app: 'codex', session: 'c-1', tool: 'apply_patch', pre: 1_050, post: 1_150, paths: [F] })];
  const m = matchChange(ch(1_120), calls(evs));
  assert.deepEqual([m.source.kind, m.confidence, m.candidates.length], ['unknown', 'none', 2]);
});

test('a failed edit is never a candidate; a rejected/running edit (no Post) is at most a window', () => {
  const failed = call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F], failed: true });
  assert.deepEqual(matchChange(ch(1_050), calls(failed)), { source: { kind: 'unknown' }, confidence: 'none', candidates: [], evidence: [] });
  const rejected = call({ tool: 'Edit', pre: 1_000, post: null, paths: [F] });
  const m = matchChange(ch(1_500), calls(rejected));
  assert.deepEqual([m.source.kind, m.confidence, m.evidence.length], ['agent-edit-tool', 'window', 1]);
  assert.equal(matchChange(ch(1_000 + WINDOW.openEditMs + 1), calls(rejected)).confidence, 'none');
});

test('a change observed before the Pre is never matched (no pre-slack)', () => {
  const evs = call({ tool: 'Edit', pre: 5_000, post: 5_100, paths: [F] });
  assert.equal(matchChange(ch(4_999), calls(evs)).confidence, 'none');
  assert.equal(matchChange(ch(5_000), calls(evs)).confidence, 'exact');
});

test('rule 1 matches relative, ./, ~ and /tmp spool paths after canonicalisation, and secrets by token only', () => {
  const real = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-path-')));
  const viaTmp = real.replace(/^\/private/, '');                      // /var/… or /tmp/… spelled without /private
  assert.equal(canonicalSpoolPath('src/a.ts', '/Users/fake/dev/lab-repo'), '/Users/fake/dev/lab-repo/src/a.ts');
  assert.equal(canonicalSpoolPath('./src/../src/a.ts', '/Users/fake/dev/lab-repo'), '/Users/fake/dev/lab-repo/src/a.ts');
  assert.equal(canonicalSpoolPath('~/dev/lab-repo/src/a.ts', '/x', '/Users/fake'), '/Users/fake/dev/lab-repo/src/a.ts');
  assert.equal(canonicalSpoolPath(join(viaTmp, 'f.txt'), '/'), join(real, 'f.txt'));
  const rel = call({ app: 'codex', session: 'c-1', tool: 'apply_patch', pre: 10, post: 20, paths: ['src/app.ts'], cwd: '/Users/fake/dev/lab-repo' });
  assert.equal(matchChange(ch(15), calls(rel)).confidence, 'exact');
  const tok = 'secret:' + 'b'.repeat(64);
  const sec = call({ tool: 'Write', pre: 10, post: 20, paths: [tok] });
  assert.equal(matchChange(ch(15, '/x/.env', tok), calls(sec)).confidence, 'exact');
  assert.equal(matchChange(ch(15, '/x/.env', null), calls(sec)).confidence, 'none');
});

test('windows: exactly one source → window (never exact); two sources → none with candidates', () => {
  const sh = call({ tool: 'Bash', pre: 1_000, post: 5_000, paths: [F] });
  const m = matchChange(ch(3_000), calls(sh));
  assert.deepEqual([m.source.kind, m.confidence], ['agent-shell-window', 'window']);
  assert.equal(matchChange(ch(3_000), calls(call({ tool: 'mcp__fs__write_file', pre: 1_000, post: 5_000 }))).source.kind, 'agent-mcp');
  const both = [...sh, ...call({ app: 'codex', session: 'c-1', tool: 'exec_command', pre: 2_000, post: 6_000 })];
  const n = matchChange(ch(3_000), calls(both));
  assert.deepEqual([n.source.kind, n.confidence, n.candidates.length], ['unknown', 'none', 2]);
  assert.deepEqual(matchChange(ch(99_999_999), []), { source: { kind: 'unknown' }, confidence: 'none', candidates: [], evidence: [] });
});

test('an exact edit beats a concurrent shell window; another worktree never matches', () => {
  const evs = [...call({ tool: 'Bash', pre: 1_000, post: 5_000 }), ...call({ tool: 'Edit', pre: 2_000, post: 2_100, paths: [F] })];
  assert.equal(matchChange(ch(2_050), calls(evs)).confidence, 'exact');
  const other = call({ tool: 'Edit', pre: 10, post: 11, paths: [F], worktree: 'f'.repeat(64) });
  assert.equal(matchChange(ch(10), calls(other)).confidence, 'none');
});

test('hub restore: attributed to the restore unless an exact agent edit exists (then the restore is a candidate)', () => {
  const r = '01ARZ3NDEKTSV4RRFFQ69G5FA0';
  assert.deepEqual(matchChange({ ...ch(1), restoreSnapshot: r }, []), { source: { kind: 'hub-restore', snapshot: r }, confidence: 'exact', candidates: [], evidence: [] });
  const m = matchChange({ ...ch(1_050), restoreSnapshot: r }, calls(call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F] })));
  assert.deepEqual([m.source.kind, m.candidates.map((c) => c.kind)], ['agent-edit-tool', ['hub-restore']]);
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/attribution/engine.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../../src/attribution/tool-calls.ts`.

- [ ] **Step 3: Write the engine**

`packages/daemon/src/attribution/tool-calls.ts` (complete file):

```ts
// packages/daemon/src/attribution/tool-calls.ts — pair spool PreToolUse with its PostToolUse / PostToolUseFailure into
// tool calls with a time window (contract m7-attribution.md §2.1). Pure. The spool has no tool_use_id (M7-Q1), so
// pairing is FIFO per (app, sessionId, tool): a Pre is closed by the first later Post or failure of the same key.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import type { App, EventId } from '../../../core/src/types.ts';

/** The spool fields attribution reads (m2-formats §1). Rows come from M3's `events` table `payload`. */
export interface SpoolEventView {
  id: EventId; at: number; app: App; session: { sessionId: string };
  event: string; worktree: string | null; cwd: string; tool: string | null;
  decision: 'allow' | 'deny' | 'context'; paths: string[]; flags: string[];
}
export type ToolClass = 'edit' | 'shell' | 'mcp' | 'other';
/** Port bound to M6's tool → class table (m6-snapshots §7: edit / shell / none). M7 adds 'mcp' for `mcp__*` names. */
export type BaseToolClassifier = (app: App, tool: string) => 'edit' | 'shell' | 'none';
export function classifyTool(base: BaseToolClassifier, app: App, tool: string): ToolClass {
  const c = base(app, tool);
  if (c === 'edit' || c === 'shell') return c;
  return tool.startsWith('mcp__') ? 'mcp' : 'other';
}

export interface ToolCall {
  app: App; sessionId: string; tool: string; cls: Exclude<ToolClass, 'other'>; worktree: string;
  pre: SpoolEventView; post: SpoolEventView | null;
  failed: boolean;                     // closed by PostToolUseFailure
  from: number; to: number;            // window, inclusive, epoch ms
  paths: string[];                     // canonical absolute paths named by the Pre event, or 'secret:<sha256>' tokens
}

/** No slack before the Pre (the hook runs before the tool writes); 2 s after the Post for FSEvents latency. A call
 *  without Post/failure (still running, rejected in the app's own prompt, or lost) keeps a short open window. */
export const WINDOW = Object.freeze({ slackMs: 2_000, openEditMs: 30_000, openShellMs: 120_000 });

const PRE = new Set(['PreToolUse', 'preToolUse']);
const POST = new Set(['PostToolUse', 'postToolUse']);
const FAIL = new Set(['PostToolUseFailure', 'postToolUseFailure']);

/** Spool `paths` are "as given" (m2-formats §1): resolve relative to the event cwd, expand `~`, realpath the parent
 *  directory when it exists (so /tmp → /private/tmp). `secret:` tokens pass through unchanged. */
export function canonicalSpoolPath(p: string, cwd: string, home: string = homedir()): string {
  if (p.startsWith('secret:')) return p;
  let abs = p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : isAbsolute(p) ? p : join(cwd || '/', p);
  abs = normalize(abs);
  try { return join(realpathSync.native(dirname(abs)), basename(abs)); } catch { return abs; }
}

export function buildToolCalls(events: readonly SpoolEventView[], base: BaseToolClassifier, home: string = homedir()): ToolCall[] {
  const sorted = [...events].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const open = new Map<string, ToolCall[]>();
  const calls: ToolCall[] = [];
  for (const e of sorted) {
    if (e.tool === null || e.worktree === null) continue;
    const key = `${e.app}\0${e.session.sessionId}\0${e.tool}`;
    if (PRE.has(e.event)) {
      if (e.decision === 'deny') continue;                    // a denied call changed nothing
      const cls = classifyTool(base, e.app, e.tool);
      if (cls === 'other') continue;
      const openMs = cls === 'edit' ? WINDOW.openEditMs : WINDOW.openShellMs;
      const c: ToolCall = { app: e.app, sessionId: e.session.sessionId, tool: e.tool, cls, worktree: e.worktree,
        pre: e, post: null, failed: false, from: e.at, to: e.at + openMs,
        paths: e.paths.map((p) => canonicalSpoolPath(p, e.cwd, home)) };
      calls.push(c);
      const q = open.get(key) ?? []; q.push(c); open.set(key, q);
    } else if (POST.has(e.event) || FAIL.has(e.event)) {
      // A Pre whose open window ended before this Post AND that has a younger open Pre of the same key was never closed
      // (rejected in the app's prompt, or its Post was lost): it must not steal the younger call's Post, so it is
      // dropped and stays Pre-only. A lone long-running call (e.g. a shell command > 2 min) keeps its own Post.
      const q = open.get(key) ?? [];
      while (q.length > 1 && q[0].pre.at + (q[0].cls === 'edit' ? WINDOW.openEditMs : WINDOW.openShellMs) < e.at) q.shift();
      const c = q.shift();
      if (c) { c.post = e; c.failed = FAIL.has(e.event); c.to = Math.max(c.pre.at, e.at) + WINDOW.slackMs; }
    }
  }
  return calls;
}
```

`packages/daemon/src/attribution/engine.ts` (complete file):

```ts
// packages/daemon/src/attribution/engine.ts — match one observed change to tool calls (contract m7-attribution.md
// §2.1). Pure. Never guesses between candidates of different sources; never attributes to the user.
import type { AttributionSource, Confidence } from '../../../core/src/contracts/attribution.ts';
import { sourceKey } from '../../../core/src/contracts/attribution.ts';
import type { EventId } from '../../../core/src/types.ts';
import type { ToolCall } from './tool-calls.ts';

export interface ObservedChange {
  worktree: string;
  at: number;
  absPath: string;            // canonical absolute path of the changed file
  secretRef: string | null;   // 'secret:<sha256 of absPath>' when the path matches a secret pattern
  restoreSnapshot: string | null;   // M6 restore mark for this path (CLI restore in progress / within 15 s)
}
export interface Match { source: AttributionSource; confidence: Confidence; candidates: AttributionSource[]; evidence: EventId[] }

function sourceOf(c: ToolCall): AttributionSource {
  const base = { app: c.app, sessionId: c.sessionId, spoolEventId: c.pre.id, tool: c.tool };
  if (c.cls === 'edit') return { kind: 'agent-edit-tool', ...base };
  if (c.cls === 'mcp') return { kind: 'agent-mcp', ...base };
  return { kind: 'agent-shell-window', ...base };
}
const evidenceOf = (c: ToolCall): EventId[] => (c.post ? [c.pre.id, c.post.id] : [c.pre.id]);
const distinctSources = (cs: readonly ToolCall[]) => new Set(cs.map((c) => sourceKey(sourceOf(c)))).size;
const newestFirst = (a: ToolCall, b: ToolCall) => b.pre.at - a.pre.at;

/**
 * 1. exact  — an edit call that completed (Post, not a failure), names the path and whose window holds the change;
 *             candidates from several distinct sources → none + candidates (never a guess).
 * 2. hub-restore — the path carries an M6 restore mark and no exact agent match exists.
 * 3. window — exactly one source among: shell/MCP calls whose window holds the change, and edit calls naming the path
 *             that have no Post yet (rejected, running or lost). Failed edit calls are never candidates.
 * 4. none   — `unknown`, all window candidates listed.
 */
export function matchChange(ch: ObservedChange, calls: readonly ToolCall[]): Match {
  const inWindow = calls.filter((c) => c.worktree === ch.worktree && c.from <= ch.at && ch.at <= c.to);
  const names = (c: ToolCall) => c.paths.includes(ch.absPath) || (ch.secretRef !== null && c.paths.includes(ch.secretRef));
  const exact = inWindow.filter((c) => c.cls === 'edit' && c.post !== null && !c.failed && names(c)).sort(newestFirst);
  if (exact.length > 0) {
    if (distinctSources(exact) > 1) return { source: { kind: 'unknown' }, confidence: 'none', candidates: exact.map(sourceOf), evidence: [] };
    const [win, ...rest] = exact;
    const restore: AttributionSource[] = ch.restoreSnapshot !== null ? [{ kind: 'hub-restore', snapshot: ch.restoreSnapshot as never }] : [];
    return { source: sourceOf(win), confidence: 'exact', candidates: [...rest.map(sourceOf), ...restore], evidence: evidenceOf(win) };
  }
  if (ch.restoreSnapshot !== null) {
    return { source: { kind: 'hub-restore', snapshot: ch.restoreSnapshot as never }, confidence: 'exact', candidates: [], evidence: [] };
  }
  const windows = inWindow.filter((c) => c.cls === 'shell' || c.cls === 'mcp' || (c.cls === 'edit' && c.post === null && names(c)))
    .sort(newestFirst);
  if (windows.length > 0 && distinctSources(windows) === 1) {
    return { source: sourceOf(windows[0]), confidence: 'window', candidates: windows.slice(1).map(sourceOf), evidence: evidenceOf(windows[0]) };
  }
  return { source: { kind: 'unknown' }, confidence: 'none', candidates: windows.map(sourceOf), evidence: [] };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/attribution/engine.test.ts`
Expected: `ℹ pass 9`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/attribution/tool-calls.ts packages/daemon/src/attribution/engine.ts packages/daemon/test/attribution/helpers.ts packages/daemon/test/attribution/engine.test.ts
git commit -m "feat(daemon): attribution engine — exact only for completed edits, windows, never guess

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 7.3 + 7.4: Revert detection and conflict reports (pure)

**Files:**
- Create: `packages/daemon/src/attribution/revert.ts`
- Create: `packages/daemon/src/attribution/conflict.ts`
- Test: `packages/daemon/test/attribution/revert-conflict.test.ts`

**Interfaces:**
- Consumes: `sourceKey` (Task 7.0).
- Produces: `PathVersion {at, blob, snapshot, snapshotAt, source}`, `RevertFinding`, `detectRevert(current, history)`;
  `DEFAULT_CONFLICT_WINDOW_MS = 60_000`, `detectConflict(current, recent, windowMs?)`.

- [ ] **Step 1: Write the failing tests**

`packages/daemon/test/attribution/revert-conflict.test.ts` (complete file):

```ts
// packages/daemon/test/attribution/revert-conflict.test.ts — M7 Tasks 7.3 and 7.4 (pure parts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttributionSource } from '../../../core/src/contracts/attribution.ts';
import { detectRevert } from '../../src/attribution/revert.ts';
import { detectConflict } from '../../src/attribution/conflict.ts';

const E = 'e'.repeat(64) as never;
const claude: AttributionSource = { kind: 'agent-edit-tool', app: 'claude', sessionId: 's-1', spoolEventId: E, tool: 'Edit' };
const codex: AttributionSource = { kind: 'agent-shell-window', app: 'codex', sessionId: 'c-1', spoolEventId: E, tool: 'exec_command' };
const unknown: AttributionSource = { kind: 'unknown' };
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const snap = (at: number, blob: string) => ({ at, blob, snapshot: `01ARZ3NDEKTSV4RRFFQ69G5F${String(at).padStart(2, '0')}`, snapshotAt: at, source: null });
const att = (at: number, blob: string | null, source: AttributionSource) => ({ at, blob, snapshot: null, snapshotAt: null, source });

test('editor undo / Claude rewind: content back to an older snapshot after an agent changed it → revert alert', () => {
  const r = detectRevert({ at: 30, blob: A, source: unknown }, [snap(10, A), att(20, B, claude)]);
  assert.deepEqual(r, { snapshot: snap(10, A).snapshot, snapshotAt: 10, overwrote: claude });
});

test('an agent undoing someone else\'s change (Codex undo of a Claude edit) → revert', () => {
  assert.equal(detectRevert({ at: 30, blob: A, source: codex }, [snap(10, A), att(20, B, claude)])?.overwrote, claude);
});

test('an agent reverting its own change, or the user undoing their own edit, is not an alert', () => {
  assert.equal(detectRevert({ at: 30, blob: A, source: claude }, [snap(10, A), att(20, B, claude)]), null);
  assert.equal(detectRevert({ at: 30, blob: A, source: unknown }, [snap(10, A), att(20, B, unknown)]), null);
});

test('no older snapshot with that content, removed files, or no intervening change → no revert', () => {
  assert.equal(detectRevert({ at: 30, blob: C, source: unknown }, [snap(10, A), att(20, B, claude)]), null);
  assert.equal(detectRevert({ at: 30, blob: null, source: unknown }, [snap(10, A), att(20, B, claude)]), null);
  assert.equal(detectRevert({ at: 30, blob: A, source: unknown }, [snap(10, A)]), null);
  assert.equal(detectRevert({ at: 30, blob: A, source: unknown }, [snap(10, A), att(40, B, claude)]), null);   // future ignored
});

test('the newest matching snapshot is reported', () => {
  const r = detectRevert({ at: 50, blob: A, source: unknown }, [snap(10, A), att(20, B, claude), snap(30, A), att(40, C, codex)]);
  assert.equal(r?.snapshotAt, 30);
  assert.equal(r?.overwrote, codex);
});

test('conflict: two distinct sources on one path within the window', () => {
  assert.deepEqual(detectConflict({ at: 100_000, source: codex }, [{ at: 60_000, source: claude }], 60_000), { otherSources: [claude], windowMs: 60_000 });
  assert.equal(detectConflict({ at: 100_000, source: codex }, [{ at: 39_999, source: claude }], 60_000), null);
});

test('conflict: same session twice, or two unknowns, is not a conflict; distinct sources are listed once', () => {
  const claude2: AttributionSource = { ...claude, tool: 'Write' };
  assert.equal(detectConflict({ at: 10, source: claude }, [{ at: 5, source: claude2 }]), null);
  assert.equal(detectConflict({ at: 10, source: unknown }, [{ at: 5, source: unknown }]), null);
  const r = detectConflict({ at: 10, source: unknown }, [{ at: 9, source: claude }, { at: 8, source: claude2 }, { at: 7, source: codex }]);
  assert.deepEqual(r?.otherSources, [claude, codex]);
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/attribution/revert-conflict.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../../src/attribution/revert.ts`.

- [ ] **Step 3: Write revert and conflict detection**

`packages/daemon/src/attribution/revert.ts` (complete file):

```ts
// packages/daemon/src/attribution/revert.ts — revert/undo detection (contract m7-attribution.md §2.2). Pure.
// A change is a revert when its content (git blob id) equals an older snapshot version V of the path, a later version
// W has a different blob, W was written by an AGENT (so a user undoing their own edit raises no alert), and W's
// source differs from the current change's source.
import type { AttributionSource } from '../../../core/src/contracts/attribution.ts';
import { sourceKey } from '../../../core/src/contracts/attribution.ts';

/** One known version of a path: from an M6 snapshot (`snapshot` set) or a previous attribution (`snapshot` null). */
export interface PathVersion { at: number; blob: string | null; snapshot: string | null; snapshotAt: number | null; source: AttributionSource | null }
const AGENT = new Set(['agent-edit-tool', 'agent-shell-window', 'agent-mcp']);
export interface RevertFinding { snapshot: string; snapshotAt: number; overwrote: AttributionSource }

export function detectRevert(current: { at: number; blob: string | null; source: AttributionSource },
                             history: readonly PathVersion[]): RevertFinding | null {
  if (current.blob === null) return null;
  const past = [...history].filter((v) => v.at < current.at).sort((a, b) => a.at - b.at);
  // newest older version V (from a snapshot) with the same content, followed by a different version W
  for (let i = past.length - 1; i >= 0; i--) {
    const v = past[i];
    if (v.blob !== current.blob || v.snapshot === null || v.snapshotAt === null) continue;
    const later = past.slice(i + 1).filter((w) => w.blob !== current.blob && w.source !== null);
    const w = later[later.length - 1];
    if (!w || w.source === null || !AGENT.has(w.source.kind)) continue;
    if (sourceKey(w.source) !== sourceKey(current.source)) return { snapshot: v.snapshot, snapshotAt: v.snapshotAt, overwrote: w.source };
  }
  return null;
}
```

`packages/daemon/src/attribution/conflict.ts` (complete file):

```ts
// packages/daemon/src/attribution/conflict.ts — conflict reports (contract m7-attribution.md §2.3). Pure.
import type { AttributionSource } from '../../../core/src/contracts/attribution.ts';
import { sourceKey } from '../../../core/src/contracts/attribution.ts';

export const DEFAULT_CONFLICT_WINDOW_MS = 60_000;

/** Other distinct sources that changed the same path within `windowMs` before `at` (inclusive). Two unknowns are one. */
export function detectConflict(current: { at: number; source: AttributionSource },
                               recent: readonly { at: number; source: AttributionSource }[],
                               windowMs: number = DEFAULT_CONFLICT_WINDOW_MS): { otherSources: AttributionSource[]; windowMs: number } | null {
  const mine = sourceKey(current.source);
  const seen = new Set<string>([mine]);
  const others: AttributionSource[] = [];
  for (const r of [...recent].sort((a, b) => b.at - a.at)) {
    if (r.at > current.at || current.at - r.at > windowMs) continue;
    const k = sourceKey(r.source);
    if (seen.has(k)) continue;
    seen.add(k); others.push(r.source);
  }
  return others.length > 0 ? { otherSources: others, windowMs } : null;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/attribution/revert-conflict.test.ts`
Expected: `ℹ pass 7`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/attribution/revert.ts packages/daemon/src/attribution/conflict.ts packages/daemon/test/attribution/revert-conflict.test.ts
git commit -m "feat(daemon): revert/undo detection and conflict reports

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 7.5: Persistence, batch processor and watcher service

**Files:**
- Create: `packages/daemon/src/attribution/schema.ts`
- Create: `packages/daemon/src/attribution/store.ts`
- Create: `packages/daemon/src/attribution/hash.ts`
- Create: `packages/daemon/src/attribution/git-ignore.ts`
- Create: `packages/daemon/src/attribution/spool-window.ts`
- Create: `packages/daemon/src/attribution/processor.ts`
- Create: `packages/daemon/src/attribution/watcher-service.ts`
- Create: `scripts/gen-schema-golden.ts`
- Create: `packages/daemon/test/fixtures/schema-v<N>.sql`
- Modify: `packages/daemon/src/schema.ts`
- Test: `packages/daemon/test/attribution/spool-window.test.ts`
- Test: `packages/daemon/test/attribution/processor.test.ts`
- Test: `packages/daemon/test/attribution/watcher-service.test.ts`

**Interfaces:**
- Consumes: M3 `db.ts` (`openDb`, `tx`), `schema.ts` (`MIGRATIONS`); Tasks 7.0–7.4; `fake-helper.ts` (Task 7.1c).
- Produces: `ATTRIBUTION_MIGRATION_SQL` (no index on M3 `events`); `AttributionStore(db)` with `transaction(fn)`,
  `insert(a)`, `history(worktree, path, since)`, `historyMany(worktree, paths, since)`, `since(worktree, at, limit?)`,
  `alerts(at, limit?)`, `getState`, `putState`, `patchState`, type `FsWatchState` (incl. `deviceUuid`, `cleanStop`);
  `gitBlobId(buf)`, `fileState(abs, {maxBytes, secret})`; `gitIgnored(root, relPaths, git?)`; `SpoolWindow(db,
  {keepMs?, now?})` with `advance()`, `events(worktree, from, to)`, `toSpoolEventView(payload)`; `ProcessorPorts
  {spoolEvents, spoolCaughtUp, toolClass, ignored, isSecret, snapshotVersions, pendingRestore, notifyFsChange}`,
  `ProcessorOptions {maxHashBytes, maxHashBytesPerBatch?, conflictWindowMs?, historyMs?, ingestWaitMs?, ingestPollMs?,
  sleep?, now?, newId?}`, `IngestLagError`, `AttributionProcessor(store, ports, opts).handleBatch(worktree, root, at,
  changes): Promise<BatchResult>` (one transaction per batch); `WatcherService(deps, clientOpts)` with `watch`,
  `start`, `stop` (clean stop recorded), `onAttributed(listener)`, `rescanDone(worktree)`, `afterReadOnly()`,
  `client`, `counters`. M9 reads `AttributionStore.since` and `getState(...).rescanNeeded`; M10 `timeline` /
  `explain_change` read `since`/`history`; M13 reads `alerts`; M5's exfil scan subscribes with `onAttributed`.

- [ ] **Step 1: Write the failing tests**

`packages/daemon/test/attribution/spool-window.test.ts` (complete file):

```ts
// packages/daemon/test/attribution/spool-window.test.ts — M7 Task 7.5: tool events read from M3 `events` by seq.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { SpoolWindow, toSpoolEventView } from '../../src/attribution/spool-window.ts';
import { ev, W } from './helpers.ts';

function insert(db: ReturnType<typeof openDb>, e: ReturnType<typeof ev> | { id: string; at: number; event: string }, i: number) {
  const rec = { v: 1, ...e, session: 'session' in e ? { app: (e as { app: string }).app, sessionId: e.session.sessionId, transcriptPath: null } : { app: 'claude', sessionId: 's', transcriptPath: null },
    app: 'app' in e ? e.app : 'claude', worktree: 'worktree' in e ? e.worktree : W, shape: [], reason: null, clone: null, hook: { pid: 1, durMs: 1 } };
  db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(rec.id, rec.at, rec.app, rec.session.sessionId, rec.event, rec.worktree, ('tool' in e ? e.tool : null) as string | null,
    JSON.stringify(rec), 'spool:events.ndjson', i, 1);
}

test('payload parsing keeps tool events only and the fields attribution reads', () => {
  const e = ev({ event: 'PreToolUse', tool: 'Edit', at: 5, paths: ['a'], cwd: '/r' });
  assert.deepEqual(toSpoolEventView(JSON.stringify({ ...e, v: 1, session: { app: 'claude', sessionId: 's-1', transcriptPath: null } })), e);
  assert.equal(toSpoolEventView(JSON.stringify({ ...e, event: 'SessionStart' })), null);
  assert.equal(toSpoolEventView('{not json'), null);
});

test('loads the recent window backwards by seq, then follows new rows; old rows drop out', () => {
  const db = openDb(join(realpathSync(mkdtempSync(join(tmpdir(), 'aih-sw-'))), 'a.sqlite'));
  let now = 1_000_000;
  for (let i = 0; i < 3_000; i++) insert(db, ev({ event: 'PreToolUse', tool: 'Bash', at: i * 100 }), i);      // ends at t = 299 900
  insert(db, { id: 'x'.repeat(64), at: 999_000, event: 'SessionStart' } as never, 3_000);
  const w = new SpoolWindow(db, { keepMs: 900_000, now: () => now });
  w.advance();
  assert.equal(w.events(W, 0, 2_000_000).length, 2_000);              // t ≥ 100 000 only
  insert(db, ev({ event: 'PostToolUse', tool: 'Bash', at: 999_500 }), 3_001);
  w.advance();
  assert.equal(w.events(W, 999_000, 1_000_000).length, 1);
  now = 1_250_000;
  w.advance();
  assert.equal(w.events(W, 0, 2_000_000).length, 1);                  // horizon 350 000: only the new Post is left
  assert.equal(w.events('f'.repeat(64), 0, 2_000_000).length, 0);
  db.close();
});
```

`packages/daemon/test/attribution/processor.test.ts` (complete file):

```ts
// packages/daemon/test/attribution/processor.test.ts — M7 Tasks 7.2–7.5 end to end on a temp git repo + temp DB:
// filtering, hashing, one transaction per batch, spool ingest lag, seeded undos (distinct scenarios, incl. one that
// must NOT be detected), seeded races, and the daemon side of a 10 000-change burst.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { AttributionStore } from '../../src/attribution/store.ts';
import { AttributionProcessor, IngestLagError } from '../../src/attribution/processor.ts';
import type { ProcessorOptions, ProcessorPorts } from '../../src/attribution/processor.ts';
import { gitBlobId } from '../../src/attribution/hash.ts';
import { gitIgnored } from '../../src/attribution/git-ignore.ts';
import type { PathVersion } from '../../src/attribution/revert.ts';
import type { SpoolEventView } from '../../src/attribution/tool-calls.ts';
import type { FsChange } from '../../../core/src/contracts/fswatch.ts';
import { parseAttribution } from '../../../core/src/contracts/attribution.ts';
import type { WorktreeId } from '../../../core/src/types.ts';
import { call as callIn, m6ToolClass } from './helpers.ts';

function lab(opts: Partial<ProcessorOptions> = {}, portOver: Partial<ProcessorPorts> = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m7-')));
  const root = join(base, 'repo');
  mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n*.log\n');
  const wid = createHash('sha256').update(root).digest('hex') as WorktreeId;
  const db = openDb(join(base, 'db', 'aihub.sqlite'));
  const store = new AttributionStore(db);
  const spool: SpoolEventView[] = [];
  const snaps = new Map<string, PathVersion[]>();
  const notified: string[] = [];
  const ports: ProcessorPorts = {
    spoolEvents: (w, from, to) => spool.filter((e) => e.worktree === w && e.at >= from && e.at <= to),
    spoolCaughtUp: () => true,
    toolClass: m6ToolClass,
    ignored: (r, p) => gitIgnored(r, p),
    isSecret: (abs) => /(^|\/)\.env[^/]*$/.test(abs),
    snapshotVersions: (_w, p) => snaps.get(p) ?? [],
    pendingRestore: () => null,
    notifyFsChange: (r) => { notified.push(r); },
    ...portOver,
  };
  let n = 0;
  const proc = new AttributionProcessor(store, ports, { maxHashBytes: 1024, newId: (at) => {
    const t = at.toString(32).toUpperCase().padStart(10, '0').replace(/[ILOU]/g, 'Z');
    return (t + String(++n).padStart(16, '0')) as never; }, ...opts });
  const write = (rel: string, s: string) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), s); };
  const mod = (path: string): FsChange => ({ path, flags: ['modified', 'is-file'] });
  const call = (p: Parameters<typeof callIn>[0]) => callIn({ ...p, worktree: wid, cwd: root });
  const snap = (rel: string, at: number, content: string, id: string) =>
    snaps.set(rel, [...(snaps.get(rel) ?? []), { at, blob: gitBlobId(Buffer.from(content)), snapshot: id, snapshotAt: at, source: null }]);
  return { base, root, wid, db, store, spool, snaps, snap, notified, proc, write, mod, call,
    cleanup: () => { db.close(); rmSync(base, { recursive: true, force: true }); } };
}

test('agent edit is exact; ignored, directories and git-meta are not attributed; rows persist and validate', async () => {
  const L = lab();
  try {
    L.write('src/app.ts', 'v1');
    L.write('node_modules/x/i.js', 'dep');
    L.write('debug.log', 'log');
    mkdirSync(join(L.root, 'emptydir'));
    L.spool.push(...L.call({ tool: 'Edit', pre: 1_000, post: 1_200, paths: ['src/app.ts'] }));   // relative, as Codex gives it
    const r = await L.proc.handleBatch(L.wid, L.root, 1_300, [
      { path: '.git/HEAD', flags: ['modified', 'is-file', 'git-meta'] }, L.mod('debug.log'), { path: 'emptydir', flags: ['created', 'is-dir'] },
      L.mod('node_modules/x/i.js'), { path: 'src/app.ts', flags: ['created', 'modified', 'is-file'] }]);
    assert.deepEqual(r.gitMeta, ['.git/HEAD']);
    assert.equal(r.ignored, 2);
    assert.equal(r.skipped, 1);
    assert.equal(r.attributions.length, 1);
    const a = r.attributions[0];
    assert.deepEqual([a.confidence, a.change], ['exact', 'created']);
    assert.equal(a.blob, gitBlobId(Buffer.from('v1')));
    assert.equal(a.contentSha256, createHash('sha256').update('v1').digest('hex'));
    assert.deepEqual(r.absPaths, [join(L.root, 'src/app.ts')]);
    assert.deepEqual(L.store.since(L.wid, 0), [a]);
    assert.equal(parseAttribution(a).ok, true);
    assert.deepEqual(L.notified, [L.root]);
    assert.throws(() => L.db.exec("UPDATE attributions SET confidence = 'exact'"), /immutable/);
  } finally { L.cleanup(); }
});

test('secret-pattern files are never hashed nor named in clear; big files are not hashed; removals have no hash', async () => {
  const L = lab();
  try {
    L.write('.env.local', 'SECRET=1');
    L.write('big.bin', 'x'.repeat(2048));
    const r = await L.proc.handleBatch(L.wid, L.root, 10, [L.mod('.env.local'), L.mod('big.bin'), { path: 'gone.txt', flags: ['removed', 'is-file'] }]);
    const [env, big, gone] = r.attributions;
    assert.equal(env.path, 'secret:' + createHash('sha256').update(join(L.root, '.env.local')).digest('hex'));
    assert.equal(env.contentSha256, null);
    assert.equal(r.absPaths[0], null);
    assert.equal(JSON.stringify(L.store.since(L.wid, 0)).includes('.env'), false);
    assert.equal(big.contentSha256, null);
    assert.deepEqual([gone.change, gone.blob], ['removed', null]);
  } finally { L.cleanup(); }
});

test('spool ingest lag: the batch waits for M3; if the spool never catches up nothing is stored (IngestLagError)', async () => {
  let caught = false, t = 0;
  const L = lab({ ingestWaitMs: 500, ingestPollMs: 100, now: () => t, sleep: async (ms) => { t += ms; if (t >= 300) caught = true; } },
    { spoolCaughtUp: () => caught });
  try {
    L.write('a.ts', '1');
    L.spool.push(...L.call({ tool: 'Edit', pre: 100, post: 200, paths: ['a.ts'] }));
    const r = await L.proc.handleBatch(L.wid, L.root, 300, [L.mod('a.ts')]);   // caught up after 3 polls
    assert.equal(r.attributions[0].confidence, 'exact');
    caught = false; t = 0;
    const never = lab({ ingestWaitMs: 500, ingestPollMs: 100, now: () => t, sleep: async (ms) => { t += ms; } }, { spoolCaughtUp: () => false });
    try {
      never.write('b.ts', '1');
      await assert.rejects(never.proc.handleBatch(never.wid, never.root, 300, [never.mod('b.ts')]), IngestLagError);
      assert.deepEqual(never.store.since(never.wid, 0), []);
    } finally { never.cleanup(); }
  } finally { L.cleanup(); }
});

test('one transaction per batch: a failure half-way stores nothing of the batch', async () => {
  let calls = 0;
  const L = lab({}, { pendingRestore: () => { if (++calls === 2) throw new Error('M6 port failed'); return null; } });
  try {
    L.write('a.ts', '1'); L.write('b.ts', '2');
    await assert.rejects(L.proc.handleBatch(L.wid, L.root, 10, [L.mod('a.ts'), L.mod('b.ts')]), /M6 port failed/);
    assert.deepEqual(L.store.since(L.wid, 0), []);
  } finally { L.cleanup(); }
});

test('hash budget per batch: files beyond it are stored without a hash and counted', async () => {
  const L = lab({ maxHashBytesPerBatch: 1_500 });
  try {
    for (const f of ['a', 'b', 'c']) L.write(`${f}.txt`, f.repeat(1_000));
    const r = await L.proc.handleBatch(L.wid, L.root, 10, ['a.txt', 'b.txt', 'c.txt'].map(L.mod));
    assert.deepEqual(r.attributions.map((a) => a.contentSha256 !== null), [true, false, false]);
    assert.equal(r.unhashedOverBudget, 2);
  } finally { L.cleanup(); }
});

test('seeded undos: editor undo, Codex undo of 3 files and a re-revert are detected; a rewind with no snapshot of the original and a user undoing their own edit are (correctly) not', async () => {
  const L = lab();
  try {
    const t = 10_000_000;
    // 1. editor undo of an agent edit (no tool call around the undo)
    L.write('u/one.ts', 'orig'); L.snap('u/one.ts', t, 'orig', '01ARZ3NDEKTSV4RRFFQ69G5F01');
    L.spool.push(...L.call({ tool: 'Edit', pre: t + 1_000, post: t + 1_100, paths: ['u/one.ts'] }));
    L.write('u/one.ts', 'agent'); await L.proc.handleBatch(L.wid, L.root, t + 1_200, [L.mod('u/one.ts')]);
    L.write('u/one.ts', 'orig');
    const r1 = await L.proc.handleBatch(L.wid, L.root, t + 90_000, [L.mod('u/one.ts')]);
    // 2. Codex undo (one shell call restoring three files a Claude edit changed)
    const files = ['u/a.ts', 'u/b.ts', 'u/c.ts'];
    for (const f of files) { L.write(f, `o-${f}`); L.snap(f, t, `o-${f}`, '01ARZ3NDEKTSV4RRFFQ69G5F02'); }
    L.spool.push(...L.call({ tool: 'MultiEdit', pre: t + 2_000, post: t + 2_100, paths: files }));
    for (const f of files) L.write(f, `agent-${f}`);
    await L.proc.handleBatch(L.wid, L.root, t + 2_200, files.map(L.mod));
    L.spool.push(...L.call({ app: 'codex', session: 'c-1', tool: 'exec_command', pre: t + 200_000, post: t + 200_500 }));
    for (const f of files) L.write(f, `o-${f}`);
    const r2 = await L.proc.handleBatch(L.wid, L.root, t + 200_400, files.map(L.mod));
    // 3. re-revert: back to the NEWER snapshot after a second agent edit
    L.write('u/two.ts', 'v1'); L.snap('u/two.ts', t, 'v1', '01ARZ3NDEKTSV4RRFFQ69G5F03');
    L.write('u/two.ts', 'v2'); L.snap('u/two.ts', t + 5_000, 'v2', '01ARZ3NDEKTSV4RRFFQ69G5F04');
    L.spool.push(...L.call({ tool: 'Edit', pre: t + 6_000, post: t + 6_100, paths: ['u/two.ts'] }));
    L.write('u/two.ts', 'v3'); await L.proc.handleBatch(L.wid, L.root, t + 6_200, [L.mod('u/two.ts')]);
    L.write('u/two.ts', 'v2');
    const r3 = await L.proc.handleBatch(L.wid, L.root, t + 300_000, [L.mod('u/two.ts')]);
    // 4. Claude rewind with NO snapshot of the original content → cannot be detected (spec §5.1 between captures)
    L.write('u/new.ts', 'never-captured');
    L.spool.push(...L.call({ tool: 'Edit', pre: t + 7_000, post: t + 7_100, paths: ['u/new.ts'] }));
    L.write('u/new.ts', 'agent'); await L.proc.handleBatch(L.wid, L.root, t + 7_200, [L.mod('u/new.ts')]);
    L.write('u/new.ts', 'never-captured');
    const r4 = await L.proc.handleBatch(L.wid, L.root, t + 400_000, [L.mod('u/new.ts')]);
    // 5. the user undoing their own edit (no agent in between) → no alert
    L.write('u/mine.ts', 'm0'); L.snap('u/mine.ts', t, 'm0', '01ARZ3NDEKTSV4RRFFQ69G5F05');
    L.write('u/mine.ts', 'm1'); await L.proc.handleBatch(L.wid, L.root, t + 8_000, [L.mod('u/mine.ts')]);
    L.write('u/mine.ts', 'm0');
    const r5 = await L.proc.handleBatch(L.wid, L.root, t + 500_000, [L.mod('u/mine.ts')]);

    assert.equal(r1.attributions[0].revertOf?.overwrote.kind, 'agent-edit-tool');
    assert.deepEqual(r2.attributions.map((a) => [a.source.kind, a.revertOf?.snapshot]), files.map(() => ['agent-shell-window', '01ARZ3NDEKTSV4RRFFQ69G5F02']));
    assert.equal(r3.attributions[0].revertOf?.snapshot, '01ARZ3NDEKTSV4RRFFQ69G5F04');
    assert.equal(r4.attributions[0].revertOf, null);
    assert.equal(r5.attributions[0].revertOf, null);
  } finally { L.cleanup(); }
});

test('seeded races: 20 races of two sources on one file inside 60 s → 20/20 conflict reports, none outside', async () => {
  const L = lab();
  try {
    let reports = 0, t = 1_000_000;
    for (let i = 0; i < 20; i++) {
      const rel = `race/f${i}.ts`;
      L.write(rel, `a${i}`);
      L.spool.push(...L.call({ tool: 'Edit', pre: t, post: t + 100, paths: [rel] }));
      await L.proc.handleBatch(L.wid, L.root, t + 200, [L.mod(rel)]);
      L.write(rel, `b${i}`);
      if (i % 2 === 0) L.spool.push(...L.call({ app: 'codex', session: 'c-2', tool: 'apply_patch', pre: t + 5_000, post: t + 5_100, paths: [rel] }));
      const r = await L.proc.handleBatch(L.wid, L.root, t + 5_200, [L.mod(rel)]);   // odd: unknown writer (user/editor)
      if (r.attributions[0].conflict) reports++;
      t += 1_000_000;
    }
    assert.equal(reports, 20);
    L.write('calm.ts', '1');
    L.spool.push(...L.call({ tool: 'Edit', pre: t, post: t + 1, paths: ['calm.ts'] }));
    await L.proc.handleBatch(L.wid, L.root, t + 10, [L.mod('calm.ts')]);
    L.write('calm.ts', '2');
    const late = await L.proc.handleBatch(L.wid, L.root, t + 120_000, [L.mod('calm.ts')]);
    assert.equal(late.attributions[0].conflict, null);
    assert.equal(L.store.alerts(0).length, 20);
  } finally { L.cleanup(); }
});

test('daemon side of a burst: 10 batches × 1 000 changes are stored in ≤ 60 s, one row each, all validated', async () => {
  const L = lab();
  try {
    mkdirSync(join(L.root, 'b'));
    for (let i = 0; i < 10_000; i++) writeFileSync(join(L.root, 'b', `f${i}`), `c${i}`);
    const t0 = Date.now();
    let stored = 0;
    for (let k = 0; k < 10; k++) {
      const r = await L.proc.handleBatch(L.wid, L.root, 1_000 + k, Array.from({ length: 1_000 }, (_, i) => ({ path: `b/f${k * 1_000 + i}`, flags: ['created', 'is-file'] as const }) as FsChange));
      stored += r.attributions.length;
    }
    const ms = Date.now() - t0;
    assert.equal(stored, 10_000);
    assert.equal((L.db.prepare('SELECT count(*) AS n FROM attributions').get() as { n: number }).n, 10_000);
    assert.ok(ms < 60_000, `took ${ms} ms`);
  } finally { L.cleanup(); }
});

test('fswatch resume state round-trips and patches', () => {
  const L = lab();
  try {
    assert.equal(L.store.getState(L.wid), null);
    const s = { worktree: L.wid, root: L.root, lastEventId: '18446744073709551615', lastSeq: 7, rescanNeeded: true, deviceUuid: null, cleanStop: false, updatedAt: 5 };
    L.store.putState(s);
    assert.deepEqual(L.store.patchState(L.wid, L.root, { lastSeq: 8, cleanStop: true }, 6), { ...s, lastSeq: 8, cleanStop: true, updatedAt: 6 });
    assert.deepEqual(L.store.getState(L.wid), { ...s, lastSeq: 8, cleanStop: true, updatedAt: 6 });
  } finally { L.cleanup(); }
});

test('gitIgnored: tracked files that match an ignore pattern are not ignored; no paths → no git call', async () => {
  const L = lab();
  try {
    L.write('keep.log', 'tracked');
    execFileSync('git', ['-C', L.root, 'add', '-f', 'keep.log']);
    assert.deepEqual([...(await gitIgnored(L.root, ['keep.log', 'other.log', 'src/a.ts']))], ['other.log']);
    assert.deepEqual([...(await gitIgnored('/nonexistent', []))], []);
    await assert.rejects(gitIgnored('/nonexistent-aihub-root', ['x']));      // a git failure is an error, never "nothing ignored"
  } finally { L.cleanup(); }
});
```

`packages/daemon/test/attribution/watcher-service.test.ts` (complete file):

```ts
// packages/daemon/test/attribution/watcher-service.test.ts — M7 Task 7.5: client → processor wiring and every gap
// path: first watch, seq gap, overflow, failed batch, changed volume, unclean stop, read-only mode; plus onAttributed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { AttributionStore } from '../../src/attribution/store.ts';
import { WatcherService } from '../../src/attribution/watcher-service.ts';
import type { AttributionProcessor } from '../../src/attribution/processor.ts';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import type { FsChange } from '../../../core/src/contracts/fswatch.ts';

const FAKE = new URL('../fswatch/fake-helper.ts', import.meta.url).pathname;
const W = 'b'.repeat(64) as never;
const until = async (f: () => boolean, ms = 5_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return f(); };
const fakeAtt = (path: string): AttributionV1 => ({ v: 1, id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' as never, worktree: W, path, at: 1, change: 'modified',
  contentSha256: null, blob: null, source: { kind: 'unknown' }, confidence: 'none', candidates: [], evidence: [], revertOf: null, conflict: null });

function setup(o: { readOnly?: boolean; failFirst?: boolean } = {}) {
  let readOnly = o.readOnly ?? false;
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m7svc-')));
  const db = openDb(join(base, 'aihub.sqlite'));
  const store = new AttributionStore(db);
  const seen: FsChange[][] = [];
  let n = 0;
  const processor = { handleBatch: async (_w: string, _r: string, _at: number, c: FsChange[]) => {
    if (o.failFirst && ++n === 1) throw new Error('git check-ignore exited 128');
    seen.push(c);
    return { attributions: c.map((x) => fakeAtt(x.path)), absPaths: c.map((x) => `/lab/repo/${x.path}`), gitMeta: [], ignored: 0, skipped: 0, unhashedOverBudget: 0 };
  } } as unknown as AttributionProcessor;
  const notified: string[] = [];
  const mk = () => new WatcherService({ store, processor, notifyFsChange: (r) => notified.push(r), readOnly: () => readOnly, now: () => 42 },
    { spawn: () => spawn(process.execPath, [FAKE], { env: { ...process.env, SCENARIO: 'echo' }, stdio: ['pipe', 'pipe', 'inherit'] }) });
  const svc = mk();
  return { base, db, store, seen, notified, svc, mk, leaveReadOnly: () => { readOnly = false; svc.afterReadOnly(); },
    done: async () => { await svc.stop(); db.close(); rmSync(base, { recursive: true, force: true }); } };
}

test('first watch, seq gap and overflow each flag a rescan; batches reach the processor; resume point and device stored', async () => {
  const t = setup();
  try {
    const got: [string, string | null][] = [];
    t.svc.onAttributed((a, abs) => got.push([a.path, abs]));
    t.svc.onAttributed(() => { throw new Error('a broken listener never breaks attribution'); });
    t.svc.watch(W, '/lab/repo');
    assert.equal(t.store.getState(W)?.rescanNeeded, true);       // no resume point yet
    t.svc.start();
    assert.ok(await until(() => t.svc.counters.rescans === 3));  // no-resume-point + seq-gap + overflow
    await t.svc.client.idle();
    assert.deepEqual(t.seen.map((c) => c.map((x) => x.path)), [['a.txt'], ['b.txt']]);
    const s = t.store.getState(W)!;
    assert.deepEqual([s.lastEventId, s.lastSeq, s.rescanNeeded, s.deviceUuid], ['13', 3, true, '6B29FC40-CA47-1067-B31D-00DD010662DA']);
    assert.deepEqual(got, [['a.txt', '/lab/repo/a.txt'], ['b.txt', '/lab/repo/b.txt']]);
    t.svc.rescanDone(W);
    assert.equal(t.store.getState(W)?.rescanNeeded, false);
  } finally { await t.done(); }
});

test('a batch the processor cannot handle flags a rescan before the error propagates; the resume point stays put', async () => {
  const t = setup({ failFirst: true });
  try {
    t.svc.watch(W, '/lab/repo');
    t.store.patchState(W, '/lab/repo', { rescanNeeded: false }, 1);
    t.svc.start();
    assert.ok(await until(() => t.svc.counters.failedBatches === 1 && t.seen.length === 1));
    await t.svc.client.idle();
    assert.equal(t.store.getState(W)?.rescanNeeded, true);
    assert.ok(t.notified.length >= 1);
  } finally { await t.done(); }
});

test('restart: a clean stop keeps the resume point without a rescan; an unclean stop or a changed volume flags one', async () => {
  const t = setup();
  try {
    t.store.putState({ worktree: W, root: '/lab/repo', lastEventId: '13', lastSeq: 3, rescanNeeded: false, deviceUuid: '6B29FC40-CA47-1067-B31D-00DD010662DA', cleanStop: true, updatedAt: 1 });
    t.svc.watch(W, '/lab/repo');
    assert.equal(t.store.getState(W)?.rescanNeeded, false);       // clean stop: trusted
    assert.equal(t.store.getState(W)?.cleanStop, false);          // running now
    t.store.putState({ ...t.store.getState(W)!, cleanStop: false });
    const again = t.mk();
    again.watch(W, '/lab/repo');
    assert.equal(t.store.getState(W)?.rescanNeeded, true);        // unclean stop: flagged
    t.store.putState({ ...t.store.getState(W)!, rescanNeeded: false, deviceUuid: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA' });
    t.svc.start();                                                // the fake helper reports a different device UUID
    assert.ok(await until(() => t.store.getState(W)?.deviceUuid === '6B29FC40-CA47-1067-B31D-00DD010662DA'));
    await t.svc.client.idle();
    assert.equal(t.store.getState(W)?.rescanNeeded, true);
    await t.svc.stop();
    assert.equal(t.store.getState(W)?.cleanStop, true);
  } finally { await t.done(); }
});

test('read-only disk mode: nothing processed or written, resume point kept; leaving it persists the gap', async () => {
  const t = setup({ readOnly: true });
  try {
    t.store.putState({ worktree: W, root: '/lab/repo', lastEventId: null, lastSeq: 0, rescanNeeded: false, deviceUuid: null, cleanStop: true, updatedAt: 1 });
    t.svc.watch(W, '/lab/repo');
    t.store.patchState(W, '/lab/repo', { rescanNeeded: false }, 1);
    t.svc.start();
    assert.ok(await until(() => t.svc.counters.pausedBatches === 2));
    await t.svc.client.idle();
    assert.equal(t.seen.length, 0);
    assert.equal(t.store.getState(W)?.rescanNeeded, false);
    assert.equal(t.svc.client.resumePoint(W), null);
    t.leaveReadOnly();
    assert.equal(t.store.getState(W)?.rescanNeeded, true);
  } finally { await t.done(); }
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/attribution/spool-window.test.ts packages/daemon/test/attribution/processor.test.ts packages/daemon/test/attribution/watcher-service.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../../src/attribution/spool-window.ts`.

- [ ] **Step 3: Write the migration and register it**

`packages/daemon/src/attribution/schema.ts` (complete file):

```ts
// packages/daemon/src/attribution/schema.ts — M7 migration SQL (contract m7-attribution.md §4). Appended to
// MIGRATIONS in packages/daemon/src/schema.ts with the next free version number (after M6's). M7 adds no index to M3's
// `events`: an extra index measurably slowed M3's backlog ingest, so spool events are read by `seq` (spool-window.ts).
export const ATTRIBUTION_MIGRATION_SQL = `
CREATE TABLE attributions (
  id TEXT PRIMARY KEY,
  worktree TEXT NOT NULL,
  path TEXT NOT NULL,
  at INTEGER NOT NULL,
  change TEXT NOT NULL CHECK (change IN ('created','modified','removed','renamed')),
  content_sha256 TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('agent-edit-tool','agent-shell-window','agent-mcp','cursor-tab','hub-restore','unknown')),
  source_app TEXT,
  source_session TEXT,
  confidence TEXT NOT NULL CHECK (confidence IN ('exact','window','none')),
  alert TEXT NOT NULL DEFAULT 'none' CHECK (alert IN ('none','revert','conflict','revert+conflict')),
  body TEXT NOT NULL
) STRICT;
CREATE INDEX attributions_path ON attributions (worktree, path, at);
CREATE INDEX attributions_alert ON attributions (alert, at) WHERE alert <> 'none';
CREATE TRIGGER attributions_immutable BEFORE UPDATE ON attributions BEGIN SELECT RAISE(ABORT, 'attributions are immutable'); END;
CREATE TABLE fswatch_state (
  worktree TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  last_event_id TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0,
  rescan_needed INTEGER NOT NULL DEFAULT 0 CHECK (rescan_needed IN (0,1)),
  device_uuid TEXT,
  clean_stop INTEGER NOT NULL DEFAULT 0 CHECK (clean_stop IN (0,1)),
  updated_at INTEGER NOT NULL
) STRICT;
`;
```

In `packages/daemon/src/schema.ts` add the import and append the migration with the **next free version** (M6's migration is expected to be 2, so M7 is 3; the scratch run, without M6, used 2):

```ts
import { ATTRIBUTION_MIGRATION_SQL } from './attribution/schema.ts';

export const MIGRATIONS: readonly Migration[] = Object.freeze([
  { version: 1, sql: V1 },
  /* M6 migration (version 2) stays here unchanged */
  { version: 3, sql: ATTRIBUTION_MIGRATION_SQL },
]);
```
Then write the schema golden that M3's `db.test.ts` (migration-append rule, m3-interfaces v5) compares for every version:

`scripts/gen-schema-golden.ts` (complete file):

```ts
// scripts/gen-schema-golden.ts — writes packages/daemon/test/fixtures/schema-v<N>.sql = the schema after migrations
// 1..N (m3-interfaces v5 migration-append rule; M3's db.test.ts compares every golden). Usage:
//   node scripts/gen-schema-golden.ts <N>
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, schemaSql } from '../packages/daemon/src/db.ts';
import { MIGRATIONS } from '../packages/daemon/src/schema.ts';

const n = Number(process.argv[2]);
if (!Number.isSafeInteger(n) || !MIGRATIONS.some((m) => m.version === n)) { console.error('usage: gen-schema-golden.ts <existing migration version>'); process.exit(2); }
const db = openDb(join(mkdtempSync(join(tmpdir(), 'aih-golden-')), 'g.sqlite'), MIGRATIONS.filter((m) => m.version <= n));
const out = new URL(`../packages/daemon/test/fixtures/schema-v${n}.sql`, import.meta.url);
writeFileSync(out, schemaSql(db));
db.close();
console.log(`wrote packages/daemon/test/fixtures/schema-v${n}.sql`);
```

Run: `node scripts/gen-schema-golden.ts 3`
Expected: `wrote packages/daemon/test/fixtures/schema-v3.sql` (use the version M7 actually got; scratch: 2).

- [ ] **Step 4: Write store, hashing, gitignore filter, spool window, processor and service**

`packages/daemon/src/attribution/store.ts` (complete file):

```ts
// packages/daemon/src/attribution/store.ts — persistence of attributions and helper resume state (contract
// m7-attribution.md §4). Rows are immutable; `body` holds the full AttributionV1, the other columns index it.
import type { DatabaseSync } from 'node:sqlite';
import { parseAttribution } from '../../../core/src/contracts/attribution.ts';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { tx } from '../db.ts';

export interface FsWatchState {
  worktree: string; root: string; lastEventId: string | null; lastSeq: number; rescanNeeded: boolean;
  deviceUuid: string | null; cleanStop: boolean; updatedAt: number;
}

export class AttributionStore {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  /** One write transaction (never await inside `fn`). */
  transaction<T>(fn: () => T): T { return tx(this.db, fn); }

  insert(a: AttributionV1): void {
    const p = parseAttribution(a);
    if (!p.ok) throw new Error(`invalid attribution: ${p.error}`);
    const s = a.source;
    const alert = a.revertOf && a.conflict ? 'revert+conflict' : a.revertOf ? 'revert' : a.conflict ? 'conflict' : 'none';
    this.db.prepare(`INSERT INTO attributions (id, worktree, path, at, change, content_sha256, source_kind, source_app,
      source_session, confidence, alert, body) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      a.id, a.worktree, a.path, a.at, a.change, a.contentSha256, s.kind,
      'app' in s ? s.app : null, 'sessionId' in s ? s.sessionId : null, a.confidence, alert, JSON.stringify(a));
  }

  private rows(sql: string, ...args: (string | number)[]): AttributionV1[] {
    return (this.db.prepare(sql).all(...args) as { body: string }[]).map((r) => JSON.parse(r.body) as AttributionV1);
  }

  /** Attributions of one path at or after `since`, oldest first (revert + conflict inputs; M10 `explain_change`). */
  history(worktree: string, path: string, since: number): AttributionV1[] {
    return this.rows('SELECT body FROM attributions WHERE worktree = ? AND path = ? AND at >= ? ORDER BY at, id', worktree, path, since);
  }

  /** `history` for many paths in one query (one per batch, not one per change). */
  historyMany(worktree: string, paths: readonly string[], since: number): Map<string, AttributionV1[]> {
    const out = new Map<string, AttributionV1[]>(paths.map((p) => [p, []]));
    for (let i = 0; i < paths.length; i += 500) {
      const chunk = paths.slice(i, i + 500);
      const rows = this.rows(`SELECT body FROM attributions WHERE worktree = ? AND at >= ? AND path IN (${chunk.map(() => '?').join(',')})
        ORDER BY at, id`, worktree, since, ...chunk);
      for (const r of rows) out.get(r.path)?.push(r);
    }
    return out;
  }

  /** Changes in a worktree after `at`, oldest first (M9 freshness `files-since-ledger`, M10 `timeline`). */
  since(worktree: string, at: number, limit = 1000): AttributionV1[] {
    return this.rows('SELECT body FROM attributions WHERE worktree = ? AND at > ? ORDER BY at, id LIMIT ?', worktree, at, limit);
  }

  /** Revert and conflict alerts after `at` (M13). */
  alerts(at: number, limit = 100): AttributionV1[] {
    return this.rows("SELECT body FROM attributions WHERE alert <> 'none' AND at > ? ORDER BY at, id LIMIT ?", at, limit);
  }

  getState(worktree: string): FsWatchState | null {
    const r = this.db.prepare('SELECT * FROM fswatch_state WHERE worktree = ?').get(worktree) as
      { worktree: string; root: string; last_event_id: string | null; last_seq: number; rescan_needed: number;
        device_uuid: string | null; clean_stop: number; updated_at: number } | undefined;
    return r ? { worktree: r.worktree, root: r.root, lastEventId: r.last_event_id, lastSeq: r.last_seq, rescanNeeded: r.rescan_needed === 1,
      deviceUuid: r.device_uuid, cleanStop: r.clean_stop === 1, updatedAt: r.updated_at } : null;
  }

  putState(s: FsWatchState): void {
    this.db.prepare(`INSERT INTO fswatch_state (worktree, root, last_event_id, last_seq, rescan_needed, device_uuid, clean_stop, updated_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (worktree) DO UPDATE SET root = excluded.root, last_event_id = excluded.last_event_id,
      last_seq = excluded.last_seq, rescan_needed = excluded.rescan_needed, device_uuid = excluded.device_uuid,
      clean_stop = excluded.clean_stop, updated_at = excluded.updated_at`).run(
      s.worktree, s.root, s.lastEventId, s.lastSeq, s.rescanNeeded ? 1 : 0, s.deviceUuid, s.cleanStop ? 1 : 0, s.updatedAt);
  }

  /** Merge fields into the stored state (creating it when absent). */
  patchState(worktree: string, root: string, patch: Partial<Omit<FsWatchState, 'worktree' | 'root'>>, now: number): FsWatchState {
    const prev = this.getState(worktree) ?? { worktree, root, lastEventId: null, lastSeq: 0, rescanNeeded: false, deviceUuid: null, cleanStop: false, updatedAt: now };
    const next = { ...prev, ...patch, root, updatedAt: now };
    this.putState(next);
    return next;
  }
}
```

`packages/daemon/src/attribution/hash.ts` (complete file):

```ts
// packages/daemon/src/attribution/hash.ts — content identity of a changed file: sha256 (M8 "files match intended",
// M2 seen views) and the git blob id (compared with M6 snapshot trees for revert detection). Never for secret-pattern
// files, directories, symlinks, files over `maxBytes`, or unreadable files.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

export type FileState = { kind: 'missing' } | { kind: 'dir' } | { kind: 'symlink' } | { kind: 'other' }
  | { kind: 'file'; size: number; sha256: string | null; blob: string | null };

export function gitBlobId(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

export function fileState(abs: string, opts: { maxBytes: number; secret: boolean }): FileState {
  let st;
  try { st = lstatSync(abs); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'other' }; }
  if (st.isSymbolicLink()) return { kind: 'symlink' };
  if (st.isDirectory()) return { kind: 'dir' };
  if (!st.isFile()) return { kind: 'other' };
  if (opts.secret || st.size > opts.maxBytes) return { kind: 'file', size: st.size, sha256: null, blob: null };
  let buf: Buffer;
  try { buf = readFileSync(abs); } catch { return { kind: 'file', size: st.size, sha256: null, blob: null }; }
  return { kind: 'file', size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), blob: gitBlobId(buf) };
}
```

`packages/daemon/src/attribution/git-ignore.ts` (complete file):

```ts
// packages/daemon/src/attribution/git-ignore.ts — which worktree-relative paths git ignores, via
// `git check-ignore --stdin -z` run in the worktree (read-only; never writes to the repo).
import { spawn } from 'node:child_process';

export function gitIgnored(root: string, relPaths: string[], git = 'git'): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    if (relPaths.length === 0) { resolve(new Set()); return; }
    const p = spawn(git, ['-C', root, 'check-ignore', '--stdin', '-z'], { stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    const chunks: Buffer[] = [];
    p.stdout.on('data', (d: Buffer) => chunks.push(d));
    p.on('error', reject);
    p.on('close', (code) => {
      // exit 0: some ignored; 1: none ignored; anything else: error
      if (code !== 0 && code !== 1) { reject(new Error(`git check-ignore exited ${code}`)); return; }
      resolve(new Set(Buffer.concat(chunks).toString('utf8').split('\0').filter((s) => s !== '')));
    });
    p.stdin.end(relPaths.join('\0') + '\0');
  });
}
```

`packages/daemon/src/attribution/spool-window.ts` (complete file):

```ts
// packages/daemon/src/attribution/spool-window.ts — the recent tool events attribution needs, read from M3's
// append-only `events` table by its `seq` cursor (m3-interfaces v5 §3: consumers read `WHERE seq > ? ORDER BY seq`),
// kept in memory for `keepMs`. No index is added to `events` (M3's ingest stays as fast as M3 measured it).
import type { DatabaseSync } from 'node:sqlite';
import { isApp } from '../../../core/src/types.ts';
import type { EventId } from '../../../core/src/types.ts';
import type { SpoolEventView } from './tool-calls.ts';

const TOOL_EVENTS = new Set(['PreToolUse', 'preToolUse', 'PostToolUse', 'postToolUse', 'PostToolUseFailure', 'postToolUseFailure']);

/** The fields of an M3 `events.payload` (the spool record, m2-formats §1) attribution reads; anything else → null. */
export function toSpoolEventView(payload: string): SpoolEventView | null {
  let r: Record<string, unknown>;
  try { r = JSON.parse(payload) as Record<string, unknown>; } catch { return null; }
  const session = r.session as { sessionId?: unknown } | null;
  if (typeof r.id !== 'string' || !Number.isSafeInteger(r.at) || !isApp(r.app) || !session || typeof session.sessionId !== 'string'
    || typeof r.event !== 'string' || !TOOL_EVENTS.has(r.event)) return null;
  const strs = (x: unknown) => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []);
  return { id: r.id as EventId, at: r.at as number, app: r.app, session: { sessionId: session.sessionId }, event: r.event,
    worktree: typeof r.worktree === 'string' ? r.worktree : null, cwd: typeof r.cwd === 'string' ? r.cwd : '',
    tool: typeof r.tool === 'string' ? r.tool : null,
    decision: r.decision === 'deny' || r.decision === 'context' ? r.decision : 'allow', paths: strs(r.paths), flags: strs(r.flags) };
}

export class SpoolWindow {
  private readonly db: DatabaseSync;
  private readonly keepMs: number;
  private readonly now: () => number;
  private cursor = 0;
  private loaded = false;
  private buf: SpoolEventView[] = [];

  constructor(db: DatabaseSync, o: { keepMs?: number; now?: () => number } = {}) {
    this.db = db; this.keepMs = o.keepMs ?? 15 * 60_000; this.now = o.now ?? Date.now;
  }

  /** First call: walk back from the newest row (PK order) until rows are older than the window. Then: rows after the
   *  cursor. Rows are tool events only; older ones are dropped. */
  advance(): void {
    const horizon = this.now() - this.keepMs;
    if (!this.loaded) {
      this.loaded = true;
      const max = (this.db.prepare('SELECT max(seq) AS m FROM events').get() as { m: number | null }).m ?? 0;
      this.cursor = max;
      const back = this.db.prepare('SELECT seq, at, event, payload FROM events WHERE seq <= ? ORDER BY seq DESC LIMIT 2000');
      for (let hi = max; hi > 0;) {
        const rows = back.all(hi) as { seq: number; at: number; event: string; payload: string }[];
        if (rows.length === 0) break;
        for (const r of rows) if (TOOL_EVENTS.has(r.event) && r.at >= horizon) { const v = toSpoolEventView(r.payload); if (v) this.buf.push(v); }
        if (rows[rows.length - 1].at < horizon - 60_000) break;   // ingest order ≈ time order; 1 min of slack for skew
        hi = rows[rows.length - 1].seq - 1;
      }
    }
    const fwd = this.db.prepare('SELECT seq, event, payload FROM events WHERE seq > ? ORDER BY seq LIMIT 5000');
    for (;;) {
      const rows = fwd.all(this.cursor) as { seq: number; event: string; payload: string }[];
      for (const r of rows) { this.cursor = r.seq; if (TOOL_EVENTS.has(r.event)) { const v = toSpoolEventView(r.payload); if (v) this.buf.push(v); } }
      if (rows.length < 5000) break;
    }
    this.buf = this.buf.filter((e) => e.at >= horizon);
  }

  /** Tool events of one worktree with `at` in [from, to] (call `advance()` first). */
  events(worktree: string, from: number, to: number): SpoolEventView[] {
    return this.buf.filter((e) => e.worktree === worktree && e.at >= from && e.at <= to);
  }
}
```

`packages/daemon/src/attribution/processor.ts` (complete file):

```ts
// packages/daemon/src/attribution/processor.ts — turn one helper batch into AttributionV1 rows (contract
// m7-attribution.md §2–§4): wait until M3 has ingested the spool up to the batch, drop gitignored paths and
// directories, collect git-meta paths for M9, hash files (never secret-pattern files; a per-batch byte budget), match
// against spool tool calls, detect reverts and conflicts, persist the whole batch in ONE transaction.
// Hashes are "as of processing": a backlog can see later content than the write that FSEvents reported.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { AttributionV1, ChangeKind } from '../../../core/src/contracts/attribution.ts';
import type { FsChange } from '../../../core/src/contracts/fswatch.ts';
import { ulid } from '../../../core/src/ids.ts';
import type { Ulid, WorktreeId } from '../../../core/src/types.ts';
import { DEFAULT_CONFLICT_WINDOW_MS, detectConflict } from './conflict.ts';
import { matchChange } from './engine.ts';
import { fileState } from './hash.ts';
import type { PathVersion } from './revert.ts';
import { detectRevert } from './revert.ts';
import type { AttributionStore } from './store.ts';
import { buildToolCalls, WINDOW } from './tool-calls.ts';
import type { BaseToolClassifier, SpoolEventView } from './tool-calls.ts';

export interface ProcessorPorts {
  /** Spool tool events of this worktree with `at` in [from, to] (bound to `SpoolWindow`: M3 `events` read by `seq`). */
  spoolEvents(worktree: string, from: number, to: number): SpoolEventView[];
  /** True when M3's ingest has consumed every spool line written up to `at` (status `ingest.lastPassAt ≥ at` and
   *  `lagBytes == 0`). Attribution never runs ahead of the spool. */
  spoolCaughtUp(at: number): boolean;
  /** M6 tool → class table (edit / shell / none). */
  toolClass: BaseToolClassifier;
  /** Subset of worktree-relative paths that git ignores (`git check-ignore`). */
  ignored(root: string, relPaths: string[]): Promise<Set<string>>;
  /** M2/M5 secret-pattern matcher on a canonical absolute path. */
  isSecret(absPath: string): boolean;
  /** M6 `blobsOf`: versions of a path in snapshots, oldest first. */
  snapshotVersions(worktree: string, relPath: string): PathVersion[];
  /** M6 `pendingRestore`: the snapshot id while a CLI restore mark for this path is valid, else null. */
  pendingRestore(worktree: string, relPath: string): string | null;
  /** M6 `notifyFsChange(worktreePath)` (fsevents-debounce trigger). */
  notifyFsChange(root: string): void;
}
export interface ProcessorOptions {
  maxHashBytes: number;                 // per file (policy staleMaxBytes)
  maxHashBytesPerBatch?: number;        // default 256 MiB; files beyond the budget are recorded without a hash
  conflictWindowMs?: number; historyMs?: number;
  ingestWaitMs?: number;                // default 10 000: longest wait for the spool to catch up
  ingestPollMs?: number;                // default 100
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  newId?: (at: number) => Ulid;
}
export interface BatchResult {
  attributions: AttributionV1[]; absPaths: (string | null)[];   // absPaths[i] null for secret-pattern paths
  gitMeta: string[]; ignored: number; skipped: number; unhashedOverBudget: number;
}

/** The spool did not catch up in time: nothing of the batch is stored; the caller flags a rescan. */
export class IngestLagError extends Error {}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export class AttributionProcessor {
  private readonly store: AttributionStore;
  private readonly ports: ProcessorPorts;
  private readonly opts: ProcessorOptions;
  constructor(store: AttributionStore, ports: ProcessorPorts, opts: ProcessorOptions) { this.store = store; this.ports = ports; this.opts = opts; }

  private async waitForSpool(until: number): Promise<void> {
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const now = this.opts.now ?? Date.now;
    const deadline = now() + (this.opts.ingestWaitMs ?? 10_000);
    while (!this.ports.spoolCaughtUp(until)) {
      if (now() >= deadline) throw new IngestLagError('spool ingest did not catch up');
      await sleep(this.opts.ingestPollMs ?? 100);
    }
  }

  async handleBatch(worktree: WorktreeId, root: string, at: number, changes: readonly FsChange[]): Promise<BatchResult> {
    const gitMeta = changes.filter((c) => c.flags.includes('git-meta')).map((c) => c.path);
    const work = changes.filter((c) => !c.flags.includes('git-meta'));
    const empty = { attributions: [], absPaths: [], gitMeta, ignored: 0, skipped: 0, unhashedOverBudget: 0 };
    if (work.length === 0) return empty;
    this.ports.notifyFsChange(root);
    await this.waitForSpool(at);
    const ign = await this.ports.ignored(root, work.map((c) => c.path));
    const calls = buildToolCalls(this.ports.spoolEvents(worktree, at - WINDOW.openShellMs - WINDOW.slackMs, at + WINDOW.slackMs), this.ports.toolClass);

    // Everything below is synchronous and lands in one transaction.
    const kept = work.filter((c) => !ign.has(c.path));
    const pathOf = new Map<string, { abs: string; secret: boolean; path: string }>();
    for (const c of kept) {
      const abs = join(root, c.path), secret = this.ports.isSecret(abs);
      pathOf.set(c.path, { abs, secret, path: secret ? `secret:${sha256(abs)}` : c.path });
    }
    const history = this.store.historyMany(worktree, [...pathOf.values()].map((p) => p.path), at - (this.opts.historyMs ?? 30 * 24 * 3_600_000));
    const out: AttributionV1[] = [], absPaths: (string | null)[] = [];
    let skipped = 0, budget = this.opts.maxHashBytesPerBatch ?? 256 * 1024 * 1024, unhashed = 0;
    this.store.transaction(() => {
      for (const c of kept) {
        const { abs, secret, path } = pathOf.get(c.path)!;
        const st = fileState(abs, { maxBytes: Math.min(this.opts.maxHashBytes, Math.max(budget, -1)), secret });
        if (st.kind === 'dir' || (st.kind !== 'missing' && c.flags.includes('is-dir'))) { skipped++; continue; }
        if (st.kind === 'file' && !secret) {
          if (st.sha256 !== null) budget -= st.size;
          else if (st.size <= this.opts.maxHashBytes) unhashed++;          // only the batch budget prevented the hash
        }
        const change: ChangeKind = st.kind === 'missing' ? 'removed'
          : c.flags.includes('renamed') ? 'renamed' : c.flags.includes('created') ? 'created' : 'modified';
        const hashes = st.kind === 'file' && !secret ? { sha: st.sha256, blob: st.blob } : { sha: null, blob: null };
        const m = matchChange({ worktree, at, absPath: abs, secretRef: secret ? path : null,
          restoreSnapshot: secret ? null : this.ports.pendingRestore(worktree, c.path) }, calls);
        const prior = history.get(path) ?? [];
        const versions: PathVersion[] = [
          ...(secret ? [] : this.ports.snapshotVersions(worktree, c.path)),
          ...prior.map((p) => ({ at: p.at, blob: p.blob, snapshot: null, snapshotAt: null, source: p.source })),
        ];
        const revertOf = detectRevert({ at, blob: hashes.blob, source: m.source }, versions);
        const conflict = detectConflict({ at, source: m.source }, prior, this.opts.conflictWindowMs ?? DEFAULT_CONFLICT_WINDOW_MS);
        const a: AttributionV1 = {
          v: 1, id: (this.opts.newId ?? ulid)(at), worktree, path, at, change,
          contentSha256: change === 'removed' ? null : hashes.sha, blob: change === 'removed' ? null : hashes.blob,
          source: m.source, confidence: m.confidence, candidates: m.candidates, evidence: m.evidence,
          revertOf: revertOf as AttributionV1['revertOf'], conflict,
        };
        this.store.insert(a);
        out.push(a); absPaths.push(secret ? null : abs);
      }
    });
    return { attributions: out, absPaths, gitMeta, ignored: ign.size, skipped, unhashedOverBudget: unhashed };
  }
}
```

`packages/daemon/src/attribution/watcher-service.ts` (complete file):

```ts
// packages/daemon/src/attribution/watcher-service.ts — wires FsWatchClient → AttributionProcessor and keeps the
// resume state (fswatch_state). Every way a change can go unprocessed sets `rescan_needed` and asks M6 for a capture:
// a must-rescan, a seq gap, a helper restart, a failed batch (git, SQLite, an M6 port, spool ingest lag), a changed
// volume (device UUID), a daemon stop that was not clean, and read-only disk mode. Changes inside such a gap are never
// attributed; M9 freshness reports them as tree-vs-snapshot differences with an unknown source
// (contract m7-attribution.md §1–§3).
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import type { WorktreeId } from '../../../core/src/types.ts';
import { FsWatchClient } from '../fswatch/client.ts';
import type { BatchMessage, ClientRescanReason, FsWatchOptions, WatchingMessage } from '../fswatch/client.ts';
import type { AttributionProcessor } from './processor.ts';
import type { AttributionStore } from './store.ts';

export type ServiceRescanReason = ClientRescanReason | 'batch-failed' | 'device-changed' | 'unclean-stop' | 'no-resume-point' | 'read-only';
export type AttributedListener = (a: AttributionV1, absPath: string | null) => void;

export interface WatcherServiceDeps {
  store: AttributionStore;
  processor: AttributionProcessor;
  notifyFsChange(root: string): void;
  readOnly(): boolean;                      // M3 disk mode `read-only`: nothing written, resume point not advanced
  now?: () => number;
  log?(msg: string, fields: Record<string, unknown>): void;
}

export class WatcherService {
  readonly client: FsWatchClient;
  private readonly d: WatcherServiceDeps;
  private readonly roots = new Map<string, string>();
  private readonly pendingRescan = new Set<string>();   // gaps seen while the DB was read-only
  private readonly listeners: AttributedListener[] = [];
  readonly counters = { batches: 0, attributions: 0, rescans: 0, pausedBatches: 0, failedBatches: 0 };

  constructor(deps: WatcherServiceDeps, clientOpts: FsWatchOptions) {
    this.d = deps;
    this.client = new FsWatchClient({
      onBatch: (m) => this.onBatch(m),
      onRescan: (w, _p, r) => this.flagRescan(w, r),
      onWatching: (m) => this.onWatching(m),
      onError: (m) => deps.log?.('fswatch error', { code: m.code, worktree: m.worktree }),
      log: deps.log,
    }, clientOpts);
  }

  /** Read-only subscription called after each stored attribution (absPath null for secret-pattern paths). Used by
   *  M5's exfil scan (m5-policy §10). A listener that throws is logged and never affects attribution. */
  onAttributed(l: AttributedListener): void { this.listeners.push(l); }

  private now(): number { return (this.d.now ?? Date.now)(); }

  watch(worktree: WorktreeId, root: string): void {
    this.roots.set(worktree, root);
    const prev = this.d.store.getState(worktree);
    const since = prev && prev.root === root ? prev.lastEventId : null;
    const why: ServiceRescanReason | null = since === null ? 'no-resume-point' : !prev!.cleanStop ? 'unclean-stop' : null;
    this.d.store.patchState(worktree, root, { lastEventId: since, lastSeq: 0, cleanStop: false,
      rescanNeeded: (prev?.rescanNeeded ?? false) || why !== null }, this.now());
    if (why !== null) { this.counters.rescans++; this.d.notifyFsChange(root); this.d.log?.('fswatch rescan', { worktree, reason: why }); }
    this.client.watch(worktree, root, since);
  }

  start(): void { this.client.start(); }

  /** Clean stop: the next start may trust the resume point (no `unclean-stop` rescan). */
  async stop(): Promise<void> {
    await this.client.stop();
    if (this.d.readOnly()) return;
    for (const [w, root] of this.roots) this.d.store.patchState(w, root, { cleanStop: true }, this.now());
  }

  private async onBatch(m: BatchMessage): Promise<void> {
    const root = this.roots.get(m.worktree);
    if (!root) return;
    if (this.d.readOnly()) {
      this.counters.pausedBatches++; this.pendingRescan.add(m.worktree);
      throw new Error('read-only disk mode: batch not processed');   // the client does not advance the resume point
    }
    let stored: { attributions: AttributionV1[]; absPaths: (string | null)[] };
    try {
      stored = await this.d.processor.handleBatch(m.worktree, root, m.at, m.changes);
    } catch (e) {
      this.counters.failedBatches++;
      this.flagRescan(m.worktree, 'batch-failed');                  // persisted before the error propagates
      this.d.log?.('fswatch batch failed', { worktree: m.worktree, error: (e as Error).name });
      throw e;
    }
    this.counters.batches++; this.counters.attributions += stored.attributions.length;
    if (m.part === m.parts) this.d.store.patchState(m.worktree, root, { lastEventId: m.eventIdTo, lastSeq: m.seq }, this.now());
    stored.attributions.forEach((a, i) => {
      for (const l of this.listeners) { try { l(a, stored.absPaths[i]); } catch { this.d.log?.('onAttributed listener failed', {}); } }
    });
  }

  private onWatching(m: WatchingMessage): void {
    const root = this.roots.get(m.worktree);
    if (!root || this.d.readOnly()) { if (root) this.pendingRescan.add(m.worktree); return; }
    const prev = this.d.store.getState(m.worktree);
    const changed = prev?.deviceUuid != null && prev.deviceUuid !== m.deviceUuid;
    this.d.store.patchState(m.worktree, root, { deviceUuid: m.deviceUuid }, this.now());
    if (changed) this.flagRescan(m.worktree, 'device-changed');
  }

  private flagRescan(worktree: string, reason: ServiceRescanReason): void {
    const root = this.roots.get(worktree);
    if (!root) return;
    this.counters.rescans++;
    if (this.d.readOnly()) { this.pendingRescan.add(worktree); throw new Error('read-only disk mode: rescan deferred'); }
    this.d.store.patchState(worktree, root, { rescanNeeded: true }, this.now());
    this.d.notifyFsChange(root);
    this.d.log?.('fswatch rescan', { worktree, reason });
  }

  /** M6 calls this after the capture that followed a flagged gap: the snapshot now holds the tree, so the flag clears. */
  rescanDone(worktree: string): void {
    const root = this.roots.get(worktree);
    if (root && !this.d.readOnly()) this.d.store.patchState(worktree, root, { rescanNeeded: false }, this.now());
  }

  /** Call when the disk mode leaves `read-only`: persist the gaps seen meanwhile and ask M6 for a capture. */
  afterReadOnly(): void {
    for (const w of this.pendingRescan) {
      const root = this.roots.get(w);
      if (!root) continue;
      this.d.store.patchState(w, root, { rescanNeeded: true }, this.now());
      this.d.notifyFsChange(root);
    }
    this.pendingRescan.clear();
  }
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/attribution/spool-window.test.ts packages/daemon/test/attribution/processor.test.ts packages/daemon/test/attribution/watcher-service.test.ts`
Expected: `ℹ pass 16`, `ℹ fail 0` (seeded undos: 3 kinds detected, 2 correctly not; races 20/20; daemon burst 10 000 rows ≤ 60 s, scratch ≈ 2 s; every gap path flags a rescan).

- [ ] **Step 6: Run M3's database tests with the new migration**

Run: `node --test packages/daemon/test/db.test.ts`
Expected: all pass, including `migration-append rule` with the new golden.

- [ ] **Step 7: Wire the service into the daemon**

Register `WatcherService` as a daemon component through M3's component/handler registration (the mechanism M6, M9 and M10 asked M3 for: `DaemonComponent` start/stop, merged after the DB). Bind the ports: `spoolEvents` = `(w, from, to) => { window.advance(); return window.events(w, from, to); }` over one `SpoolWindow(db)`; `spoolCaughtUp(at)` = M3 status `components.ingest.lastPassAt >= at && lagBytes === 0` (read in-process); `toolClass` = M6's table function; `ignored` = `gitIgnored`; `isSecret` = the M2/M5 secret matcher with the compiled policy's `secretPatterns`; `snapshotVersions(w, p)` = M6 `engine.blobsOf(w, p).map(v => ({ at: v.capturedAt, blob: v.blob, snapshot: v.snapshot, snapshotAt: v.capturedAt, source: null }))`; `pendingRestore` = M6 `engine.pendingRestore` (m6-snapshots v4: `pendingRestore` reads catalog restore marks, valid 15 s, written by restores the `aihub` CLI runs); `notifyFsChange` = M6 engine; `readOnly` = M3 disk mode `read-only` (call `afterReadOnly()` when it ends); `rescanDone(w)` from M6 after the capture that follows a flag; `onAttributed` = M5's exfil scan (m5-policy §10); `maxHashBytes` = policy `staleMaxBytes`; spawn = `spawn(<installed app dir>/bin/aihub-fswatch, [], {stdio: ['pipe','pipe','inherit']})`. Worktrees to watch = worktrees with a session in `sessions` (active/idle) — `watch(worktreeId, canonicalRoot)` on first sight, `unwatch` after 24 h without activity; on daemon stop call `WatcherService.stop()` (records the clean stop). **Not verified in scratch** (needs M3 merged); covered by the M3 component tests' pattern plus one test that a daemon with the component answers `status` with `components.fswatch {state, counters}`.

- [ ] **Step 8: Commit**

```bash
git add packages/daemon/src/attribution packages/daemon/src/schema.ts packages/daemon/test/attribution/processor.test.ts packages/daemon/test/attribution/watcher-service.test.ts
git commit -m "feat(daemon): attribution persistence, batch processor and watcher service

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 7.6: Accuracy scorer and the labelled lab run (lab run = approval gate G-M7-LAB)

**Files:**
- Create: `packages/daemon/src/attribution/score.ts`
- Test: `packages/daemon/test/attribution/score.test.ts`

**Interfaces:**
- Consumes: `AttributionV1`; Task 7.2 for the synthetic replay.
- Produces: `Truth`, `Label {path, at, truth}`, `Score`, `scoreAttributions(labels, atts, toleranceMs?)`. The lab
  harness (after approval) feeds it labels from lab sessions' own tool_use records and from its own harness writes.

- [ ] **Step 1: Write the failing tests**

`packages/daemon/test/attribution/score.test.ts` (complete file):

```ts
// packages/daemon/test/attribution/score.test.ts — M7 Task 7.6: scorer, plus a seeded synthetic replay of 400
// labelled changes through the real matcher (edit tools, shell windows, parallel sessions, harness/user writes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { scoreAttributions } from '../../src/attribution/score.ts';
import type { Label } from '../../src/attribution/score.ts';
import { matchChange } from '../../src/attribution/engine.ts';
import { buildToolCalls } from '../../src/attribution/tool-calls.ts';
import type { SpoolEventView } from '../../src/attribution/tool-calls.ts';
import { W, call, m6ToolClass } from './helpers.ts';

function lcg(seed: number) { let x = seed >>> 0; return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32); }
const mk = (i: number, path: string, at: number, source: AttributionV1['source'], confidence: AttributionV1['confidence']): AttributionV1 =>
  ({ v: 1, id: `01ARZ3NDEKTSV4RRFFQ6${String(i).padStart(6, '0')}` as never, worktree: W as never, path, at, change: 'modified',
     contentSha256: null, blob: null, source, confidence, candidates: [], evidence: [], revertOf: null, conflict: null });

test('scorer counts correct, wrong agent, unattributed, missing and harness writes', () => {
  const E = 'e'.repeat(64) as never;
  const labels: Label[] = [
    { path: 'a', at: 100, truth: { kind: 'agent', app: 'claude', sessionId: 's' } },
    { path: 'b', at: 100, truth: { kind: 'agent', app: 'claude', sessionId: 's' } },
    { path: 'c', at: 100, truth: { kind: 'agent', app: 'codex', sessionId: 'c' } },
    { path: 'd', at: 100, truth: { kind: 'agent', app: 'codex', sessionId: 'c' } },
    { path: 'e', at: 100, truth: { kind: 'harness-write' } },
  ];
  const atts = [mk(1, 'a', 101, { kind: 'agent-edit-tool', app: 'claude', sessionId: 's', spoolEventId: E, tool: 'Edit' }, 'exact'),
    mk(2, 'b', 101, { kind: 'agent-edit-tool', app: 'codex', sessionId: 'c', spoolEventId: E, tool: 'apply_patch' }, 'exact'),
    mk(3, 'c', 101, { kind: 'unknown' }, 'none'),
    mk(4, 'e', 101, { kind: 'agent-shell-window', app: 'claude', sessionId: 's', spoolEventId: E, tool: 'Bash' }, 'window')];
  const s = scoreAttributions(labels, atts);
  assert.deepEqual(s, { agentEdits: 4, correct: 1, wrongAgent: 1, unattributed: 1, missing: 1, harnessWrites: 1, harnessAttributedToAgent: 1, accuracy: 0.25 });
});

test('synthetic replay (400 labelled changes, realistic mix): no wrong exact, no user write ever exact; accuracy reported', (t) => {
  // Mix per step: completed edit (absolute or relative path), shell write, two sessions' shell windows overlapping,
  // edit rejected in the app prompt (Pre only) followed by a user edit of that file, failed edit then user edit, and a
  // harness/user write while an agent shell call is running. Accuracy is whatever the rules give: not forced to 1.0.
  const rnd = lcg(20261113);
  const sessions = [{ app: 'claude' as const, s: 's-1', edit: 'Edit', shell: 'Bash' }, { app: 'codex' as const, s: 'c-1', edit: 'apply_patch', shell: 'exec_command' }];
  const events: SpoolEventView[] = [];
  const labels: Label[] = [];
  const changes: { path: string; at: number }[] = [];
  const cwd = '/lab';
  let tt = 1_000_000;
  const add = (path: string, at: number, truth: Label['truth']) => { changes.push({ path, at }); labels.push({ path, at, truth }); };
  for (let i = 0; i < 400; i++) {
    const r = rnd(), who = sessions[Math.floor(rnd() * 2)], other = sessions.find((x) => x !== who)!, path = `src/f${i % 37}.ts`;
    tt += 200_000;                                                      // steps never share windows
    if (r < 0.40) {                                                     // completed edit, absolute or relative path
      events.push(...call({ app: who.app, session: who.s, tool: who.edit, pre: tt, post: tt + 300, paths: [rnd() < 0.5 ? `/lab/${path}` : path], cwd }));
      add(path, tt + 150 + Math.floor(rnd() * 1_500), { kind: 'agent', app: who.app, sessionId: who.s });
    } else if (r < 0.60) {                                              // one shell call writing a file
      events.push(...call({ app: who.app, session: who.s, tool: who.shell, pre: tt, post: tt + 5_000, cwd }));
      add(path, tt + Math.floor(rnd() * 5_000), { kind: 'agent', app: who.app, sessionId: who.s });
    } else if (r < 0.70) {                                              // two sessions' shell windows overlap
      events.push(...call({ app: who.app, session: who.s, tool: who.shell, pre: tt, post: tt + 5_000, cwd }));
      events.push(...call({ app: other.app, session: other.s, tool: other.shell, pre: tt + 1_000, post: tt + 6_000, cwd }));
      add(path, tt + 2_000, { kind: 'agent', app: who.app, sessionId: who.s });
    } else if (r < 0.80) {                                              // edit rejected (Pre only), then the user edits
      events.push(...call({ app: who.app, session: who.s, tool: who.edit, pre: tt, post: null, paths: [path], cwd }));
      add(path, tt + 5_000, { kind: 'harness-write' });
    } else if (r < 0.90) {                                              // edit failed, then the user edits
      events.push(...call({ app: who.app, session: who.s, tool: who.edit, pre: tt, post: tt + 200, paths: [path], cwd, failed: true }));
      add(path, tt + 1_000, { kind: 'harness-write' });
    } else {                                                            // user write while an agent shell call runs
      events.push(...call({ app: who.app, session: who.s, tool: who.shell, pre: tt, post: tt + 10_000, cwd }));
      add(path, tt + 3_000, { kind: 'harness-write' });
    }
  }
  const calls = buildToolCalls(events, m6ToolClass, '/Users/fake');
  const atts = changes.map((c, i) => {
    const m = matchChange({ worktree: W, at: c.at, absPath: `/lab/${c.path}`, secretRef: null, restoreSnapshot: null }, calls);
    return mk(i, c.path, c.at, m.source, m.confidence);
  });
  const s = scoreAttributions(labels, atts, 0);
  t.diagnostic(`replay: ${JSON.stringify(s)}`);
  assert.ok(s.agentEdits > 250);
  // Exact attributions are never wrong, and a user/harness write is never labelled exact.
  const exactWrong = atts.filter((a, i) => a.confidence === 'exact' && (labels[i].truth.kind !== 'agent'
    || (a.source.kind === 'agent-edit-tool' && (a.source.app !== (labels[i].truth as { app: string }).app))));
  assert.equal(exactWrong.length, 0);
  // Overlapping windows are never guessed: those changes are unattributed, not given to the wrong agent.
  assert.equal(s.wrongAgent, 0);
  // Known, documented misses: harness writes during a running agent call or a rejected edit land in that agent's
  // window (confidence 'window'), which is why `window` is reported separately and the lab gate measures it.
  assert.ok(s.harnessAttributedToAgent > 0 && s.harnessAttributedToAgent < s.harnessWrites);
  assert.ok(s.accuracy > 0.75 && s.accuracy < 1, `accuracy ${s.accuracy}`);
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/attribution/score.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../../src/attribution/score.ts`.

- [ ] **Step 3: Write the scorer**

`packages/daemon/src/attribution/score.ts` (complete file):

```ts
// packages/daemon/src/attribution/score.ts — accuracy of attributions against ground-truth labels (M7 acceptance:
// ≥ 95 % correct on agent edits). Used by the synthetic replay test now and by the gated lab run later, where labels
// come from the lab sessions' own tool_use records (spec §7.5 lab exception) and from writes the harness made itself.
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import type { App } from '../../../core/src/types.ts';

export type Truth = { kind: 'agent'; app: App; sessionId: string } | { kind: 'harness-write' };
export interface Label { path: string; at: number; truth: Truth }
export interface Score {
  agentEdits: number; correct: number; wrongAgent: number; unattributed: number; missing: number;
  harnessWrites: number; harnessAttributedToAgent: number;
  accuracy: number;            // correct / agentEdits (1 when there are none)
}

export function scoreAttributions(labels: readonly Label[], atts: readonly AttributionV1[], toleranceMs = 5_000): Score {
  const s: Score = { agentEdits: 0, correct: 0, wrongAgent: 0, unattributed: 0, missing: 0, harnessWrites: 0, harnessAttributedToAgent: 0, accuracy: 1 };
  const used = new Set<string>();
  for (const l of [...labels].sort((a, b) => a.at - b.at)) {
    const a = atts.filter((x) => x.path === l.path && !used.has(x.id) && Math.abs(x.at - l.at) <= toleranceMs)
      .sort((x, y) => Math.abs(x.at - l.at) - Math.abs(y.at - l.at))[0];
    if (a) used.add(a.id);
    const src = a?.source;
    const agent = src && (src.kind === 'agent-edit-tool' || src.kind === 'agent-shell-window' || src.kind === 'agent-mcp') ? src : null;
    if (l.truth.kind === 'agent') {
      s.agentEdits++;
      if (!a) s.missing++;
      else if (!agent) s.unattributed++;
      else if (agent.app === l.truth.app && agent.sessionId === l.truth.sessionId) s.correct++;
      else s.wrongAgent++;
    } else {
      s.harnessWrites++;
      if (agent) s.harnessAttributedToAgent++;
    }
  }
  s.accuracy = s.agentEdits === 0 ? 1 : s.correct / s.agentEdits;
  return s;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/attribution/score.test.ts`
Expected: `ℹ pass 2`, `ℹ fail 0`. The replay prints its score (scratch: accuracy 0.848 over 277 agent changes, 0 wrong agent, 0 wrong exact; 74 of 123 user writes made during an agent call or after a rejected edit land in that agent's window — the documented limit G-M7-LAB measures).

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/attribution/score.ts packages/daemon/test/attribution/score.test.ts
git commit -m "feat(daemon): attribution accuracy scorer with seeded synthetic replay

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 6: STOP — lab run needs Nilay (gate G-M7-LAB)**

Do **not** run this step without Nilay's written approval of the budget below (common rule: model launches beyond
approved budgets are gated). Everything up to here uses no model.

**Purpose:** master-plan acceptance "attribution ≥ 95 % correct for agent edits" in labelled lab runs, "every seeded
undo detected" for the app-specific undo paths (Claude rewind, Codex undo, editor undo) that synthetic tests can only
imitate, and a measurement of the documented weak spot: user writes made while an agent call is open.

**Proposed budget (for approval):**

| App | Model | Sessions | Prompt script per session | Labelled changes |
|---|---|---|---|---|
| Claude Code (`claude -p` in the lab, isolated settings as in M0) | `haiku` | 1 smoke + 5 = **6** | edit 4 files with Edit/Write, run one shell script that writes 3 files, one rewind (interactive, Nilay, in one of the 6) | ≈ 8 each → ≈ 45 |
| Codex (`codex exec`, isolated `CODEX_HOME`, hooks trusted via `/hooks` by Nilay) | the cheapest model the installed Codex lists, **named in `lab-results/m7-<run>/budget.json` before the first launch**; the harness refuses to start without `--codex-model <name>` | 1 smoke + 5 = **6** | `apply_patch` on 4 files (relative paths, as Codex gives them), one shell write of 3 files, one Codex undo (interactive, Nilay) | ≈ 8 each → ≈ 45 |
| Cursor | — | **0** | BLOCKED (Tab, checkpoints, and Cursor spool lines do not exist before the Cursor M0 main phase) | — |
| Harness writes (no model) | — | — | 20 files written **between** sessions, **≥ 10 written while an agent tool call is open** (timed from the spool), 10 editor-style undos | 40 |

Total: **12 model sessions** (6 per app), no automatic retries, smoke session per app first and stop if it fails; an
existing result is never re-run without `--rerun`; each session ≤ 5 min. Labels: agent changes = the lab session's own
tool_use records (Claude `Edit`/`Write`/`Bash`, Codex `apply_patch`/`exec_command`) with their file paths, read through
the M4 lab-only adapters (spec §7.5 lab exception: cwd inside `~/Developer/aihub-lab`); harness writes = the harness's
own log with timestamps.

**Pass criteria** (all reported, none averaged into another):
1. `scoreAttributions(...).accuracy ≥ 0.95` over agent changes (≈ 90; ≤ 4 errors), with `exact` and `window`
   reported separately;
2. `wrongAgent == 0` for `exact` attributions;
3. harness writes **between** sessions: `harnessAttributedToAgent == 0`;
4. harness writes **during** an open agent call: reported as a separate number; any `exact` among them fails the run
   (expected: `window` or `unknown`; this is the known limit of window attribution, spec §11 best effort);
5. edits the agent proposed but the user rejected in the app and then made themselves (≥ 3 seeded): reported as their
   own number; expected `window` for 30 s after the rejected Pre (a known, honestly labelled miss — never `exact`);
6. every seeded undo whose original content was captured by M6 produces a revert alert; an undo of content never
   captured is listed as "not detectable" (spec §5.1), not as a failure.

Results go to `lab-results/m7-<run-id>/` (ids, counts, no content).

**Expected:** not run in this plan; the step's outcome is "gate G-M7-LAB requested".

### Task 7.Z: Acceptance run and M7 report

- [ ] **Step 1: Full check**

Run: `swift build --package-path swift && sh scripts/check.sh`
Expected: exit 0; Node = baseline + 45 M7 tests, nothing skipped (the helper is built first, so the real-helper client
test runs); Swift = baseline + 17 `AIHubFSWatchCoreTests`.

- [ ] **Step 2: Flakiness check of the process tests**

Run: `for i in 1 2 3; do node --test packages/daemon/test/fswatch/client.test.ts packages/daemon/test/attribution/watcher-service.test.ts || break; done; for i in 1 2 3; do swift test --package-path swift --filter HelperProcessTests || break; done`
Expected: 3 × `ℹ fail 0`, Swift process tests pass 3 ×.

- [ ] **Step 3: Write `docs/m7-report.md`** — counts, synthetic acceptance (seeded undos: 3 detected kinds + 2
correctly not detected; races 20/20; replay score as printed, not rounded up), what is BLOCKED (Cursor Tab,
checkpoints), what waits for G-M7-LAB, and the §11 wording: attribution accuracy is best effort (measured).

- [ ] **Step 4: Commit**

```bash
git add docs/m7-report.md
git commit -m "docs: M7 report

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

## Acceptance (master plan M7)

| Criterion | How it is shown | Where |
|---|---|---|
| Burst of 10 k changes: no crash, coalesced | helper: 5 000 files delivered in full (no overflow) with 1 000 rewrites of one file folded into ≤ 10 entries; > limit → one whole-tree `overflow` rescan (unit, 10 001 paths; in-process with real FSEvents, limit 100); every line < 1 MiB. Daemon: 10 batches × 1 000 changes stored in one transaction each (≤ 60 s; scratch ≈ 2 s) | 7.1a, 7.1b, 7.5 |
| Attribution ≥ 95 % on agent edits | **lab run after G-M7-LAB** (criteria in Task 7.6). Synthetic replay with overlapping windows, rejected/failed calls, relative paths and user writes during calls: score printed (scratch 0.848), 0 wrong agent, 0 wrong `exact` | 7.6 |
| Every seeded undo detected | editor undo, Codex undo of 3 files, re-revert to a newer snapshot: detected; rewind of never-captured content and the user undoing their own edit: correctly not alerted. Claude rewind / Codex undo live in the lab run; Cursor checkpoints BLOCKED | 7.5, 7.6 |
| Conflict reports for 100 % of seeded races | 20/20 races reported, 0 outside the window | 7.5 |
| No content/hash on the pipe; no secret hashed or named | strict validators (`content leaked` case), process test key check, secret test | 7.0, 7.1b, 7.5 |
| Never attributed to the user; exact only for a completed edit naming the path | validator rejects `user` and `exact` without Pre+Post evidence; engine tests for failed, rejected, too-early and two-source cases | 7.0, 7.2 |
| A gap is always flagged, never silent | rescan flag set by: must-rescan, seq gap, too-long line, crash between parts (resume point not advanced), every unclean helper restart, failed batch (git/SQLite/M6/ingest lag), changed volume UUID, event id newer than the volume, unclean daemon stop, read-only mode | 7.1b, 7.1c, 7.5 |

## Fix round 1 (review `reviews/m7-m8-plan-review.md`, 2026-11-13)

| Finding | Fix | Test |
|---|---|---|
| **C1.1** multi-part flush advanced the resume point after part 1 | client advances only when `part === parts`; service stores the resume point only then | `a crash between the parts of one flush …` |
| **C1.2** failing handler lost its batch silently | `WatcherService.onBatch` flags `rescan_needed` + `notifyFsChange` before rethrowing; one transaction per batch | `a batch the processor cannot handle flags a rescan …`, `one transaction per batch …` |
| **C1.3** FSEvents history gaps never detected | helper replies `watching {deviceUuid, currentEventId}`; daemon flags a rescan on a UUID change; helper sends `history-done-gap` when `sinceEventId` > the volume's current id; every unclean helper restart and every unclean daemon stop flags a rescan | Swift `resumingFromAnEventIdNewerThanTheVolume…`; service `restart: …` |
| **I1** Pre-only / failed calls kept windows open | `PostToolUseFailure` closes a call as failed (never a candidate); `exact` needs a Post; Pre-only edits are at most `window`; shell open window 10 min → 2 min; an expired Pre no longer steals a later Post (found by the new replay) | engine tests (failed, rejected, FIFO expiry) |
| **I2** spool paths compared as given | `canonicalSpoolPath` (cwd-relative, `~`, realpath of the parent) | engine `relative, ./, ~ and /tmp …` |
| **I3** attribution raced M3 ingest | processor waits (≤ 10 s) for `spoolCaughtUp(at)`; on timeout stores nothing (`IngestLagError`) and the service flags a rescan | `spool ingest lag …` |
| **I4** daemon side of the burst | one transaction per batch, one `history` query per batch, per-batch hashing budget (256 MiB), hashes documented as "as of processing" | daemon burst test, hash budget test |
| **I5** tests that could not fail | replay with overlapping windows, rejected/failed calls, relative paths, user writes during calls (honest score); 5 distinct undo scenarios incl. 2 that must not alert; burst split into "all delivered" and "overflow" | score, processor, Swift tests |
| **I6** lab criteria partly trivial | ≥ 10 harness writes during open agent calls, reported separately (no `exact` allowed); Codex model named before launch | Task 7.6 Step 6 |
| M1 pre-slack | window starts at the Pre | engine `no pre-slack` |
| M2 newest-wins exact across sessions | two sources → `unknown` + candidates | engine `two different sessions …` |
| M3 self-undo alerts | revert only when the overwritten version was an agent's | revert-conflict test |
| M4 FSEvents context lifetime | retain/release callbacks; FSEvents owns the box | Swift suite |
| M5 `setvbuf` no-op | removed | — |
| M6 restore beat an exact agent edit | exact agent match wins, restore becomes a candidate | engine `hub restore …` |
| M7 stale refs / unindexed `events` read | M3 v5; spool read by `seq` cursor (`SpoolWindow`). An `events(worktree, at)` index was tried and removed: it doubled the worst ping during M3's 100 k-line backlog test | spool-window test, M3 `daemon-ingest` test 5/5 |
| M8 exfil hook | `WatcherService.onAttributed` (for m5-policy §10) | service test |

## Re-review round 1 Minors (2026-11-13)

| Minor | Change |
|---|---|
| R1 rejected edit then user edit → `window` 30 s | kept (honest, never `exact`); lab run reports it as its own number (Task 7.6, criterion 5); risk 2 |
| R2 Pre expiry dropped a long call's own Post | expire an open Pre only when a younger open Pre of the same key exists; test `a lone long-running call keeps its own Post`; 2-min cap in risk 2 |
| R3 stale `events_worktree_at` comment | `ProcessorPorts.spoolEvents` now documents the `SpoolWindow` binding |

## Unresolved technical risks

1. **Pre/Post pairing is FIFO per (app, session, tool)** because the spool carries no tool-call key (M7-Q1 to M2).
   Expired Pres no longer steal Posts; parallel calls of the same tool in one session can still widen a window. Exact
   matching is unaffected (it uses the Pre event's `paths`).
2. **Windows are coarse.** A user edit during an open agent shell call lands in that agent's window (synthetic
   replay: 74 of 123 such writes), and so does a user edit within 30 s of an agent edit the user rejected in the app
   (re-review R1). Both are shown as `window`, never `exact`; M8 never confirms work from it (`done` needs `exact`);
   the lab run reports both separately. A call with no Post keeps an open window of 2 min (shell/MCP) or 30 s (edit);
   a shell command that runs longer than 2 min and has a **younger** same-tool call pending can lose its Post to it —
   its later writes then become `unknown` (safe direction). A lone long-running call keeps its own Post (R2).
3. **FSEvents latency and coalescing** (0.3 s latency, 0.5 s flush, 2 s slack after the Post). Very late events fall
   outside an edit window → `unknown` (safe direction).
4. **Change kind is inferred from coalesced flags** (`created`+`modified` in one flush reads as `created`).
5. **Linked worktrees** (`.git` is a file): git metadata changes are not watched; M9 reads HEAD directly.
6. **Hashes are as of processing**: a backlog can hash later content than the write FSEvents reported; bounded by the
   per-batch budget and documented for M8.
7. **Ingest dependency**: a slow M3 ingest (> 10 s behind) makes batches fail into rescans instead of attributions.
8. **Revert detection needs a snapshot of the older content**; changes made and undone between captures are lost
   (spec §5.1, best effort §11).
9. **`rescan_needed` is cleared only by M6** (`rescanDone` after the capture that follows the flag).

## Self-review

- Spec coverage: 7.1 → Tasks 7.0, 7.1a–c; 7.2 → 7.2, 7.5, 7.6; 7.3 → 7.3 + processor; 7.4 → 7.4 + processor; §5.1
  excluded classes (gitignored, secret) → processor; §8 missed events → every gap path flags a rescan; §11 caps →
  constraints, contract §5.
- Placeholder scan: every code step has complete files; the only prose-only step is the daemon wiring (7.5 Step 6),
  which depends on M3/M6 components not merged — marked "not verified in scratch".
- Type consistency: `AttributionV1` fields identical in contract, `attribution.ts`, goldens, store, processor;
  `ClientRescanReason` ⊂ `ServiceRescanReason`; `SpoolEventView` matches m2-formats §1 key names and M3 `events.payload`.
