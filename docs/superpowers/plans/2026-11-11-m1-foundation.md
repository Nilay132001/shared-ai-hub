# M1 — Foundation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The shared foundation every later milestone builds on: repo layout and check script, core types, hub paths and the
restricted-by-default project config, stable ids, the CRC-framed spool codec, and vetted helpers copied from ClaudeGPT
Companion.

**Architecture:** npm-workspace layout (`packages/core|daemon|cli|mcp`) with zero runtime dependencies; `packages/core` holds
pure, dependency-free modules (`types`, `paths`, `config`, `ids`, `frame`) plus a byte-identical, manifest-checked copy of
selected Companion modules under `packages/core/src/vendor-companion/`. A minimal `swift/` package exists so `swift test`
runs from day one (M2 fills it). `scripts/check.sh` runs every Node test, the Swift tests, and reports the typecheck as
skipped until a TypeScript compiler is approved.

**Tech Stack:** Node 26.7 (type stripping, `node:test`, `node:crypto`, `node:zlib.crc32`), Swift 6.4.2 with Xcode (Swift
Testing), POSIX sh.

**Spec:** `docs/superpowers/specs/2026-11-11-shared-ai-hub-design.md` (§5 data and storage, §6 briefing states and
provenance, §7.1 project policy, §8 idempotent event ids) and the master plan M1 section.

## Global Constraints

- All work inside `~/Developer/shared-ai-hub`. Never write to `~/.claude*`, `~/.codex*`, `~/.cursor*`, the real hub home
  `~/Library/Application Support/AIHub`, or any other repository. Tests use temp dirs only (`mkdtempSync(tmpdir())`).
- ClaudeGPT Companion (`~/Developer/claudegpt-companion`) is read-only: copy files, never edit, never run commands inside it
  except `git -C ~/Developer/claudegpt-companion status --porcelain` and `git -C … rev-parse HEAD`.
- Synthetic test data only; no real AI conversation history is read, parsed or indexed.
- Unknown projects are `restricted`. A malformed or unreadable `projects.toml` makes **every** project `restricted` and
  reports the error.
- Zero dependencies; no `npm install`; no system-setting changes. TypeScript compiler is not installed → typecheck skipped.
- TypeScript style: explicit `.ts` import extensions, `import type` for types, no enums, namespaces or parameter properties
  (Node type stripping).
- File writes during implementation use the Write/Edit tools (copying Companion files with `cp` is allowed in Task 1.6).
- If a guard, hook or permission blocks a command: stop and report the exact command and message; never work around it.
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; stage explicit paths only.
- Do not start M2. Open blocker carried forward: **the Cursor main, slow and crash lab phases are not run**; M2/M9 work
  that relies on Cursor hooks is blocked on them.

## File Structure

```
package.json                     # + workspaces, test script → scripts/check.sh
.gitignore                       # + swift/.build/
scripts/check.sh                 # node tests (lab + packages), swift test, typecheck notice
packages/core/package.json       # @aihub/core
packages/core/src/types.ts       # App, AccessLevel, WorkItemState, branded ids, SessionRef, Provenance, HubEvent + guards
packages/core/src/paths.ts       # hub home + hub sub-paths (pure)
packages/core/src/config.ts      # projects.toml subset parser, loader, policyFor (restricted default)
packages/core/src/ids.ts         # ulid, worktreeId, eventId
packages/core/src/frame.ts       # CRC-framed NDJSON encode/decode
packages/core/src/vendor-companion/{src,test}/…   # byte-identical Companion copies
packages/core/src/vendor-companion/NOTICE.md      # source repo, commit, per-file sha256 manifest
packages/core/test/*.test.ts
packages/daemon/package.json  packages/cli/package.json  packages/mcp/package.json
swift/Package.swift  swift/Sources/AIHubHook/AIHubHook.swift  swift/Tests/AIHubHookTests/AIHubHookTests.swift
```

---

### Task 1.1: Repo layout, workspaces, Swift package, check script

**Files:** Modify `package.json`, `.gitignore`; Create `scripts/check.sh`, `packages/{core,daemon,cli,mcp}/package.json`,
`swift/Package.swift`, `swift/Sources/AIHubHook/AIHubHook.swift`, `swift/Tests/AIHubHookTests/AIHubHookTests.swift`.

**Interfaces:** Produces `npm test` = `sh scripts/check.sh` (exit 0 = green) and `npm run test:node` (Node tests only).
Test discovery: every `*.test.ts` under `lab/test` and `packages` (found with `find`, so empty packages are fine).

- [ ] **Step 1: Update `package.json`**

```json
{
  "name": "shared-ai-hub",
  "private": true,
  "type": "module",
  "engines": { "node": ">=26" },
  "workspaces": ["packages/*"],
  "scripts": {
    "test": "sh scripts/check.sh",
    "test:node": "sh scripts/check.sh --node-only"
  }
}
```

- [ ] **Step 2: Create the four package manifests** — `packages/core/package.json` (and the same shape with names
`@aihub/daemon`, `@aihub/cli`, `@aihub/mcp`):

```json
{ "name": "@aihub/core", "version": "0.0.0", "private": true, "type": "module" }
```

- [ ] **Step 3: Create `scripts/check.sh`**

```sh
#!/bin/sh
# Shared AI Hub check: every Node test, the Swift tests, and the typecheck status.
set -eu
cd "$(dirname "$0")/.."

files=$(find lab/test packages -name '*.test.ts' -not -path '*/node_modules/*' | sort)
echo "== node tests ($(printf '%s\n' "$files" | grep -c . || true) files)"
# shellcheck disable=SC2086
node --test $files

if [ "${1:-}" = "--node-only" ]; then exit 0; fi

echo "== swift tests"
swift test --package-path swift

echo "== typecheck: skipped (no TypeScript compiler installed; installing one needs Nilay's approval)"
```

- [ ] **Step 4: Create the Swift package**

`swift/Package.swift`:
```swift
// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AIHub",
    platforms: [.macOS(.v14)],
    products: [.library(name: "AIHubHook", targets: ["AIHubHook"])],
    targets: [
        .target(name: "AIHubHook"),
        .testTarget(name: "AIHubHookTests", dependencies: ["AIHubHook"]),
    ]
)
```

`swift/Sources/AIHubHook/AIHubHook.swift`:
```swift
/// Placeholder for the M2 fast-path hook. M1 only proves the package builds and tests run.
public enum AIHubHook {
    public static let formatVersion = 1
}
```

`swift/Tests/AIHubHookTests/AIHubHookTests.swift`:
```swift
import Testing
@testable import AIHubHook

@Test func formatVersionIsOne() {
    #expect(AIHubHook.formatVersion == 1)
}
```

- [ ] **Step 5: Add `swift/.build/` to `.gitignore`** (append the line).

- [ ] **Step 6: Run** `sh scripts/check.sh`
Expected: `== node tests (N files)` with 0 failures (the M0 lab suite), the Swift test passes, the typecheck line prints, exit 0.
If `swift test` fails because the toolchain cannot run tests, stop and report the exact output (do not change system
settings or install anything).

- [ ] **Step 7: Commit** `package.json .gitignore scripts/check.sh packages/*/package.json swift/Package.swift swift/Sources swift/Tests`
— message `chore(m1): workspace layout, Swift package and check script`.

---

### Task 1.2: Shared types

**Files:** Create `packages/core/src/types.ts`; Test `packages/core/test/types.test.ts`.

**Interfaces:** Produces exactly these exports (later tasks use them):
- `type App = 'claude' | 'codex' | 'cursor'`; `const APPS: readonly App[]`; `isApp(x: unknown): x is App`
- `type AccessLevel = 'restricted' | 'internal' | 'open'`; `const ACCESS_LEVELS`; `isAccessLevel(x)`
- `type WorkItemState = 'done' | 'probably-done' | 'uncertain' | 'remaining'`; `const WORK_ITEM_STATES`
- `type ProvenanceKind = 'recorded' | 'declared' | 'inferred'`
- branded ids: `TaskId`, `WorktreeId`, `EventId`, `Ulid` (all `string & { readonly __brand: … }`)
- `interface SessionRef { app: App; sessionId: string; transcriptPath: string | null }`
- `interface Provenance { kind: ProvenanceKind; source: SessionRef; recordId: string | null; verified: boolean }`
- `interface HubEvent { v: 1; id: EventId; at: number; app: App; session: SessionRef; event: string; worktree: WorktreeId | null; cwd: string; tool: string | null; shape: string[] }`

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/test/types.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { HubEvent, SessionRef, Provenance, EventId, WorktreeId } from '../src/types.ts';
import { APPS, ACCESS_LEVELS, WORK_ITEM_STATES, isApp, isAccessLevel } from '../src/types.ts';

const src = fileURLToPath(new URL('../src/types.ts', import.meta.url));

test('types.ts passes node --check', () => {
  execFileSync(process.execPath, ['--check', src]);
});

test('value lists match the spec vocabularies', () => {
  assert.deepEqual([...APPS], ['claude', 'codex', 'cursor']);
  assert.deepEqual([...ACCESS_LEVELS], ['restricted', 'internal', 'open']);
  assert.deepEqual([...WORK_ITEM_STATES], ['done', 'probably-done', 'uncertain', 'remaining']);
});

test('guards accept members only', () => {
  assert.equal(isApp('codex'), true);
  assert.equal(isApp('vscode'), false);
  assert.equal(isApp(1), false);
  assert.equal(isAccessLevel('restricted'), true);
  assert.equal(isAccessLevel('public'), false);
});

test('a HubEvent with provenance is constructible from the exported types', () => {
  const session: SessionRef = { app: 'claude', sessionId: 's-1', transcriptPath: null };
  const prov: Provenance = { kind: 'recorded', source: session, recordId: 'r-1', verified: true };
  const ev: HubEvent = { v: 1, id: 'e' as EventId, at: 1, app: 'claude', session, event: 'PreToolUse',
    worktree: 'w' as WorktreeId, cwd: '/tmp/x', tool: 'Bash', shape: ['tool_name:string'] };
  assert.equal(ev.session.sessionId, prov.source.sessionId);
});
```

- [ ] **Step 2: Run** `node --test packages/core/test/types.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement `packages/core/src/types.ts`**

```ts
// packages/core/src/types.ts — shared vocabulary (spec §5, §6, §7.1, §8). Types are erased at runtime; the value lists and
// guards are the only runtime exports.
export type App = 'claude' | 'codex' | 'cursor';
export const APPS: readonly App[] = Object.freeze(['claude', 'codex', 'cursor']);
export const isApp = (x: unknown): x is App => typeof x === 'string' && (APPS as readonly string[]).includes(x);

export type AccessLevel = 'restricted' | 'internal' | 'open';
export const ACCESS_LEVELS: readonly AccessLevel[] = Object.freeze(['restricted', 'internal', 'open']);
export const isAccessLevel = (x: unknown): x is AccessLevel =>
  typeof x === 'string' && (ACCESS_LEVELS as readonly string[]).includes(x);

export type WorkItemState = 'done' | 'probably-done' | 'uncertain' | 'remaining';
export const WORK_ITEM_STATES: readonly WorkItemState[] = Object.freeze(['done', 'probably-done', 'uncertain', 'remaining']);

export type ProvenanceKind = 'recorded' | 'declared' | 'inferred';

type Brand<T, B extends string> = T & { readonly __brand: B };
export type TaskId = Brand<string, 'TaskId'>;
export type WorktreeId = Brand<string, 'WorktreeId'>;
export type EventId = Brand<string, 'EventId'>;
export type Ulid = Brand<string, 'Ulid'>;

export interface SessionRef { app: App; sessionId: string; transcriptPath: string | null }

export interface Provenance { kind: ProvenanceKind; source: SessionRef; recordId: string | null; verified: boolean }

export interface HubEvent {
  v: 1;
  id: EventId;                 // ids.eventId(app, sessionId, source)
  at: number;                  // epoch ms
  app: App;
  session: SessionRef;
  event: string;               // the app's hook event name
  worktree: WorktreeId | null;
  cwd: string;
  tool: string | null;
  shape: string[];             // key/type paths only, never values
}
```

- [ ] **Step 4: Run** `node --test packages/core/test/types.test.ts` → PASS; then `npm run test:node` → 0 failures.

- [ ] **Step 5: Commit** `packages/core/src/types.ts packages/core/test/types.test.ts` — `feat(core): shared types`.

---

### Task 1.3: Hub paths and restricted-by-default project config

**Files:** Create `packages/core/src/paths.ts`, `packages/core/src/config.ts`; Test `packages/core/test/paths.test.ts`,
`packages/core/test/config.test.ts`.

**Interfaces:**
- Consumes: `AccessLevel`, `App`, `isAccessLevel`, `isApp` (Task 1.2).
- Produces:
  - `DEFAULT_HUB_HOME = ~/Library/Application Support/AIHub`; `hubHome(env = process.env): string` (`AIHUB_HOME` if set,
    must be absolute, else the default); `HUB_DIRS`; `interface HubPaths { home, config, projectsFile, spool, db, dbFile,
    snapshots, clones, packets, audit, logs }`; `hubPaths(home: string): HubPaths` (pure, creates nothing).
  - `interface ProjectPolicy { access: AccessLevel; providers: App[]; crossProjectReads: boolean }`;
    `RESTRICTED_DEFAULT: Readonly<ProjectPolicy>`; `interface ProjectsConfig { projects: Map<string, ProjectPolicy>; errors: string[] }`;
    `parseProjectsToml(text: string): ProjectsConfig`; `loadProjectsConfig(file: string): ProjectsConfig`;
    `policyFor(cfg: ProjectsConfig, repoPath: string): ProjectPolicy`.

**`projects.toml` format (the only syntax accepted):**
```toml
# comment
[projects."/abs/path/to/repo"]
access = "internal"                 # restricted | internal | open
providers = ["claude", "codex"]     # optional, default []
cross_project_reads = false         # optional, default false
```
Any other syntax, unknown key, bad value, relative path, duplicate table or key outside a table is an error, and **any**
error rejects the whole file (all projects `restricted`, error listed).

- [ ] **Step 1: Write the failing tests**

```ts
// packages/core/test/paths.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_HUB_HOME, HUB_DIRS, hubHome, hubPaths } from '../src/paths.ts';

test('default hub home is ~/Library/Application Support/AIHub', () => {
  assert.equal(DEFAULT_HUB_HOME, join(homedir(), 'Library', 'Application Support', 'AIHub'));
  assert.equal(hubHome({}), DEFAULT_HUB_HOME);
});

test('AIHUB_HOME overrides, and must be absolute', () => {
  assert.equal(hubHome({ AIHUB_HOME: '/tmp/hub-x' }), '/tmp/hub-x');
  assert.throws(() => hubHome({ AIHUB_HOME: 'rel/hub' }), /absolute/);
});

test('hubPaths lays out the spec §5 tree and creates nothing', () => {
  const p = hubPaths('/tmp/never-created-hub');
  assert.equal(p.projectsFile, '/tmp/never-created-hub/config/projects.toml');
  assert.equal(p.dbFile, '/tmp/never-created-hub/db/aihub.sqlite');
  assert.deepEqual([...HUB_DIRS], ['config', 'spool', 'db', 'snapshots', 'clones', 'packets', 'audit', 'logs']);
  assert.throws(() => hubPaths('relative'), /absolute/);
});
```

```ts
// packages/core/test/config.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RESTRICTED_DEFAULT, loadProjectsConfig, parseProjectsToml, policyFor } from '../src/config.ts';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aihub-cfg-')));

test('unknown repo → restricted', () => {
  const cfg = parseProjectsToml('');
  assert.deepEqual(cfg.errors, []);
  assert.deepEqual(policyFor(cfg, '/nowhere/repo'), { ...RESTRICTED_DEFAULT });
});

test('a listed repo gets its policy; defaults fill optional keys', () => {
  const cfg = parseProjectsToml('[projects."/r/a"]\naccess = "internal"\nproviders = ["claude", "codex"]\n\n[projects."/r/b"]\naccess = "open"\n');
  assert.deepEqual(cfg.errors, []);
  assert.deepEqual(policyFor(cfg, '/r/a'), { access: 'internal', providers: ['claude', 'codex'], crossProjectReads: false });
  assert.deepEqual(policyFor(cfg, '/r/b'), { access: 'open', providers: [], crossProjectReads: false });
});

for (const [name, text] of [
  ['bad access value', '[projects."/r/a"]\naccess = "public"\n'],
  ['unknown key', '[projects."/r/a"]\naccess = "open"\ncolour = "red"\n'],
  ['relative path', '[projects."r/a"]\naccess = "open"\n'],
  ['duplicate table', '[projects."/r/a"]\naccess = "open"\n[projects."/r/a"]\naccess = "open"\n'],
  ['duplicate key', '[projects."/r/a"]\naccess = "open"\naccess = "internal"\n'],
  ['unknown provider', '[projects."/r/a"]\naccess = "open"\nproviders = ["vscode"]\n'],
  ['garbage line', '[projects."/r/a"]\naccess = "open"\n}{\n'],
  ['missing access', '[projects."/r/a"]\nproviders = ["claude"]\n'],
] as const) {
  test(`malformed config (${name}) → every project restricted + error`, () => {
    const cfg = parseProjectsToml(`[projects."/ok"]\naccess = "open"\n${text}`);
    assert.ok(cfg.errors.length > 0, 'an error is reported');
    assert.equal(cfg.projects.size, 0, 'no project keeps a non-restricted policy');
    assert.equal(policyFor(cfg, '/ok').access, 'restricted');
  });
}

test('a key before any table → error, all restricted', () => {
  const cfg = parseProjectsToml('access = "open"\n[projects."/ok"]\naccess = "open"\n');
  assert.ok(cfg.errors.some((e) => /outside/.test(e)));
  assert.equal(cfg.projects.size, 0);
});

test('missing file → no error, all restricted; unreadable file → error, all restricted', () => {
  const d = tmp();
  const missing = loadProjectsConfig(join(d, 'projects.toml'));
  assert.deepEqual(missing.errors, []);
  assert.equal(policyFor(missing, d).access, 'restricted');
  mkdirSync(join(d, 'dir.toml'));
  const unreadable = loadProjectsConfig(join(d, 'dir.toml'));
  assert.ok(unreadable.errors.length > 0);
});

test('lookup resolves symlinks on both sides', () => {
  const d = tmp();
  const real = join(d, 'repo');
  mkdirSync(real);
  symlinkSync(real, join(d, 'link'));
  const f = join(d, 'projects.toml');
  writeFileSync(f, `[projects."${join(d, 'link')}"]\naccess = "internal"\n`);
  const cfg = loadProjectsConfig(f);
  assert.equal(policyFor(cfg, real).access, 'internal');
  assert.equal(policyFor(cfg, join(d, 'link')).access, 'internal');
});

test('the returned policy is a copy (callers cannot mutate the default)', () => {
  const p = policyFor(parseProjectsToml(''), '/x');
  p.providers.push('claude');
  assert.deepEqual(RESTRICTED_DEFAULT.providers, []);
});
```

- [ ] **Step 2: Run** `node --test packages/core/test/paths.test.ts packages/core/test/config.test.ts` → FAIL (modules missing).

- [ ] **Step 3: Implement `packages/core/src/paths.ts`**

```ts
// packages/core/src/paths.ts — hub home and its sub-paths (spec §5). Pure: creates nothing.
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const DEFAULT_HUB_HOME = join(homedir(), 'Library', 'Application Support', 'AIHub');
export const HUB_DIRS = Object.freeze(['config', 'spool', 'db', 'snapshots', 'clones', 'packets', 'audit', 'logs'] as const);

export interface HubPaths {
  home: string; config: string; projectsFile: string; spool: string; db: string; dbFile: string;
  snapshots: string; clones: string; packets: string; audit: string; logs: string;
}

export function hubHome(env: Record<string, string | undefined> = process.env): string {
  const v = env.AIHUB_HOME;
  if (v === undefined || v === '') return DEFAULT_HUB_HOME;
  if (!isAbsolute(v)) throw new Error(`AIHUB_HOME must be an absolute path: ${v}`);
  return v;
}

export function hubPaths(home: string): HubPaths {
  if (!isAbsolute(home)) throw new Error(`hub home must be an absolute path: ${home}`);
  const d = (n: string) => join(home, n);
  return {
    home, config: d('config'), projectsFile: join(home, 'config', 'projects.toml'), spool: d('spool'), db: d('db'),
    dbFile: join(home, 'db', 'aihub.sqlite'), snapshots: d('snapshots'), clones: d('clones'), packets: d('packets'),
    audit: d('audit'), logs: d('logs'),
  };
}
```

- [ ] **Step 4: Implement `packages/core/src/config.ts`**

```ts
// packages/core/src/config.ts — projects.toml (spec §5, §7.1). Restricted by default; any parse error rejects the file.
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { AccessLevel, App } from './types.ts';
import { isAccessLevel, isApp } from './types.ts';

export interface ProjectPolicy { access: AccessLevel; providers: App[]; crossProjectReads: boolean }
export interface ProjectsConfig { projects: Map<string, ProjectPolicy>; errors: string[] }

export const RESTRICTED_DEFAULT: Readonly<ProjectPolicy> = Object.freeze({
  access: 'restricted', providers: Object.freeze([]) as unknown as App[], crossProjectReads: false,
});

const HEADER = /^\[projects\."((?:[^"\\]|\\.)*)"\]$/;
const KV = /^([a-z_]+)\s*=\s*(.+)$/;
const STR = /^"((?:[^"\\]|\\.)*)"$/;

const unescape = (s: string) => s.replace(/\\(["\\])/g, '$1');
const canonical = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };

function parseValue(raw: string): string | string[] | boolean | undefined {
  const v = raw.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  const s = STR.exec(v);
  if (s) return unescape(s[1]);
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim();
    if (inner === '') return [];
    const items = inner.split(',').map((x) => STR.exec(x.trim()));
    return items.every(Boolean) ? items.map((m) => unescape(m![1])) : undefined;
  }
  return undefined;
}

export function parseProjectsToml(text: string): ProjectsConfig {
  const errors: string[] = [];
  const parsed = new Map<string, Partial<ProjectPolicy>>();
  let current: Partial<ProjectPolicy> | null = null;
  text.split('\n').forEach((rawLine, i) => {
    const line = rawLine.replace(/\s+#.*$|^#.*$/, '').trim();
    const at = `line ${i + 1}`;
    if (line === '') return;
    const h = HEADER.exec(line);
    if (h) {
      const p = unescape(h[1]);
      if (!isAbsolute(p)) { errors.push(`${at}: project path must be absolute: ${p}`); current = null; return; }
      const key = canonical(p);
      if (parsed.has(key)) { errors.push(`${at}: duplicate project ${p}`); current = null; return; }
      current = {};
      parsed.set(key, current);
      return;
    }
    const kv = KV.exec(line);
    if (!kv) { errors.push(`${at}: cannot parse: ${line}`); return; }
    if (!current) { errors.push(`${at}: key outside a [projects."<path>"] table: ${kv[1]}`); return; }
    const value = parseValue(kv[2]);
    const cur: Partial<ProjectPolicy> = current;
    const field = kv[1] === 'cross_project_reads' ? 'crossProjectReads' : kv[1];
    if (field in cur) { errors.push(`${at}: duplicate key ${kv[1]}`); return; }
    if (kv[1] === 'access') {
      if (!isAccessLevel(value)) { errors.push(`${at}: access must be restricted, internal or open`); return; }
      cur.access = value;
    } else if (kv[1] === 'providers') {
      if (!Array.isArray(value) || !value.every(isApp)) { errors.push(`${at}: providers must be a list of claude, codex, cursor`); return; }
      cur.providers = [...value];
    } else if (kv[1] === 'cross_project_reads') {
      if (typeof value !== 'boolean') { errors.push(`${at}: cross_project_reads must be true or false`); return; }
      cur.crossProjectReads = value;
    } else {
      errors.push(`${at}: unknown key ${kv[1]}`);
    }
  });
  for (const [path, p] of parsed) if (p.access === undefined) errors.push(`project ${path}: access is required`);
  if (errors.length > 0) return { projects: new Map(), errors };
  const projects = new Map<string, ProjectPolicy>();
  for (const [path, p] of parsed) {
    projects.set(path, { access: p.access!, providers: p.providers ?? [], crossProjectReads: p.crossProjectReads ?? false });
  }
  return { projects, errors };
}

export function loadProjectsConfig(file: string): ProjectsConfig {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { projects: new Map(), errors: [] };
    return { projects: new Map(), errors: [`cannot read ${file}: ${(e as Error).message}`] };
  }
  return parseProjectsToml(text);
}

export function policyFor(cfg: ProjectsConfig, repoPath: string): ProjectPolicy {
  const p = cfg.projects.get(canonical(repoPath));
  const src = p ?? RESTRICTED_DEFAULT;
  return { access: src.access, providers: [...src.providers], crossProjectReads: src.crossProjectReads };
}
```

- [ ] **Step 5: Run** the two test files → PASS; `npm run test:node` → 0 failures.

- [ ] **Step 6: Commit** `packages/core/src/paths.ts packages/core/src/config.ts packages/core/test/paths.test.ts packages/core/test/config.test.ts`
— `feat(core): hub paths and restricted-by-default project config`.

---

### Task 1.4: IDs — ULID, worktree id, event id

**Files:** Create `packages/core/src/ids.ts`; Test `packages/core/test/ids.test.ts`.

**Interfaces:**
- Consumes: `App`, `EventId`, `WorktreeId`, `Ulid` (Task 1.2).
- Produces: `ulid(now?: number): Ulid` (26 chars Crockford base32, lexicographically ordered by time, strictly increasing
  within one process even inside one millisecond); `ulidTime(id: string): number`;
  `worktreeId(path: string): WorktreeId` (= sha256 hex of `realpath(path)`; throws if the path does not exist);
  `type EventSource = { recordId: string } | { hookSeq: number }`;
  > **Amended after the M1 final review (commit 9604e19):** the shipped signature is
  > `eventId(app, sessionId, event, source)`, hashing `` `${app}\0${sessionId}\0${event}\0${tail}` ``, so the Pre and
  > Post hooks of one tool call never share an id; it rejects an empty event and `\0` in any field. The code below is the
  > original plan text.

  `eventId(app: App, sessionId: string, source: EventSource): EventId` (= sha256 hex of
  `` `${app}\0${sessionId}\0record:${recordId}` `` or `` `…\0hook:${hookSeq}` ``).

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/test/ids.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventId, ulid, ulidTime, worktreeId } from '../src/ids.ts';

test('ulid: 26 Crockford chars, encodes its time', () => {
  const id = ulid(1_700_000_000_123);
  assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(ulidTime(id), 1_700_000_000_123);
});

test('ulid: strictly increasing within one millisecond and across time', () => {
  const t = 1_700_000_000_000;
  const ids = Array.from({ length: 1000 }, () => ulid(t));
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1], `ids[${i}] increases`);
  assert.ok(ulid(t + 1) > ids[ids.length - 1]);
});

test('worktreeId: same input → same id; symlinked path → same id; different dirs differ', () => {
  const d = mkdtempSync(join(tmpdir(), 'aihub-ids-'));
  mkdirSync(join(d, 'wt'));
  mkdirSync(join(d, 'other'));
  symlinkSync(join(d, 'wt'), join(d, 'link'));
  const a = worktreeId(join(d, 'wt'));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(worktreeId(join(d, 'wt')), a);
  assert.equal(worktreeId(join(d, 'link')), a);
  assert.equal(worktreeId(join(d, 'wt', '..', 'wt')), a);
  assert.notEqual(worktreeId(join(d, 'other')), a);
  assert.throws(() => worktreeId(join(d, 'missing')));
});

test('eventId: deterministic per (app, session, source) and distinct otherwise', () => {
  const a = eventId('claude', 's1', { recordId: 'r1' });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(eventId('claude', 's1', { recordId: 'r1' }), a);
  assert.notEqual(eventId('codex', 's1', { recordId: 'r1' }), a);
  assert.notEqual(eventId('claude', 's2', { recordId: 'r1' }), a);
  assert.notEqual(eventId('claude', 's1', { recordId: 'r2' }), a);
  assert.notEqual(eventId('claude', 's1', { hookSeq: 1 }), eventId('claude', 's1', { recordId: '1' }));
  assert.equal(eventId('cursor', 's', { hookSeq: 7 }), eventId('cursor', 's', { hookSeq: 7 }));
});
```

- [ ] **Step 2: Run** `node --test packages/core/test/ids.test.ts` → FAIL (module missing).

- [ ] **Step 3: Implement `packages/core/src/ids.ts`**

```ts
// packages/core/src/ids.ts — ULIDs, worktree ids (sha256 of realpath) and idempotent event ids (spec §8).
import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { App, EventId, Ulid, WorktreeId } from './types.ts';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

let lastTime = -1;
let lastRand: number[] = [];   // 16 base32 digits (80 bits)

function encodeTime(t: number): string {
  let s = '';
  for (let i = 0; i < 10; i++) { s = CROCKFORD[t % 32] + s; t = Math.floor(t / 32); }
  return s;
}

function incremented(digits: number[]): number[] {
  const out = [...digits];
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] < 31) { out[i]++; return out; }
    out[i] = 0;
  }
  throw new Error('ulid random component overflow within one millisecond');
}

export function ulid(now: number = Date.now()): Ulid {
  if (!Number.isSafeInteger(now) || now < 0 || now > 2 ** 48 - 1) throw new Error(`ulid time out of range: ${now}`);
  if (now <= lastTime) {
    lastRand = incremented(lastRand);
    now = lastTime;              // keep ordering even if the clock steps back
  } else {
    lastTime = now;
    lastRand = [...randomBytes(16)].map((b) => b % 32);
  }
  return (encodeTime(now) + lastRand.map((d) => CROCKFORD[d]).join('')) as Ulid;
}

export function ulidTime(id: string): number {
  let t = 0;
  for (const c of id.slice(0, 10)) {
    const v = CROCKFORD.indexOf(c);
    if (v < 0) throw new Error(`not a ulid: ${id}`);
    t = t * 32 + v;
  }
  return t;
}

export const worktreeId = (path: string): WorktreeId => sha256(realpathSync(path)) as WorktreeId;

export type EventSource = { recordId: string } | { hookSeq: number };

export function eventId(app: App, sessionId: string, source: EventSource): EventId {
  const tail = 'recordId' in source ? `record:${source.recordId}` : `hook:${source.hookSeq}`;
  return sha256(`${app}\0${sessionId}\0${tail}`) as EventId;
}
```

- [ ] **Step 4: Run** → PASS; `npm run test:node` → 0 failures.

- [ ] **Step 5: Commit** `packages/core/src/ids.ts packages/core/test/ids.test.ts` — `feat(core): ulid, worktree and event ids`.

---

### Task 1.5: CRC-framed NDJSON codec

**Files:** Create `packages/core/src/frame.ts`; Test `packages/core/test/frame.test.ts`.

**Interfaces:**
- Produces: `encodeFrame(value: object): string` — `` `${JSON.stringify(value)}\t${crc32 as 8 lowercase hex}\n` ``, the
  same wire format as M0 `lab/lib/record.ts` (so M0 logs and the M2 Swift writer interoperate);
  `type FrameError = 'empty' | 'truncated' | 'bad-crc' | 'bad-json' | 'not-object'`;
  `decodeFrame<T = unknown>(line: string): { ok: true; value: T } | { ok: false; reason: FrameError }`;
  `decodeFrames<T = unknown>(text: string): { values: T[]; corrupt: number; reasons: Partial<Record<FrameError, number>> }`
  (blank lines are skipped, not counted).

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/test/frame.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { decodeFrame, decodeFrames, encodeFrame } from '../src/frame.ts';
import { encodeLine } from '../../../lab/lib/record.ts';
import { sample } from '../../../lab/test/helpers.ts';

test('valid line round-trips', () => {
  const line = encodeFrame({ a: 1, b: 'x' });
  assert.match(line, /^\{"a":1,"b":"x"\}\t[0-9a-f]{8}\n$/);
  assert.deepEqual(decodeFrame(line), { ok: true, value: { a: 1, b: 'x' } });
});

test('unicode, tabs and newlines inside values survive (JSON escapes them)', () => {
  const v = { s: 'héllo 🌍 \t tab \n nl "q"' };
  assert.deepEqual(decodeFrame(encodeFrame(v)), { ok: true, value: v });
});

test('truncated line is rejected', () => {
  const line = encodeFrame({ a: 1 });
  assert.deepEqual(decodeFrame(line.slice(0, 6)), { ok: false, reason: 'truncated' });
  assert.deepEqual(decodeFrame(line.slice(0, line.length - 4)), { ok: false, reason: 'bad-crc' });
});

test('bad CRC is rejected', () => {
  const line = encodeFrame({ a: 1 }).replace('{"a":1}', '{"a":2}');
  assert.deepEqual(decodeFrame(line), { ok: false, reason: 'bad-crc' });
});

test('valid CRC over non-object JSON is rejected', () => {
  const crc = (s: string) => (crc32(s) >>> 0).toString(16).padStart(8, '0');
  assert.deepEqual(decodeFrame(`[1]\t${crc('[1]')}`), { ok: false, reason: 'not-object' });
  assert.deepEqual(decodeFrame(`null\t${crc('null')}`), { ok: false, reason: 'not-object' });
  assert.deepEqual(decodeFrame(`{oops\t${crc('{oops')}`), { ok: false, reason: 'bad-json' });
});

test('empty line', () => {
  assert.deepEqual(decodeFrame(''), { ok: false, reason: 'empty' });
});

test('decodeFrames counts corrupt lines by reason and keeps the good ones', () => {
  const good1 = encodeFrame({ n: 1 });
  const good2 = encodeFrame({ n: 2 });
  const text = good1 + '{"n":3}\tdeadbeef\n' + '\n' + 'garbage\n' + good2;
  const r = decodeFrames<{ n: number }>(text);
  assert.deepEqual(r.values.map((v) => v.n), [1, 2]);
  assert.equal(r.corrupt, 2);
  assert.deepEqual(r.reasons, { 'bad-crc': 1, truncated: 1 });
});

test('reads M0 lab hook logs unchanged (same wire format)', () => {
  const r = decodeFrame(encodeLine(sample));
  assert.equal(r.ok, true);
  assert.equal(r.ok && (r.value as typeof sample).event, sample.event);
});
```

- [ ] **Step 2: Run** `node --test packages/core/test/frame.test.ts` → FAIL (module missing).

- [ ] **Step 3: Implement `packages/core/src/frame.ts`**

```ts
// packages/core/src/frame.ts — CRC-framed NDJSON (spec §4, §8): `<json>\t<crc32 hex8>\n`. Same format as M0 lab/lib/record.ts.
import { crc32 } from 'node:zlib';

export type FrameError = 'empty' | 'truncated' | 'bad-crc' | 'bad-json' | 'not-object';
export type Decoded<T> = { ok: true; value: T } | { ok: false; reason: FrameError };

const hex8 = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
const CRC = /^[0-9a-f]{8}$/;

export function encodeFrame(value: object): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('encodeFrame: value is not JSON-serialisable');
  return `${json}\t${hex8(crc32(json))}\n`;
}

export function decodeFrame<T = unknown>(line: string): Decoded<T> {
  const l = line.replace(/\r?\n$/, '');
  if (l === '') return { ok: false, reason: 'empty' };
  const i = l.lastIndexOf('\t');
  if (i < 0 || !CRC.test(l.slice(i + 1))) {
    // a tab followed by a full 8-hex CRC is required; anything shorter is a cut-off line
    return i >= 0 && /^[0-9a-f]{0,7}$/.test(l.slice(i + 1)) ? { ok: false, reason: 'bad-crc' } : { ok: false, reason: 'truncated' };
  }
  const json = l.slice(0, i);
  if (hex8(crc32(json)) !== l.slice(i + 1)) return { ok: false, reason: 'bad-crc' };
  let value: unknown;
  try { value = JSON.parse(json); } catch { return { ok: false, reason: 'bad-json' }; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: 'not-object' };
  return { ok: true, value: value as T };
}

export function decodeFrames<T = unknown>(text: string): { values: T[]; corrupt: number; reasons: Partial<Record<FrameError, number>> } {
  const values: T[] = [];
  const reasons: Partial<Record<FrameError, number>> = {};
  let corrupt = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const r = decodeFrame<T>(line);
    if (r.ok) values.push(r.value);
    else { corrupt++; reasons[r.reason] = (reasons[r.reason] ?? 0) + 1; }
  }
  return { values, corrupt, reasons };
}
```

- [ ] **Step 4: Run** → PASS; `npm run test:node` → 0 failures.

- [ ] **Step 5: Commit** `packages/core/src/frame.ts packages/core/test/frame.test.ts` — `feat(core): CRC-framed NDJSON codec`.

---

### Task 1.6: Companion extraction (copy, never move)

**Files:** Create `packages/core/src/vendor-companion/src/**`, `packages/core/src/vendor-companion/test/**` (byte-identical
copies), `packages/core/src/vendor-companion/NOTICE.md`; Test `packages/core/test/vendor-companion.test.ts`.

**Scope (only these areas, per the master plan): transcript, redaction, git, worktree helpers** — plus the minimal local
modules they import. Never copy Codex, Jira, relay, daemon, chat, launch, privacy, store or app code.

Candidate set (verified against the Companion tree at planning time; the implementer re-verifies the import closure):
- `src/lineBuffer.ts`, `src/claude/readFs.ts`, `src/claude/paths.ts`
- `src/transcript/{parser,terminal,tail,reader,subagents}.ts`
- `src/jail/{redactor,redact,denyList,fold}.ts`
- `src/git/{safeGit,configGate}.ts`
- `src/worktree/resolver.ts`
- tests: `test/lineBuffer.test.ts`, `test/transcript/{parser,reader,tail,terminal}.test.ts` (+ a subagents test if one
  exists), `test/jail/{redactor,denyList}.test.ts`, `test/git/{configGate,safeGit,safeGitLocate,safeGitQueries}.test.ts`,
  `test/worktree/resolver.test.ts`, and `test/helpers/fixtures.ts`.

Layout keeps Companion's relative imports valid with **zero edits**: Companion `companiond/src/X` →
`packages/core/src/vendor-companion/src/X`, `companiond/test/Y` → `packages/core/src/vendor-companion/test/Y`.

- [ ] **Step 1: Record the Companion state (read-only)**

Run: `git -C ~/Developer/claudegpt-companion status --porcelain` → must print nothing (stop and report if not).
Run: `git -C ~/Developer/claudegpt-companion rev-parse HEAD` → record the commit for NOTICE.md.

- [ ] **Step 2: Verify the import closure** — for every candidate file, list its relative imports
(`grep -hE "from ['\"]\.\.?/" <file>`); every target must be in the copy set. If a needed module falls outside the four
areas (transcript/redaction/git/worktree) and is not a small leaf helper (`lineBuffer`, `readFs`, `claude/paths`, `fold`),
drop the file that needs it and report why. Also check every copied test/fixture is synthetic: no real user paths, no
`~/.claude/projects` or `~/.codex/sessions` reads, no network (`grep -nE "/Users/|\.claude/projects|\.codex/sessions|https?://"`).
A test that needs real history, network or the real home is excluded and listed in NOTICE.md.

- [ ] **Step 3: Copy** with `mkdir -p` and `cp -p` (source → destination as above). Do not edit any copied file.

- [ ] **Step 4: Write `packages/core/src/vendor-companion/NOTICE.md`**

```markdown
# Vendored from ClaudeGPT Companion

Source: ~/Developer/claudegpt-companion, companiond/, commit <full sha from Step 1>, copied 2026-11-11.
Copied byte-for-byte; never edited here. The Companion repository was not modified (`git status --porcelain` empty
before and after). Companion's own tests for these modules are copied alongside and run in this repo's check.

Excluded and why: <list, or "none">

| File | sha256 |
|---|---|
| src/lineBuffer.ts | <sha256> |
| … one row per copied file (src and test) … | |
```

- [ ] **Step 5: Write the manifest test**

```ts
// packages/core/test/vendor-companion.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../src/vendor-companion/', import.meta.url));
const rows = [...readFileSync(join(root, 'NOTICE.md'), 'utf8').matchAll(/^\| ((?:src|test)\/\S+) \| ([0-9a-f]{64}) \|$/gm)]
  .map((m) => [m[1], m[2]] as const);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [relative(root, p)];
  });
}

test('every vendored file is listed in NOTICE.md with a matching sha256 (no local edits)', () => {
  assert.ok(rows.length > 0, 'NOTICE.md lists files');
  for (const [file, sum] of rows) {
    assert.equal(createHash('sha256').update(readFileSync(join(root, file))).digest('hex'), sum, file);
  }
});

test('no unlisted files in the vendored tree', () => {
  const listed = new Set(rows.map(([f]) => f));
  const actual = [...walk(join(root, 'src')), ...walk(join(root, 'test'))];
  assert.deepEqual(actual.filter((f) => !listed.has(f)), []);
});
```

- [ ] **Step 6: Run** `npm test` (full check). Expected: the copied Companion tests and the manifest test pass; Swift and
lab tests still pass. If a copied Companion test fails here, do **not** edit it: exclude that module (and its test) from the
copy, list it in NOTICE.md with the failure, and report it.

- [ ] **Step 7: Verify Companion untouched** — `git -C ~/Developer/claudegpt-companion status --porcelain` → empty, and
`rev-parse HEAD` unchanged.

- [ ] **Step 8: Commit** `packages/core/src/vendor-companion packages/core/test/vendor-companion.test.ts` —
`feat(core): vendor transcript, redaction, git and worktree helpers from ClaudeGPT Companion`.

---

## M1 acceptance (master plan)

- `scripts/check.sh` green.
- Companion repo unchanged (`git status --porcelain` empty, HEAD unchanged).
- Config defaults verified restricted (Task 1.3 tests: unknown → restricted; malformed → all restricted + error).
- Carried-forward blocker recorded in the M1 report: Cursor main/slow/crash lab phases not run.
