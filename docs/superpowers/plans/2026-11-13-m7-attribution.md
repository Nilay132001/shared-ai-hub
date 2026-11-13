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

**Contracts:** publishes `NOTES/contracts/m7-attribution.md` (draft v4) — this plan matches it exactly. Consumes
`m2-formats.md` draft v6 (§1 spool record: `id`, `at`, `app`, `session`, `event`, `worktree`, `tool`, `decision`,
`paths`, `flags`; §3 `secretPatterns`, `staleMaxBytes`), `m3-interfaces.md` draft v3 (§3 schema v1 + append-only
migrations, §4 disk modes), `m6-snapshots.md` draft v4 (§7 tool → class table, `notifyFsChange`, `blobsOf`,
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

Verified 2026-11-13 in a fresh scratch copy of `main` @ 100ad7b plus prerequisite overlays taken verbatim from the
approved plans — M2 plan @ bc723c1 `swift/Sources/AIHubHookCore/Codec.swift` and M3 plan @ 216eeba
`packages/daemon/src/{schema,db}.ts` + `test/fixtures/schema-v1.sql` — with this plan's code extracted from this
document: every M7 test passes (Node 37 new tests; Swift 15 new tests including the 10 000-file burst against the real
helper); full `sh scripts/check.sh` green (see the M7/M8 report for counts).
**Not verified in scratch:** the merged `Package.swift` (scratch used a manifest with only `AIHubHookCore` from M2;
the merged manifest above adds exactly the three M7 entries to M2's final manifest); migration version numbers in the
real order (scratch: M7 = 2 because M6 was absent); daemon component wiring (Task 7.5 Step 6, needs M3 merged); M6
port bindings (`blobsOf`, `pendingRestore` are faked in tests); the lab run (gate G-M7-LAB).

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
  `FsCommand`, `FsMessage`, `RescanReason`, `Parsed<T>`, functions `isRelPath(x)`, `parseFsCommand(x): Parsed<FsCommand>`,
  `parseFsMessage(x): Parsed<FsMessage>`. `attribution.ts` — `ATTRIBUTION_CONTRACT`, types `EpochMs`, `Sha256Hex`,
  `AttributionSource`, `SourceKind`, `Confidence`, `ChangeKind`, `AttributionV1`, `SOURCE_KINDS`, functions
  `sourceKey(s)`, `isAttributionSource(x)`, `isAttributionPath(x)`, `parseAttribution(x)`.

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
  if (x.confidence === 'window' && !(s.kind === 'agent-shell-window' || s.kind === 'agent-mcp')) return bad('window needs a shell or mcp source');
  if (x.confidence === 'none' && s.kind !== 'unknown' && s.kind !== 'cursor-tab') return bad('none needs unknown');
  if (s.kind === 'agent-shell-window' && x.confidence === 'exact') return bad('shell is never exact');
  if (!Array.isArray(x.candidates) || !x.candidates.every(isAttributionSource)) return bad('candidates');
  if (!Array.isArray(x.evidence) || !x.evidence.every((e) => typeof e === 'string' && HEX64.test(e))) return bad('evidence');
  if ((s.kind === 'agent-edit-tool' || s.kind === 'agent-shell-window' || s.kind === 'agent-mcp') && !x.evidence.includes(s.spoolEventId)) return bad('evidence lacks the source event');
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
Expected: `wrote 7 messages, 4 commands`; `testdata/contracts/fswatch/v1/messages.json` exists (the Swift tests in Task 7.1a read the same file).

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
 {"name":"revert-and-conflict","value":{"v":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FB1","worktree":"990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad","path":"src/app.ts","at":1700000006000,"change":"modified","contentSha256":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","blob":"aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d","source":{"kind":"unknown"},"confidence":"none","candidates":[],"evidence":[],"revertOf":{"snapshot":"01ARZ3NDEKTSV4RRFFQ69G5FA0","snapshotAt":1699999990000,"overwrote":{"kind":"agent-edit-tool","app":"claude","sessionId":"s-1","spoolEventId":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","tool":"Edit"}},"conflict":{"otherSources":[{"kind":"agent-edit-tool","app":"claude","sessionId":"s-1","spoolEventId":"ac24c7c0fd4ba4af35c1f4a6e2c06f472fb1eb2e9861dc549e91398d3e270d08","tool":"Edit"}],"windowMs":60000}}}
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
 {"name":"blob-not-hex40","error":"blob","patch":{"blob":"xyz"}}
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
  `FlagMap.flags(_:) -> Set<FSFlag>`, `FlagMap.rescan(_:) -> RescanReason?`, `Coalescer(worktree:root:)` with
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
    case batch(worktree: String, seq: Int, eventIdFrom: UInt64, eventIdTo: UInt64, at: Int, changes: [FSChange], coalesced: Int, part: Int, parts: Int)
    case mustRescan(worktree: String, seq: Int, path: String, reason: RescanReason, eventIdTo: UInt64?)
    case error(worktree: String?, code: String, message: String)
    case heartbeat(at: Int)
    case bye

    public var json: JSONValue {
        switch self {
        case let .hello(v, pid):
            return .object([("v", .int(1)), ("t", .string("hello")), ("helperVersion", .string(v)), ("pid", .int(pid))])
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

    public init(worktree: String, root: String) { self.worktree = worktree; self.root = root }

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
            if pending.count > FSWatchLimits.maxFlushPaths { overflowed = true; pending.removeAll() }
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
Expected: 12 tests pass (`encodesEveryGoldenMessageByteExactly`, `parsesEveryGoldenCommand`, `rejectsBadCommands`, `worktreeIdMatchesTheM2Rule`, `pathRules`, `flagMapping`, `coalescesRepeatedEventsIntoOneEntryWithMergedFlags`, `sortsByUtf8BytesAndSplitsIntoPartsWithTheirOwnSeq`, `moreThanTenThousandPathsBecomeOneOverflowRescan`, `streamConditionsBecomeRescansBeforeBatches`, `tooLongPathOverflowsTheFlush`, `everyBatchLineStaysUnderOneMiB`).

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
- Produces: `Watcher(flushMs:heartbeatMs:latency:now:emit:)` with `start()`, `handle(line:) -> Bool`, `shutdown()`,
  `Watcher.helperVersion = "0.7.0"`; the executable `swift/.build/debug/aihub-fswatch` (stdin commands, stdout
  messages, exit 0 on `shutdown` or EOF). Task 7.1c spawns it.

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

@Test(.timeLimit(.minutes(2))) func burstOfTenThousandChangesIsCoalescedWithoutACrash() throws {
    let root = tempRoot()
    let wid = worktreeIdOf(canonicalRoot: root)
    let h = try Helper()
    #expect(h.waitFor(5) { $0.contains { $0["t"] as? String == "hello" } })
    h.send("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":null}")
    usleep(500_000)   // let the stream start
    try FileManager.default.createDirectory(atPath: root + "/d", withIntermediateDirectories: true)
    for i in 0..<10_000 { FileManager.default.createFile(atPath: root + "/d/f\(i)", contents: Data("x".utf8)) }
    for i in 0..<1_000 { try Data("v\(i)".utf8).write(to: URL(fileURLWithPath: root + "/hot.txt")) }

    func reported(_ ms: [[String: Any]]) -> (paths: Set<String>, hot: Int, overflow: Bool) {
        var s = Set<String>(), hot = 0, overflow = false
        for m in ms {
            if m["t"] as? String == "must-rescan", m["path"] as? String == "" { overflow = true }
            for c in (m["changes"] as? [[String: Any]]) ?? [] {
                let p = c["path"] as! String; s.insert(p); if p == "hot.txt" { hot += 1 }
            }
        }
        return (s, hot, overflow)
    }
    let done = h.waitFor(60) { ms in let r = reported(ms); return r.overflow || ((0..<10_000).allSatisfy { r.paths.contains("d/f\($0)") } && r.hot > 0) }
    #expect(done)
    #expect(h.p.isRunning)
    let r = reported(h.messages)
    #expect(r.hot <= 10, "1 000 rewrites of one file are coalesced into a few batch entries, got \(r.hot)")
    // seq strictly increasing by 1 for this worktree
    let seqs = h.messages.filter { ($0["worktree"] as? String) == wid }.compactMap { $0["seq"] as? Int }
    #expect(seqs == Array(1...max(1, seqs.count)).prefix(seqs.count).map { $0 })
    #expect(h.badLines == 0)
    // no content, size or hash keys anywhere
    for m in h.messages { for c in (m["changes"] as? [[String: Any]]) ?? [] { #expect(Set(c.keys) == ["path", "flags"]) } }
    h.send("{\"v\":1,\"t\":\"shutdown\"}")
    #expect(h.waitFor(10) { $0.contains { $0["t"] as? String == "bye" } })
    h.p.waitUntilExit()
    #expect(h.p.terminationStatus == 0)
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
Expected: FAIL — the placeholder executable exits at once: `burstOfTenThousandChangesIsCoalescedWithoutACrash` records `Expectation failed: h.waitFor(5) {…hello…}`.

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
    private var streams: [String: (stream: FSEventStreamRef, box: Unmanaged<Box>)] = [:]
    private var coalescers: [String: Coalescer] = [:]
    private var timers: [DispatchSourceTimer] = []
    private var stopped = false
    private let flushMs: Int
    private let heartbeatMs: Int
    private let latency: CFTimeInterval

    final class Box { weak var watcher: Watcher?; let worktree: String; init(_ w: Watcher, _ wt: String) { watcher = w; worktree = wt } }

    public init(flushMs: Int = 500, heartbeatMs: Int = 10_000, latency: Double = 0.3,
                now: @escaping @Sendable () -> Int = { Int(Date().timeIntervalSince1970 * 1000) },
                emit: @escaping @Sendable ([UInt8]) -> Void) {
        self.flushMs = flushMs; self.heartbeatMs = heartbeatMs; self.latency = latency; self.now = now; self.emit = emit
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
        let c = Coalescer(worktree: worktree, root: canonical)
        coalescers[worktree] = c
        let box = Unmanaged.passRetained(Box(self, worktree))
        var ctx = FSEventStreamContext(version: 0, info: box.toOpaque(), retain: nil, release: nil, copyDescription: nil)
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
            box.release(); coalescers[worktree] = nil
            send(.error(worktree: worktree, code: "stream-failed", message: "FSEventStreamCreate failed")); return
        }
        FSEventStreamSetDispatchQueue(stream, queue)
        guard FSEventStreamStart(stream) else {
            FSEventStreamInvalidate(stream); FSEventStreamRelease(stream); box.release(); coalescers[worktree] = nil
            send(.error(worktree: worktree, code: "stream-failed", message: "FSEventStreamStart failed")); return
        }
        streams[worktree] = (stream, box)
    }

    private func unwatch(_ worktree: String, flush: Bool) {
        if let s = streams.removeValue(forKey: worktree) {
            // No FSEventStreamFlushSync here: it waits for callbacks on `queue`, the queue we are running on (deadlock).
            // Events not yet delivered are replayed after a restart through `sinceEventId` = the last `eventIdTo`.
            FSEventStreamStop(s.stream); FSEventStreamInvalidate(s.stream); FSEventStreamRelease(s.stream)
            s.box.release()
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

setvbuf(stdout, nil, _IOFBF, 1 << 16)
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
Expected: all tests pass: the M2 suites plus 15 `AIHubFSWatchCoreTests` (scratch: 15/15, the 10 000-file burst test ≈ 2–15 s; the burst may legitimately end in one `overflow` rescan, which the test accepts).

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
  `counters {badLines, seqGaps, restarts, uncleanExits}`; types `BatchMessage`, `ClientRescanReason`
  (`RescanReason | 'seq-gap' | 'no-resume-point' | 'too-long'`), `FsWatchHandlers {onBatch, onRescan, onError?, log?}`,
  `FsWatchOptions {spawn, silenceMs?, backoffMs?, guardLimit?, guardWindowMs?, now?}`. A handler that throws keeps the
  resume point where it was.

- [ ] **Step 1: Write the fake helper and the failing tests**

`packages/daemon/test/fswatch/fake-helper.ts` (complete file):

```ts
// packages/daemon/test/fswatch/fake-helper.ts — scripted stand-in for aihub-fswatch (SCENARIO env var).
// echo:   on each watch → batch seq 1, garbage line, batch seq 3 (gap), must-rescan seq 4; on shutdown → bye, exit 0
// crash:  hello, then exit 1
// silent: hello, then nothing (until killed)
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
    if (c.t === 'watch') {
      const w = c.worktree;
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
import type { BatchMessage, ClientRescanReason } from '../../src/fswatch/client.ts';

const FAKE = new URL('./fake-helper.ts', import.meta.url).pathname;
const REAL = new URL('../../../../swift/.build/debug/aihub-fswatch', import.meta.url).pathname;
const W = 'a'.repeat(64);
const until = async (f: () => boolean, ms = 5_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return f(); };

function rec() {
  const batches: BatchMessage[] = [], rescans: [string, string, ClientRescanReason][] = [], errors: string[] = [];
  return { batches, rescans, errors, handlers: {
    onBatch: (m: BatchMessage) => { batches.push(m); },
    onRescan: (w: string, p: string, r: ClientRescanReason) => { rescans.push([w, p, r]); },
    onError: (m: { message: string }) => { errors.push(m.message); },
  } };
}
const fake = (scenario: string) => () => spawn(process.execPath, [FAKE], { env: { ...process.env, SCENARIO: scenario }, stdio: ['pipe', 'pipe', 'inherit'] });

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
  // every restart without a resume point asks for a rescan
  assert.ok(r.rescans.filter((x) => x[2] === 'no-resume-point').length >= 4);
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
    assert.equal(r.rescans.filter((x) => x[2] === 'no-resume-point').length, 0);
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
import type { ChildProcess } from 'node:child_process';
import { decodeFrame, encodeFrame } from '../../../core/src/frame.ts';
import { MAX_LINE_BYTES, parseFsMessage } from '../../../core/src/contracts/fswatch.ts';
import type { FsCommand, FsMessage } from '../../../core/src/contracts/fswatch.ts';

export type BatchMessage = Extract<FsMessage, { t: 'batch' }>;
export type ClientRescanReason = Extract<FsMessage, { t: 'must-rescan' }>['reason'] | 'seq-gap' | 'no-resume-point' | 'too-long';
export interface FsWatchHandlers {
  onBatch(m: BatchMessage): Promise<void> | void;
  onRescan(worktree: string, path: string, reason: ClientRescanReason): Promise<void> | void;
  onError?(m: Extract<FsMessage, { t: 'error' }>): void;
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
      if (restart && s.lastEventId === null) this.enqueue(() => this.h.onRescan(w, '', 'no-resume-point'));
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
    const w = this.watches.get(m.worktree);
    if (!w) return;                                        // an unwatched worktree's late message
    if (m.seq !== w.seq + 1) {
      this.counters.seqGaps++;
      this.enqueue(() => this.h.onRescan(m.worktree, '', 'seq-gap'));
    }
    w.seq = m.seq;
    if (m.t === 'batch') {
      this.enqueue(async () => { await this.h.onBatch(m); if (this.watches.get(m.worktree) === w) w.lastEventId = m.eventIdTo; });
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
Expected: `ℹ pass 5` with the helper built (`ℹ pass 4`, `ℹ skipped 1` without it), `ℹ fail 0`. Scratch: 5/5 three runs in a row.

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
- Produces: `SpoolEventView`, `ToolClass`, `BaseToolClassifier`, `classifyTool(base, app, tool)`, `ToolCall`,
  `WINDOW {slackMs: 2000, openEditMs: 30000, openShellMs: 600000}`, `buildToolCalls(events, base): ToolCall[]`;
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

/** Mirror of the m6-snapshots.md §7 table (draft v1) for tests; production binds M6's function. */
export const m6ToolClass: BaseToolClassifier = (_app, tool) =>
  ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'edit_file', 'write', 'search_replace'].includes(tool) ? 'edit'
  : ['Bash', 'shell', 'local_shell', 'exec_command', 'run_terminal_cmd'].includes(tool) ? 'shell' : 'none';

let seq = 0;
export function ev(p: { app?: App; session?: string; event: 'PreToolUse' | 'PostToolUse'; tool: string; at: number;
  paths?: string[]; decision?: 'allow' | 'deny'; worktree?: string; flags?: string[] }): SpoolEventView {
  const app = p.app ?? 'claude', sessionId = p.session ?? 's-1';
  return { id: eventId(app, sessionId, p.event, { recordId: `t${++seq}` }) as EventId, at: p.at, app, session: { sessionId },
    event: p.event, worktree: p.worktree ?? W, tool: p.tool, decision: p.decision ?? 'allow', paths: p.paths ?? [], flags: p.flags ?? [] };
}
/** A Pre/Post pair. */
export function call(p: { app?: App; session?: string; tool: string; pre: number; post: number | null; paths?: string[]; decision?: 'allow' | 'deny'; worktree?: string }): SpoolEventView[] {
  const pre = ev({ ...p, event: 'PreToolUse', at: p.pre });
  return p.post === null ? [pre] : [pre, ev({ ...p, event: 'PostToolUse', at: p.post, paths: [] })];
}
```

`packages/daemon/test/attribution/engine.test.ts` (complete file):

```ts
// packages/daemon/test/attribution/engine.test.ts — M7 Task 7.2: pairing, windows, the three match rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildToolCalls, WINDOW } from '../../src/attribution/tool-calls.ts';
import { matchChange } from '../../src/attribution/engine.ts';
import { W, call, ev, m6ToolClass } from './helpers.ts';

const F = '/Users/fake/dev/lab-repo/src/app.ts';
const ch = (at: number, absPath = F, secretRef: string | null = null) => ({ worktree: W, at, absPath, secretRef, restoreSnapshot: null });

test('FIFO pairing per (app, session, tool); denied and read-only calls are not candidates', () => {
  const evs = [...call({ tool: 'Edit', pre: 100, post: 200, paths: [F] }), ...call({ tool: 'Read', pre: 300, post: 310, paths: [F] }),
    ...call({ tool: 'Bash', pre: 400, post: null, decision: 'deny' })];
  const calls = buildToolCalls(evs, m6ToolClass);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].from, 100 - WINDOW.slackMs);
  assert.equal(calls[0].to, 200 + WINDOW.slackMs);
  const two = buildToolCalls([ev({ event: 'PreToolUse', tool: 'Bash', at: 1 }), ev({ event: 'PreToolUse', tool: 'Bash', at: 2 }),
    ev({ event: 'PostToolUse', tool: 'Bash', at: 3 })], m6ToolClass);
  assert.deepEqual(two.map((c) => c.post?.at ?? null), [3, null]);
  assert.equal(two[1].to, 2 + WINDOW.openShellMs);
});

test('rule 1: an edit tool naming the path is exact; the newest wins, others are candidates', () => {
  const evs = [...call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F] }),
    ...call({ app: 'codex', session: 'c-1', tool: 'apply_patch', pre: 1_050, post: 1_150, paths: [F] })];
  const m = matchChange(ch(1_120), buildToolCalls(evs, m6ToolClass));
  assert.equal(m.confidence, 'exact');
  assert.deepEqual(m.source, { kind: 'agent-edit-tool', app: 'codex', sessionId: 'c-1', spoolEventId: evs[2].id, tool: 'apply_patch' });
  assert.equal(m.candidates.length, 1);
  assert.deepEqual(m.evidence, [evs[2].id, evs[3].id]);
});

test('rule 1 matches a secret path by its secret: token only', () => {
  const tok = 'secret:' + 'b'.repeat(64);
  const evs = call({ tool: 'Write', pre: 10, post: 20, paths: [tok] });
  assert.equal(matchChange(ch(15, '/x/.env', tok), buildToolCalls(evs, m6ToolClass)).confidence, 'exact');
  assert.equal(matchChange(ch(15, '/x/.env', null), buildToolCalls(evs, m6ToolClass)).confidence, 'none');
});

test('an edit outside its window or for another path is not exact', () => {
  const evs = call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F] });
  assert.equal(matchChange(ch(1_100 + WINDOW.slackMs + 1), buildToolCalls(evs, m6ToolClass)).confidence, 'none');
  assert.equal(matchChange(ch(1_050, '/other'), buildToolCalls(evs, m6ToolClass)).confidence, 'none');
  const open = call({ tool: 'Edit', pre: 1_000, post: null, paths: [F] });
  assert.equal(matchChange(ch(1_000 + WINDOW.openEditMs), buildToolCalls(open, m6ToolClass)).confidence, 'exact');
  assert.equal(matchChange(ch(1_000 + WINDOW.openEditMs + 1), buildToolCalls(open, m6ToolClass)).confidence, 'none');
});

test('rule 2: exactly one shell or MCP window gives window confidence, never exact', () => {
  const sh = call({ tool: 'Bash', pre: 1_000, post: 5_000, paths: [F] });
  const m = matchChange(ch(3_000), buildToolCalls(sh, m6ToolClass));
  assert.equal(m.confidence, 'window');
  assert.equal(m.source.kind, 'agent-shell-window');
  const mcp = call({ tool: 'mcp__fs__write_file', pre: 1_000, post: 5_000 });
  assert.equal(matchChange(ch(3_000), buildToolCalls(mcp, m6ToolClass)).source.kind, 'agent-mcp');
});

test('rule 3: two overlapping windows → unknown with both as candidates; nothing → unknown, never the user', () => {
  const evs = [...call({ tool: 'Bash', pre: 1_000, post: 5_000 }), ...call({ app: 'codex', session: 'c-1', tool: 'exec_command', pre: 2_000, post: 6_000 })];
  const m = matchChange(ch(3_000), buildToolCalls(evs, m6ToolClass));
  assert.deepEqual(m.source, { kind: 'unknown' });
  assert.equal(m.confidence, 'none');
  assert.equal(m.candidates.length, 2);
  assert.deepEqual(matchChange(ch(99_999_999), []), { source: { kind: 'unknown' }, confidence: 'none', candidates: [], evidence: [] });
});

test('an exact edit beats a concurrent shell window; another worktree never matches', () => {
  const evs = [...call({ tool: 'Bash', pre: 1_000, post: 5_000 }), ...call({ tool: 'Edit', pre: 2_000, post: 2_100, paths: [F] })];
  assert.equal(matchChange(ch(2_050), buildToolCalls(evs, m6ToolClass)).confidence, 'exact');
  const other = [ev({ event: 'PreToolUse', tool: 'Edit', at: 10, paths: [F], worktree: 'f'.repeat(64) })];
  assert.equal(matchChange(ch(10), buildToolCalls(other, m6ToolClass)).confidence, 'none');
});

test('a pending hub restore is attributed to the restore', () => {
  const m = matchChange({ ...ch(1), restoreSnapshot: '01ARZ3NDEKTSV4RRFFQ69G5FA0' }, []);
  assert.deepEqual(m, { source: { kind: 'hub-restore', snapshot: '01ARZ3NDEKTSV4RRFFQ69G5FA0' }, confidence: 'exact', candidates: [], evidence: [] });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/attribution/engine.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../../src/attribution/tool-calls.ts`.

- [ ] **Step 3: Write the engine**

`packages/daemon/src/attribution/tool-calls.ts` (complete file):

```ts
// packages/daemon/src/attribution/tool-calls.ts — pair spool PreToolUse/PostToolUse events into tool calls with a
// time window (contract m7-attribution.md §2.1). Pure. The spool has no tool_use_id (M7-Q1), so pairing is FIFO per
// (app, sessionId, tool): a Pre is closed by the first later Post of the same key.
import type { App, EventId } from '../../../core/src/types.ts';

/** The spool fields attribution reads (m2-formats §1). Rows come from M3's `events` table `payload`. */
export interface SpoolEventView {
  id: EventId; at: number; app: App; session: { sessionId: string };
  event: string; worktree: string | null; tool: string | null;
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
  from: number; to: number;            // window, inclusive, epoch ms
  paths: string[];                     // spool paths of the Pre event (absolute or 'secret:<sha256>')
}

export const WINDOW = Object.freeze({ slackMs: 2_000, openEditMs: 30_000, openShellMs: 600_000 });

const PRE = new Set(['PreToolUse', 'preToolUse']);
const POST = new Set(['PostToolUse', 'postToolUse']);

export function buildToolCalls(events: readonly SpoolEventView[], base: BaseToolClassifier): ToolCall[] {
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
        pre: e, post: null, from: e.at - WINDOW.slackMs, to: e.at + openMs, paths: e.paths };
      calls.push(c);
      const q = open.get(key) ?? []; q.push(c); open.set(key, q);
    } else if (POST.has(e.event)) {
      const q = open.get(key);
      const c = q?.shift();
      if (c) { c.post = e; c.to = Math.max(c.pre.at, e.at) + WINDOW.slackMs; }
    }
  }
  return calls;
}
```

`packages/daemon/src/attribution/engine.ts` (complete file):

```ts
// packages/daemon/src/attribution/engine.ts — match one observed change to tool calls (contract m7-attribution.md
// §2.1). Pure; first rule that matches wins; never guesses between candidates; never attributes to the user.
import type { AttributionSource, Confidence } from '../../../core/src/contracts/attribution.ts';
import type { EventId } from '../../../core/src/types.ts';
import type { ToolCall } from './tool-calls.ts';

export interface ObservedChange {
  worktree: string;
  at: number;
  absPath: string;            // canonical absolute path of the changed file
  secretRef: string | null;   // 'secret:<sha256 of absPath>' when the path matches a secret pattern
  restoreSnapshot: string | null;   // set when the change happened inside a pending hub restore of this path
}
export interface Match { source: AttributionSource; confidence: Confidence; candidates: AttributionSource[]; evidence: EventId[] }

function sourceOf(c: ToolCall): AttributionSource {
  const base = { app: c.app, sessionId: c.sessionId, spoolEventId: c.pre.id, tool: c.tool };
  if (c.cls === 'edit') return { kind: 'agent-edit-tool', ...base };
  if (c.cls === 'mcp') return { kind: 'agent-mcp', ...base };
  return { kind: 'agent-shell-window', ...base };
}
const evidenceOf = (c: ToolCall): EventId[] => (c.post ? [c.pre.id, c.post.id] : [c.pre.id]);

export function matchChange(ch: ObservedChange, calls: readonly ToolCall[]): Match {
  if (ch.restoreSnapshot !== null) {
    return { source: { kind: 'hub-restore', snapshot: ch.restoreSnapshot as never }, confidence: 'exact', candidates: [], evidence: [] };
  }
  const inWindow = calls.filter((c) => c.worktree === ch.worktree && c.from <= ch.at && ch.at <= c.to);
  const names = (c: ToolCall) => c.paths.includes(ch.absPath) || (ch.secretRef !== null && c.paths.includes(ch.secretRef));
  const exact = inWindow.filter((c) => c.cls === 'edit' && names(c)).sort((a, b) => b.pre.at - a.pre.at);
  if (exact.length > 0) {
    const [win, ...rest] = exact;
    return { source: sourceOf(win), confidence: 'exact', candidates: rest.map(sourceOf), evidence: evidenceOf(win) };
  }
  const windows = inWindow.filter((c) => c.cls === 'shell' || c.cls === 'mcp');
  if (windows.length === 1) return { source: sourceOf(windows[0]), confidence: 'window', candidates: [], evidence: evidenceOf(windows[0]) };
  return { source: { kind: 'unknown' }, confidence: 'none', candidates: windows.map(sourceOf), evidence: [] };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/attribution/engine.test.ts`
Expected: `ℹ pass 8`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/attribution/tool-calls.ts packages/daemon/src/attribution/engine.ts packages/daemon/test/attribution/helpers.ts packages/daemon/test/attribution/engine.test.ts
git commit -m "feat(daemon): attribution engine — exact edit matches, shell/MCP windows, never guess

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

test('an agent reverting its own change is not an alert', () => {
  assert.equal(detectRevert({ at: 30, blob: A, source: claude }, [snap(10, A), att(20, B, claude)]), null);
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
// A change is a revert when its content (git blob id) equals an older version V of the path, a later version W has
// a different blob, and W's source differs from the current change's source (or either is unknown).
import type { AttributionSource } from '../../../core/src/contracts/attribution.ts';
import { sourceKey } from '../../../core/src/contracts/attribution.ts';

/** One known version of a path: from an M6 snapshot (`snapshot` set) or a previous attribution (`snapshot` null). */
export interface PathVersion { at: number; blob: string | null; snapshot: string | null; snapshotAt: number | null; source: AttributionSource | null }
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
    if (!w || w.source === null) continue;
    const distinct = sourceKey(w.source) !== sourceKey(current.source) || w.source.kind === 'unknown' || current.source.kind === 'unknown';
    if (distinct) return { snapshot: v.snapshot, snapshotAt: v.snapshotAt, overwrote: w.source };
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
- Create: `packages/daemon/src/attribution/processor.ts`
- Create: `packages/daemon/src/attribution/watcher-service.ts`
- Modify: `packages/daemon/src/schema.ts`
- Test: `packages/daemon/test/attribution/processor.test.ts`
- Test: `packages/daemon/test/attribution/watcher-service.test.ts`

**Interfaces:**
- Consumes: M3 `db.ts` (`openDb`, `tx`), `schema.ts` (`MIGRATIONS`); Tasks 7.0–7.4; `fake-helper.ts` (Task 7.1c).
- Produces: `ATTRIBUTION_MIGRATION_SQL`; `AttributionStore(db)` with `insert(a)`, `history(worktree, path, since)`,
  `since(worktree, at, limit?)`, `alerts(at, limit?)`, `getState(worktree)`, `putState(s)`, type `FsWatchState`;
  `gitBlobId(buf)`, `fileState(abs, {maxBytes, secret}): FileState`; `gitIgnored(root, relPaths, git?)`;
  `ProcessorPorts {spoolEvents, toolClass, ignored, isSecret, snapshotVersions, pendingRestore, notifyFsChange}`,
  `AttributionProcessor(store, ports, opts).handleBatch(worktree, root, at, changes): Promise<BatchResult>`;
  `WatcherService(deps, clientOpts)` with `watch`, `start`, `stop`, `afterReadOnly`, `client`, `counters`.
  M9 reads `AttributionStore.since`; M10 `timeline`/`explain_change` read `since`/`history`; M13 reads `alerts`.

- [ ] **Step 1: Write the failing tests**

`packages/daemon/test/attribution/processor.test.ts` (complete file):

```ts
// packages/daemon/test/attribution/processor.test.ts — M7 Tasks 7.2–7.4 end to end on a temp git repo + temp DB:
// filtering, hashing, persistence, seeded undos (100 % detected) and seeded races (100 % reported).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { AttributionStore } from '../../src/attribution/store.ts';
import { AttributionProcessor } from '../../src/attribution/processor.ts';
import type { ProcessorPorts } from '../../src/attribution/processor.ts';
import { gitBlobId } from '../../src/attribution/hash.ts';
import { gitIgnored } from '../../src/attribution/git-ignore.ts';
import type { PathVersion } from '../../src/attribution/revert.ts';
import type { SpoolEventView } from '../../src/attribution/tool-calls.ts';
import type { FsChange } from '../../../core/src/contracts/fswatch.ts';
import { parseAttribution } from '../../../core/src/contracts/attribution.ts';
import type { WorktreeId } from '../../../core/src/types.ts';
import { call as callIn, m6ToolClass } from './helpers.ts';

function lab() {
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
    toolClass: m6ToolClass,
    ignored: (r, p) => gitIgnored(r, p),
    isSecret: (abs) => /(^|\/)\.env[^/]*$/.test(abs),
    snapshotVersions: (_w, p) => snaps.get(p) ?? [],
    pendingRestore: () => null,
    notifyFsChange: (r) => { notified.push(r); },
  };
  let n = 0;
  const proc = new AttributionProcessor(store, ports, { maxHashBytes: 1024, newId: (at) => {
    const t = at.toString(32).toUpperCase().padStart(10, '0').replace(/[ILOU]/g, 'Z');
    return (t + String(++n).padStart(16, '0')) as never; } });
  const write = (rel: string, s: string) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), s); };
  const call = (p: Parameters<typeof callIn>[0]) => callIn({ ...p, worktree: wid });
  const mod = (path: string): FsChange => ({ path, flags: ['modified', 'is-file'] });
  return { base, root, wid, db, store, spool, snaps, notified, proc, write, mod, call,
    cleanup: () => { db.close(); rmSync(base, { recursive: true, force: true }); } };
}

test('agent edit is exact; ignored, directories and git-meta are not attributed; rows persist and validate', async () => {
  const L = lab();
  try {
    L.write('src/app.ts', 'v1');
    L.write('node_modules/x/i.js', 'dep');
    L.write('debug.log', 'log');
    mkdirSync(join(L.root, 'emptydir'));
    L.spool.push(...L.call({ tool: 'Edit', pre: 1_000, post: 1_200, paths: [join(L.root, 'src/app.ts')] }));
    const r = await L.proc.handleBatch(L.wid, L.root, 1_300, [
      { path: '.git/HEAD', flags: ['modified', 'is-file', 'git-meta'] }, L.mod('debug.log'), { path: 'emptydir', flags: ['created', 'is-dir'] },
      L.mod('node_modules/x/i.js'), { path: 'src/app.ts', flags: ['created', 'modified', 'is-file'] }]);
    assert.deepEqual(r.gitMeta, ['.git/HEAD']);
    assert.equal(r.ignored, 2);
    assert.equal(r.skipped, 1);
    assert.equal(r.attributions.length, 1);
    const a = r.attributions[0];
    assert.equal(a.confidence, 'exact');
    assert.equal(a.change, 'created');
    assert.equal(a.blob, gitBlobId(Buffer.from('v1')));
    assert.equal(a.contentSha256, createHash('sha256').update('v1').digest('hex'));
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
    assert.equal(JSON.stringify(L.store.since(L.wid, 0)).includes('.env'), false);
    assert.equal(big.contentSha256, null);
    assert.equal(gone.change, 'removed');
    assert.equal(gone.blob, null);
  } finally { L.cleanup(); }
});

test('seeded undos: 4 scenarios (editor undo, Claude rewind, Codex undo, revert to an older snapshot) → 4/4 detected', async () => {
  const L = lab();
  try {
    const f = join(L.root, 'src/a.ts');
    let t = 10_000, detected = 0;
    const scenarios: (() => void)[] = [
      () => {},                                                                    // editor undo: no tool event
      () => {},                                                                    // Claude rewind: no tool event either
      () => L.spool.push(...L.call({ app: 'codex', session: 'c-1', tool: 'exec_command', pre: t + 100_000 - 500, post: t + 100_000 + 500 })),
      () => {},
    ];
    for (const [i, extra] of scenarios.entries()) {
      L.write('src/a.ts', `orig-${i}`);
      L.snaps.set('src/a.ts', [...(L.snaps.get('src/a.ts') ?? []), { at: t, blob: gitBlobId(Buffer.from(`orig-${i}`)), snapshot: `01ARZ3NDEKTSV4RRFFQ69G5F${String(i).padStart(2, '0')}`, snapshotAt: t, source: null }]);
      L.spool.push(...L.call({ tool: 'Edit', pre: t + 50_000, post: t + 50_100, paths: [f] }));
      L.write('src/a.ts', `agent-${i}`);
      await L.proc.handleBatch(L.wid, L.root, t + 50_200, [L.mod('src/a.ts')]);
      extra();
      L.write('src/a.ts', `orig-${i}`);
      const r = await L.proc.handleBatch(L.wid, L.root, t + 100_000, [L.mod('src/a.ts')]);
      if (r.attributions[0].revertOf?.overwrote.kind === 'agent-edit-tool') detected++;
      t += 1_000_000;
    }
    assert.equal(detected, 4);
  } finally { L.cleanup(); }
});

test('seeded races: 20 races of two sources on one file inside 60 s → 20/20 conflict reports, no false report outside', async () => {
  const L = lab();
  try {
    let reports = 0, t = 1_000_000;
    for (let i = 0; i < 20; i++) {
      const rel = `race/f${i}.ts`, abs = join(L.root, rel);
      L.write(rel, `a${i}`);
      L.spool.push(...L.call({ tool: 'Edit', pre: t, post: t + 100, paths: [abs] }));
      await L.proc.handleBatch(L.wid, L.root, t + 200, [L.mod(rel)]);
      L.write(rel, `b${i}`);
      if (i % 2 === 0) L.spool.push(...L.call({ app: 'codex', session: 'c-2', tool: 'apply_patch', pre: t + 5_000, post: t + 5_100, paths: [abs] }));
      const r = await L.proc.handleBatch(L.wid, L.root, t + 5_200, [L.mod(rel)]);   // odd: unknown writer (user/editor)
      if (r.attributions[0].conflict) reports++;
      t += 1_000_000;
    }
    assert.equal(reports, 20);
    L.write('calm.ts', '1');
    L.spool.push(...L.call({ tool: 'Edit', pre: t, post: t + 1, paths: [join(L.root, 'calm.ts')] }));
    await L.proc.handleBatch(L.wid, L.root, t + 10, [L.mod('calm.ts')]);
    L.write('calm.ts', '2');
    const late = await L.proc.handleBatch(L.wid, L.root, t + 120_000, [L.mod('calm.ts')]);
    assert.equal(late.attributions[0].conflict, null);
    assert.equal(L.store.alerts(0).length, 20);
  } finally { L.cleanup(); }
});

test('fswatch resume state round-trips', () => {
  const L = lab();
  try {
    assert.equal(L.store.getState(L.wid), null);
    const s = { worktree: L.wid, root: L.root, lastEventId: '18446744073709551615', lastSeq: 7, rescanNeeded: true, updatedAt: 5 };
    L.store.putState(s);
    L.store.putState({ ...s, lastSeq: 8 });
    assert.deepEqual(L.store.getState(L.wid), { ...s, lastSeq: 8 });
  } finally { L.cleanup(); }
});

test('gitIgnored: tracked files that match an ignore pattern are not ignored; no paths → no git call', async () => {
  const L = lab();
  try {
    L.write('keep.log', 'tracked');
    execFileSync('git', ['-C', L.root, 'add', '-f', 'keep.log']);
    assert.deepEqual([...(await gitIgnored(L.root, ['keep.log', 'other.log', 'src/a.ts']))], ['other.log']);
    assert.deepEqual([...(await gitIgnored('/nonexistent', []))], []);
  } finally { L.cleanup(); }
});
```

`packages/daemon/test/attribution/watcher-service.test.ts` (complete file):

```ts
// packages/daemon/test/attribution/watcher-service.test.ts — M7 Task 7.5: client → processor wiring, resume state,
// rescans mark the worktree, read-only disk mode pauses without advancing the resume point.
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
import type { FsChange } from '../../../core/src/contracts/fswatch.ts';

const FAKE = new URL('../fswatch/fake-helper.ts', import.meta.url).pathname;
const W = 'b'.repeat(64) as never;
const until = async (f: () => boolean, ms = 5_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return f(); };

function setup(readOnlyAtStart: boolean) {
  let readOnly = readOnlyAtStart;
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m7svc-')));
  const db = openDb(join(base, 'aihub.sqlite'));
  const store = new AttributionStore(db);
  const seen: FsChange[][] = [];
  const processor = { handleBatch: async (_w: string, _r: string, _at: number, c: FsChange[]) => { seen.push(c); return { attributions: [], gitMeta: [], ignored: 0, skipped: 0 }; } } as unknown as AttributionProcessor;
  const notified: string[] = [];
  const svc = new WatcherService({ store, processor, notifyFsChange: (r) => notified.push(r), readOnly: () => readOnly, now: () => 42 },
    { spawn: () => spawn(process.execPath, [FAKE], { env: { ...process.env, SCENARIO: 'echo' }, stdio: ['pipe', 'pipe', 'inherit'] }) });
  return { base, db, store, seen, notified, svc, leaveReadOnly: () => { readOnly = false; svc.afterReadOnly(); }, done: async () => { await svc.stop(); db.close(); rmSync(base, { recursive: true, force: true }); } };
}

test('batches reach the processor, the resume point is stored, a seq gap and an overflow mark the worktree for rescan', async () => {
  const t = setup(false);
  try {
    t.svc.watch(W, '/lab/repo');
    assert.equal(t.store.getState(W)?.rescanNeeded, true);   // first watch: no resume point → initial scan needed
    t.svc.start();
    assert.ok(await until(() => t.svc.counters.rescans === 2));
    await t.svc.client.idle();
    assert.deepEqual(t.seen.map((c) => c.map((x) => x.path)), [['a.txt'], ['b.txt']]);
    const s = t.store.getState(W)!;
    assert.equal(s.lastEventId, '13');
    assert.equal(s.lastSeq, 3);
    assert.equal(s.rescanNeeded, true);
    assert.deepEqual(t.notified, ['/lab/repo', '/lab/repo']);
  } finally { await t.done(); }
});

test('read-only disk mode: nothing processed or written, resume point kept; leaving it persists the gap', async () => {
  const t = setup(true);
  try {
    t.svc.watch(W, '/lab/repo');
    t.store.putState({ ...t.store.getState(W)!, rescanNeeded: false });
    t.svc.start();
    assert.ok(await until(() => t.svc.counters.pausedBatches === 2 && t.svc.counters.rescans === 2));
    await t.svc.client.idle();
    assert.equal(t.seen.length, 0);
    assert.equal(t.store.getState(W)?.rescanNeeded, false);
    assert.equal(t.svc.client.resumePoint(W), null);
    t.leaveReadOnly();
    assert.equal(t.store.getState(W)?.rescanNeeded, true);
    assert.deepEqual(t.notified, ['/lab/repo']);
  } finally { await t.done(); }
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/daemon/test/attribution/processor.test.ts packages/daemon/test/attribution/watcher-service.test.ts`
Expected: FAIL — `ERR_MODULE_NOT_FOUND` for `../../src/attribution/store.ts`.

- [ ] **Step 3: Write the migration and register it**

`packages/daemon/src/attribution/schema.ts` (complete file):

```ts
// packages/daemon/src/attribution/schema.ts — M7 migration SQL (contract m7-attribution.md §4). Appended to
// MIGRATIONS in packages/daemon/src/schema.ts with the next free version number (after M6's).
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
M3's frozen v1 golden (`test/fixtures/schema-v1.sql`) is unaffected: it covers migration 1 only.

- [ ] **Step 4: Write store, hashing, gitignore filter, processor and service**

`packages/daemon/src/attribution/store.ts` (complete file):

```ts
// packages/daemon/src/attribution/store.ts — persistence of attributions and helper resume state (contract
// m7-attribution.md §4). Rows are immutable; `body` holds the full AttributionV1, the other columns index it.
import type { DatabaseSync } from 'node:sqlite';
import { parseAttribution } from '../../../core/src/contracts/attribution.ts';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';

export interface FsWatchState { worktree: string; root: string; lastEventId: string | null; lastSeq: number; rescanNeeded: boolean; updatedAt: number }

export class AttributionStore {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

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

  /** Attributions of one path at or after `since`, oldest first (revert + conflict inputs). */
  history(worktree: string, path: string, since: number): AttributionV1[] {
    return this.rows('SELECT body FROM attributions WHERE worktree = ? AND path = ? AND at >= ? ORDER BY at, id', worktree, path, since);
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
      { worktree: string; root: string; last_event_id: string | null; last_seq: number; rescan_needed: number; updated_at: number } | undefined;
    return r ? { worktree: r.worktree, root: r.root, lastEventId: r.last_event_id, lastSeq: r.last_seq, rescanNeeded: r.rescan_needed === 1, updatedAt: r.updated_at } : null;
  }

  putState(s: FsWatchState): void {
    this.db.prepare(`INSERT INTO fswatch_state (worktree, root, last_event_id, last_seq, rescan_needed, updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT (worktree) DO UPDATE SET root = excluded.root, last_event_id = excluded.last_event_id, last_seq = excluded.last_seq,
      rescan_needed = excluded.rescan_needed, updated_at = excluded.updated_at`).run(
      s.worktree, s.root, s.lastEventId, s.lastSeq, s.rescanNeeded ? 1 : 0, s.updatedAt);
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

`packages/daemon/src/attribution/processor.ts` (complete file):

```ts
// packages/daemon/src/attribution/processor.ts — turn one helper batch into AttributionV1 rows (contract
// m7-attribution.md §2–§4): drop gitignored paths and directories, collect git-meta paths for M9, hash files
// (never secret-pattern files), match against spool tool calls, detect reverts and conflicts, persist.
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
  /** Spool events of this worktree with `at` in [from, to] (M3 `events` table). */
  spoolEvents(worktree: string, from: number, to: number): SpoolEventView[];
  /** M6 tool → class table (edit / shell / none). */
  toolClass: BaseToolClassifier;
  /** Subset of worktree-relative paths that git ignores (`git check-ignore`). */
  ignored(root: string, relPaths: string[]): Promise<Set<string>>;
  /** M2/M5 secret-pattern matcher on a canonical absolute path. */
  isSecret(absPath: string): boolean;
  /** M6: versions of a path in snapshots (blob ids from the snapshot trees), oldest first. */
  snapshotVersions(worktree: string, relPath: string): PathVersion[];
  /** M6: the snapshot id if a hub restore of this path is in progress, else null. */
  pendingRestore(worktree: string, relPath: string): string | null;
  /** M6 `notifyFsChange(worktreePath)` (fsevents-debounce trigger). */
  notifyFsChange(root: string): void;
}
export interface ProcessorOptions { maxHashBytes: number; conflictWindowMs?: number; historyMs?: number; newId?: (at: number) => Ulid }
export interface BatchResult { attributions: AttributionV1[]; gitMeta: string[]; ignored: number; skipped: number }

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export class AttributionProcessor {
  private readonly store: AttributionStore;
  private readonly ports: ProcessorPorts;
  private readonly opts: ProcessorOptions;
  constructor(store: AttributionStore, ports: ProcessorPorts, opts: ProcessorOptions) { this.store = store; this.ports = ports; this.opts = opts; }

  async handleBatch(worktree: WorktreeId, root: string, at: number, changes: readonly FsChange[]): Promise<BatchResult> {
    const gitMeta = changes.filter((c) => c.flags.includes('git-meta')).map((c) => c.path);
    const work = changes.filter((c) => !c.flags.includes('git-meta'));
    const ign = work.length > 0 ? await this.ports.ignored(root, work.map((c) => c.path)) : new Set<string>();
    if (work.length > 0) this.ports.notifyFsChange(root);
    const calls = buildToolCalls(this.ports.spoolEvents(worktree, at - WINDOW.openShellMs - WINDOW.slackMs, at + WINDOW.slackMs), this.ports.toolClass);
    const out: AttributionV1[] = [];
    let skipped = 0;
    for (const c of work) {
      if (ign.has(c.path)) continue;
      const abs = join(root, c.path);
      const secret = this.ports.isSecret(abs);
      const st = fileState(abs, { maxBytes: this.opts.maxHashBytes, secret });
      if (st.kind === 'dir' || (st.kind !== 'missing' && c.flags.includes('is-dir'))) { skipped++; continue; }
      const change: ChangeKind = st.kind === 'missing' ? 'removed'
        : c.flags.includes('renamed') ? 'renamed' : c.flags.includes('created') ? 'created' : 'modified';
      const path = secret ? `secret:${sha256(abs)}` : c.path;
      const hashes = st.kind === 'file' && !secret ? { sha: st.sha256, blob: st.blob } : { sha: null, blob: null };
      const m = matchChange({ worktree, at, absPath: abs, secretRef: secret ? path : null,
        restoreSnapshot: secret ? null : this.ports.pendingRestore(worktree, c.path) }, calls);
      const prior = this.store.history(worktree, path, at - (this.opts.historyMs ?? 30 * 24 * 3_600_000));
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
      out.push(a);
    }
    return { attributions: out, gitMeta, ignored: ign.size, skipped };
  }
}
```

`packages/daemon/src/attribution/watcher-service.ts` (complete file):

```ts
// packages/daemon/src/attribution/watcher-service.ts — wires FsWatchClient → AttributionProcessor and keeps the
// resume state (fswatch_state). A rescan (overflow, seq gap, dropped events, helper restart without a resume point)
// marks the worktree `rescanNeeded` and asks M6 for a capture: changes inside the gap cannot be attributed and M9
// freshness reports them as `tree-differs-from-snapshot` with an unknown source (contract m7-attribution.md §1–§3).
import type { WorktreeId } from '../../../core/src/types.ts';
import { FsWatchClient } from '../fswatch/client.ts';
import type { BatchMessage, ClientRescanReason, FsWatchOptions } from '../fswatch/client.ts';
import type { AttributionProcessor } from './processor.ts';
import type { AttributionStore } from './store.ts';

export interface WatcherServiceDeps {
  store: AttributionStore;
  processor: AttributionProcessor;
  notifyFsChange(root: string): void;
  readOnly(): boolean;                      // M3 disk mode `read-only`: pause attribution (resume point not advanced)
  now?: () => number;
  log?(msg: string, fields: Record<string, unknown>): void;
}

export class WatcherService {
  readonly client: FsWatchClient;
  private readonly d: WatcherServiceDeps;
  private readonly roots = new Map<string, string>();
  private readonly pendingRescan = new Set<string>();   // gaps seen while the DB was read-only
  readonly counters = { batches: 0, attributions: 0, rescans: 0, pausedBatches: 0 };

  constructor(deps: WatcherServiceDeps, clientOpts: FsWatchOptions) {
    this.d = deps;
    this.client = new FsWatchClient({
      onBatch: (m) => this.onBatch(m),
      onRescan: (w, p, r) => this.onRescan(w, p, r),
      onError: (m) => deps.log?.('fswatch error', { code: m.code, worktree: m.worktree }),
      log: deps.log,
    }, clientOpts);
  }

  private now(): number { return (this.d.now ?? Date.now)(); }

  watch(worktree: WorktreeId, root: string): void {
    this.roots.set(worktree, root);
    const prev = this.d.store.getState(worktree);
    const since = prev && prev.root === root ? prev.lastEventId : null;
    this.d.store.putState({ worktree, root, lastEventId: since, lastSeq: 0, rescanNeeded: prev?.rescanNeeded ?? since === null, updatedAt: this.now() });
    this.client.watch(worktree, root, since);
  }

  start(): void { this.client.start(); }

  /** Call when the disk mode leaves `read-only`: persist the gaps seen meanwhile and ask M6 for a capture. */
  afterReadOnly(): void {
    for (const w of this.pendingRescan) {
      const root = this.roots.get(w);
      if (!root) continue;
      const s = this.d.store.getState(w);
      this.d.store.putState({ worktree: w, root, lastEventId: s?.lastEventId ?? null, lastSeq: s?.lastSeq ?? 0, rescanNeeded: true, updatedAt: this.now() });
      this.d.notifyFsChange(root);
    }
    this.pendingRescan.clear();
  }
  stop(): Promise<void> { return this.client.stop(); }

  private async onBatch(m: BatchMessage): Promise<void> {
    const root = this.roots.get(m.worktree);
    if (!root) return;
    if (this.d.readOnly()) {
      this.counters.pausedBatches++; this.pendingRescan.add(m.worktree);
      throw new Error('read-only disk mode: batch not processed');   // the client does not advance the resume point
    }
    const r = await this.d.processor.handleBatch(m.worktree, root, m.at, m.changes);
    this.counters.batches++; this.counters.attributions += r.attributions.length;
    const s = this.d.store.getState(m.worktree);
    this.d.store.putState({ worktree: m.worktree, root, lastEventId: m.eventIdTo, lastSeq: m.seq, rescanNeeded: s?.rescanNeeded ?? false, updatedAt: this.now() });
  }

  private onRescan(worktree: string, _path: string, reason: ClientRescanReason): void {
    const root = this.roots.get(worktree);
    if (!root) return;
    this.counters.rescans++;
    if (this.d.readOnly()) { this.pendingRescan.add(worktree); throw new Error('read-only disk mode: rescan deferred'); }
    const s = this.d.store.getState(worktree);
    this.d.store.putState({ worktree, root, lastEventId: s?.lastEventId ?? null, lastSeq: s?.lastSeq ?? 0, rescanNeeded: true, updatedAt: this.now() });
    this.d.notifyFsChange(root);
    this.d.log?.('fswatch rescan', { worktree, reason });
  }
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `node --test packages/daemon/test/attribution/processor.test.ts packages/daemon/test/attribution/watcher-service.test.ts`
Expected: `ℹ pass 8`, `ℹ fail 0` (seeded undos 4/4 detected, seeded races 20/20 reported, 0 false conflict outside the window).

- [ ] **Step 6: Wire the service into the daemon**

Register `WatcherService` as a daemon component through M3's component/handler registration (the mechanism M6, M9 and M10 asked M3 for: `DaemonComponent` start/stop, merged after the DB). Bind the ports: `spoolEvents` = `SELECT payload FROM events WHERE worktree = ? AND at BETWEEN ? AND ?` parsed as `SpoolEventView`; `toolClass` = M6's table function; `ignored` = `gitIgnored`; `isSecret` = the M2/M5 secret matcher with the compiled policy's `secretPatterns`; `snapshotVersions(w, p)` = M6 `engine.blobsOf(w, p).map(v => ({ at: v.capturedAt, blob: v.blob, snapshot: v.snapshot, snapshotAt: v.capturedAt, source: null }))`; `pendingRestore` = M6 `engine.pendingRestore` (m6-snapshots v4: `pendingRestore` reads catalog restore marks, valid 15 s, written by restores the `aihub` CLI runs); `notifyFsChange` = M6 engine; `readOnly` = M3 disk mode `read-only`; `maxHashBytes` = policy `staleMaxBytes`; spawn = `spawn(<installed app dir>/bin/aihub-fswatch, [], {stdio: ['pipe','pipe','inherit']})`. Worktrees to watch = worktrees with a session in `sessions` (active/idle) — `watch(worktreeId, canonicalRoot)` on first sight, `unwatch` after 24 h without activity. **Not verified in scratch** (needs M3 merged); covered by the M3 component tests' pattern plus one test that a daemon with the component answers `status` with `components.fswatch {state, counters}`.

- [ ] **Step 7: Commit**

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

test('synthetic replay: 400 labelled changes, agent-edit accuracy ≥ 95 % and no harness write blamed on an agent outside a window', () => {
  const rnd = lcg(20261113);
  const sessions = [{ app: 'claude' as const, s: 's-1', edit: 'Edit', shell: 'Bash' }, { app: 'codex' as const, s: 'c-1', edit: 'apply_patch', shell: 'exec_command' }];
  const events: SpoolEventView[] = [];
  const labels: Label[] = [];
  const changes: { path: string; at: number }[] = [];
  let t = 1_000_000;
  for (let i = 0; i < 400; i++) {
    const r = rnd(), who = sessions[Math.floor(rnd() * 2)], path = `src/f${i % 37}.ts`, abs = `/lab/${path}`;
    t += 20_000 + Math.floor(rnd() * 20_000);   // calls do not overlap in time (sequential switching, spec §9)
    if (r < 0.6) {          // edit tool
      events.push(...call({ app: who.app, session: who.s, tool: who.edit, pre: t, post: t + 300, paths: [abs] }));
      changes.push({ path, at: t + 150 + Math.floor(rnd() * 1_500) });
      labels.push({ path, at: changes[changes.length - 1].at, truth: { kind: 'agent', app: who.app, sessionId: who.s } });
    } else if (r < 0.85) {  // shell command writing a file
      events.push(...call({ app: who.app, session: who.s, tool: who.shell, pre: t, post: t + 5_000 }));
      changes.push({ path, at: t + Math.floor(rnd() * 5_000) });
      labels.push({ path, at: changes[changes.length - 1].at, truth: { kind: 'agent', app: who.app, sessionId: who.s } });
    } else {                // harness / user write with no tool call around it
      changes.push({ path, at: t });
      labels.push({ path, at: t, truth: { kind: 'harness-write' } });
    }
  }
  const calls = buildToolCalls(events, m6ToolClass);
  const atts = changes.map((c, i) => {
    const m = matchChange({ worktree: W, at: c.at, absPath: `/lab/${c.path}`, secretRef: null, restoreSnapshot: null }, calls);
    return mk(i, c.path, c.at, m.source, m.confidence);
  });
  const s = scoreAttributions(labels, atts, 0);
  assert.ok(s.agentEdits > 300);
  assert.ok(s.accuracy >= 0.95, JSON.stringify(s));
  assert.equal(s.wrongAgent, 0);
  assert.equal(s.harnessAttributedToAgent, 0);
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
Expected: `ℹ pass 2`, `ℹ fail 0` (synthetic replay: accuracy 1.0 over > 300 agent changes, 0 harness writes blamed on an agent).

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/attribution/score.ts packages/daemon/test/attribution/score.test.ts
git commit -m "feat(daemon): attribution accuracy scorer with seeded synthetic replay

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 6: STOP — lab run needs Nilay (gate G-M7-LAB)**

Do **not** run this step without Nilay's written approval of the budget below (common rule: model launches beyond
approved budgets are gated). Everything up to here uses no model.

**Purpose:** master-plan acceptance "attribution ≥ 95 % correct for agent edits" in labelled lab runs, plus "every
seeded undo detected" for the app-specific undo paths (Claude rewind, Codex undo, editor undo) that synthetic tests can
only imitate.

**Proposed budget (for approval):**

| App | Model | Sessions | Prompt script per session | Labelled changes |
|---|---|---|---|---|
| Claude Code (`claude -p` in the lab, isolated settings as in M0) | `haiku` | 1 smoke + 5 = **6** | edit 4 files with Edit/Write, run one shell script that writes 3 files, one `/rewind`-equivalent (Claude rewind exercised manually by Nilay in one interactive session, counted in the 6) | ≈ 8 each → ≈ 45 |
| Codex (`codex exec`, isolated `CODEX_HOME`, hooks trusted via `/hooks` by Nilay) | default cheapest | 1 smoke + 5 = **6** | `apply_patch` on 4 files, one shell write of 3 files, one Codex undo (interactive, Nilay) | ≈ 8 each → ≈ 45 |
| Cursor | — | **0** | BLOCKED (Tab, checkpoints, and Cursor spool lines do not exist before the Cursor M0 main phase) | — |
| Harness writes (no model) | — | — | between sessions the harness writes 20 files itself (simulated user/editor) and does 10 editor-style undos | 30 |

Total: **12 model sessions** (6 per app), no automatic retries, smoke session per app first and stop if it fails; an
existing result is never re-run without `--rerun`; each session ≤ 5 min. Labels: agent changes = the lab session's own
tool_use records (Claude `Edit`/`Write`/`Bash`, Codex `apply_patch`/`exec_command`) with their file paths, read through
the M4 lab-only adapters (spec §7.5 lab exception: cwd inside `~/Developer/aihub-lab`); harness writes = the harness's
own log. Pass criteria: `scoreAttributions(...).accuracy ≥ 0.95` over agent changes (≈ 90), `harnessAttributedToAgent
== 0`, every seeded undo produces a revert alert. Results go to `lab-results/m7-<run-id>/` (ids, counts, no content).

**Expected:** not run in this plan; the step's outcome is "gate G-M7-LAB requested".

### Task 7.Z: Acceptance run and M7 report

- [ ] **Step 1: Full check**

Run: `sh scripts/check.sh`
Expected: exit 0; Node = baseline + 37 M7 tests; Swift = baseline + 15 `AIHubFSWatchCoreTests`.

- [ ] **Step 2: Flakiness check of the process tests**

Run: `for i in 1 2 3; do node --test packages/daemon/test/fswatch/client.test.ts packages/daemon/test/attribution/watcher-service.test.ts || break; done; swift test --package-path swift --filter HelperProcessTests`
Expected: 3 × `ℹ fail 0`, Swift process tests pass.

- [ ] **Step 3: Write `docs/m7-report.md`** — counts, synthetic acceptance (seeded undos 4/4, seeded races 20/20,
synthetic replay accuracy), what is BLOCKED (Cursor Tab, checkpoints), what waits for G-M7-LAB, and the §11 wording:
attribution accuracy is best effort (measured).

- [ ] **Step 4: Commit**

```bash
git add docs/m7-report.md
git commit -m "docs: M7 report

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

## Acceptance (master plan M7)

| Criterion | How it is shown | Where |
|---|---|---|
| 10 k-change burst: no crash, coalesced | `burstOfTenThousandChangesIsCoalescedWithoutACrash` (real helper), `moreThanTenThousandPathsBecomeOneOverflowRescan`, `everyBatchLineStaysUnderOneMiB` | 7.1a, 7.1b |
| Attribution ≥ 95 % on agent edits | synthetic replay (> 300 labelled agent changes, accuracy ≥ 0.95, 0 wrong agent) now; **labelled lab run after G-M7-LAB** | 7.6 |
| Every seeded undo detected | 4/4 seeded undos (editor undo, rewind-like, Codex-undo-like with a shell window, re-revert) in `processor.test.ts`; Claude rewind / Codex undo live in the lab run; Cursor checkpoints BLOCKED | 7.5, 7.6 |
| Conflict reports for 100 % of seeded races | 20/20 races reported, 0 outside the window | 7.5 |
| No content/hash on the pipe; no secret hashed or named | strict validators (`content leaked` case), process test key check, secret test | 7.0, 7.1b, 7.5 |
| Never attributed to the user; exact only with a naming spool event | validator rejects `user` and non-edit `exact`; engine tests | 7.0, 7.2 |
| Lost messages never silently lose changes | seq gap, overflow, too-long, restart without resume point → rescan; read-only defers | 7.1c, 7.5 |

## Unresolved technical risks

1. **Pre/Post pairing is FIFO per (app, session, tool)** because the spool carries no tool-call key (M7-Q1 to M2).
   Parallel calls of the same tool in one session can widen a window; exact matching is unaffected (it uses the Pre
   event's `paths`). Fix: an optional hashed call key in a later spool version.
2. **Shell windows are coarse.** A long shell command (≤ 10 min open window without a Post) overlapping a user edit
   attributes the user's change to the agent's window. Mitigation: `window` confidence is shown as such; M9 treats
   `window` as weaker evidence; the lab run measures it.
3. **FSEvents latency and coalescing** (0.3 s latency, 0.5 s flush, 2 s slack). Very late events (system load) can
   fall outside an edit window → `unknown`. The lab run measures it; the slack is a constant to tune.
4. **Change kind is inferred from coalesced flags** (`created`+`modified` in one flush reads as `created`): best effort,
   documented in the contract.
5. **Linked worktrees** (`.git` is a file): git metadata changes are not watched; M9 reads HEAD directly.
6. **Hashing cost**: each changed file ≤ `staleMaxBytes` (5 MiB) is read once per batch; a burst of large files costs
   I/O. Mitigation: overflow → rescan (no hashing), and the size cap.
7. **`git check-ignore` per batch** spawns one git process per batch (not per file); under very high batch rates this
   is a process per 0.5 s per worktree.
8. **Revert detection needs a snapshot of the older content**; changes made and undone between captures are lost
   (spec §5.1, best effort §11).

## Self-review

- Spec coverage: 7.1 → Tasks 7.0, 7.1a–c; 7.2 → 7.2, 7.5, 7.6; 7.3 → 7.3 + processor; 7.4 → 7.4 + processor; §5.1
  excluded classes (gitignored, secret) → processor; §8 missed events → rescans; §11 caps → constraints, contract §5.
- Placeholder scan: every code step has complete files; the only prose-only step is the daemon wiring (7.5 Step 6),
  which depends on M3's component registration API not yet merged — marked "not verified in scratch".
- Type consistency: `AttributionV1` fields identical in contract, `attribution.ts`, goldens, store, processor;
  `ClientRescanReason` used by client and service; `SpoolEventView` matches m2-formats §1 key names.
