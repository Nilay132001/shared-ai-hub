// scripts/gen-vectors.ts — shared TypeScript/Swift test vectors (testdata/vectors/*.json), generated from packages/core.
// `node scripts/gen-vectors.ts --write` rewrites the files; packages/core/test/vectors.test.ts fails if they drift.
import { crc32 } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeFrame, encodeFrame } from '../packages/core/src/frame.ts';
import { eventId, sessionKey, ulidTime, ulidTimePrefix, worktreeIdOfCanonical, type EventSource } from '../packages/core/src/ids.ts';
import { cloneDir, hubPaths, leaseFile, packetFile, seenFile, taintFile, verifiedFile } from '../packages/core/src/paths.ts';
import {
  DEFAULT_RESTRICTED_PATHS, DEFAULT_SECRET_PATTERNS, classifyPath, globMatch, normalizePath,
} from '../packages/core/src/pathclass.ts';
import { hookShapeOf } from '../packages/core/src/shape.ts';
import type { App, EventId, HubEvent, WorktreeId } from '../packages/core/src/types.ts';

// The spool `shape` (fix round 1, security review C1): data-derived keys never survive; tool output is type only.
function shapeVectors() {
  const payloads: unknown[] = [
    { b: 1, a: { x: true, y: null }, arr: [{ k: 'v' }], 'weird key': 'z', e: [] },
    { session_id: 's', tool_name: 'mcp__labdb__query', tool_input: { sql: 'select 1', filters: { CANARY_tenant: 'x' } },
      tool_response: { rows: [{ CANARY_email: 'a' }], CANARY: 1 } },
    { tool_name: 'Edit', tool_input: { file_path: '/r/a.ts', old_string: 'a', new_string: 'b', extra_CANARY: 1 }, tool_output: 'x' },
    { tool_name: 'Bash', tool_input: { command: 'ls', description: 'd' }, tool_response: { stdout: 'o', stderr: '' },
      effort: { level: 'high', CANARY: 1 }, token_usage: { input_tokens: 1 } },
    { toolInput: { command: 'x', nested: { deep: { deeper: 1 } } }, toolResponse: [1, 2], output: null, '9lives': 1 },
    { list: [[{ k: 1 }]], s: 'é' },
  ];
  return payloads.map((payload) => ({ payload, shape: hookShapeOf(payload) }));
}

export const VECTOR_DIR = fileURLToPath(new URL('../testdata/vectors/', import.meta.url));
const hex8 = (s: string) => (crc32(s) >>> 0).toString(16).padStart(8, '0');

const TEXTS = ['', 'a', '{"a":1}', 'héllo 🌍', 'tab\there', '日本語のテキスト', '\u0000\u001f', 'x'.repeat(300)];

function frameVectors() {
  const values: object[] = [{ a: 1, b: 'x' }, { s: 'héllo 🌍 \t tab \n nl "q" \\ /' }, { n: [1, 2, { k: null }], t: true }, {}];
  const encode = values.map((v) => { const line = encodeFrame(v); return { json: JSON.stringify(v), line }; });
  const good = encodeFrame({ a: 1 });
  const lines: string[] = [
    good, good.replace(/\n$/, ''), good.replace(/\n$/, '\r\n'), encodeFrame({ u: 'héllo 🌍' }),
    '', 'garbage', `{"a":1}\t${hex8('{"a":1}').toUpperCase()}`, `{"a":1}\t${hex8('{"a":1}')}0`,
    good.slice(0, good.length - 5), `{"a":1}\t`, good.replace('{"a":1}', '{"a":2}'), `{"a":1}\tdeadbeef`,
    `[1]\t${hex8('[1]')}`, `null\t${hex8('null')}`, `"s"\t${hex8('"s"')}`, `1\t${hex8('1')}`, `{oops\t${hex8('{oops')}`,
  ];
  const decode = lines.map((line) => {
    const r = decodeFrame(line);
    return r.ok ? { line, ok: true } : { line, ok: false, reason: r.reason };
  });
  return { encode, decode };
}

function idVectors() {
  const sources: EventSource[] = [{ recordId: 'toolu_01' }, { recordId: '' }, { recordId: 'héllo' }, { hookSeq: 0 }, { hookSeq: 42 }];
  const eventIds: object[] = [];
  for (const app of ['claude', 'codex', 'cursor'] as App[]) {
    for (const event of ['PreToolUse', 'PostToolUse']) {
      for (const source of sources) eventIds.push({ app, sessionId: 's-1', event, source, id: eventId(app, 's-1', event, source) });
    }
  }
  const sessionKeys = (['claude', 'codex', 'cursor'] as App[]).flatMap((app) =>
    ['0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', 'sess with space', 'é'].map((sessionId) => ({ app, sessionId, key: sessionKey(app, sessionId) })));
  const worktreeIds = ['/', '/Users/fake/dev/repo', '/private/var/folders/x/T/aihub wt', '/Users/fake/Dévélop/日本'].map(
    (canonicalPath) => ({ canonicalPath, id: worktreeIdOfCanonical(canonicalPath) }));
  return { eventIds, sessionKeys, worktreeIds };
}

function ulidVectors() {
  const times = [0, 1, 31, 32, 1_700_000_000_123, 2 ** 48 - 1];
  return {
    encode: times.map((ms) => ({ ms, prefix: ulidTimePrefix(ms) })),
    decode: times.map((ms) => { const ulid = ulidTimePrefix(ms) + '0123456789ABCDEF'; return { ulid, ms: ulidTime(ulid) }; }),
  };
}

function pathVectors() {
  const home = '/tmp/vector hub';
  const p = hubPaths(home);
  const w = worktreeIdOfCanonical('/Users/fake/dev/repo');
  const k = sessionKey('claude', 's-1');
  const u = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const t = hubPaths(`${home}/`);
  return {
    home, paths: p, worktreeId: w, sessionKey: k, ulid: u,
    trailingSlash: { home: t.home, config: t.config, spoolFile: t.spoolFile, seen: t.seen },
    files: { lease: leaseFile(p, w), seen: seenFile(p, k), verified: verifiedFile(p, k), taint: taintFile(p, k), packet: packetFile(p, w), clone: cloneDir(p, k, u) },
  };
}

function pathclassVectors() {
  const home = '/Users/fake', hubHome = '/Users/fake/Library/Application Support/AIHub', cwd = '/Users/fake/dev/repo';
  const glob: Array<[string, string]> = [
    ['*.pem', 'server.pem'], ['*.pem', 'a/server.pem'], ['.env*', '.env'], ['.env*', '.env.local'], ['.env*', 'env'],
    ['.ENV*', '.env'], ['*.key', 'X.KEY'], ['**', 'a/b/c'], ['a/**', 'a/b/c'], ['a/**', 'a'], ['a/*/c', 'a/b/c'], ['a/*/c', 'a/b/x/c'],
    ['a/**/c', 'a/b/x/c'], ['?.txt', 'a.txt'], ['?.txt', '/.txt'], ['', ''], ['abc', 'abcd'], ['*', ''], ['é*', 'éa'], ['É*', 'éa'],
  ];
  const normalize: Array<[string, string]> = [
    ['.env', cwd], ['./a/../b', cwd], ['/a//b/./c/', cwd], ['../../..', '/a'], ['/x/../..', '/'], ['a b/c', '/r'], ['', '/r'],
  ];
  const classify = [
    '.env', '.env.example', 'src/app.ts', 'config/server.pem', 'keys/deploy.KEY', '/etc/hosts', '~/.ssh/id_ed25519',
    '~/.claude/projects', '~/.claude/projects/-x/abc.jsonl', '~/.claude/settings.json', '~/.codex/sessions/2026/11/11/r.jsonl',
    '~/.codex/state_5.sqlite', '~/.codex/config.toml', '~/.cursor/projects/p1/agent-transcripts/t/t.jsonl',
    '~/.cursor/projects/p1/other', `${hubHome}/spool/events.ndjson`, `${hubHome}`, '/Users/fake/Library/Application Support/AIHubX',
    '../../.claude/projects/x', '~/.CLAUDE/Projects/x', 'credentials', 'aws/credentials.json', 'notes/credentialsX',
  ];
  return {
    defaults: { secretPatterns: DEFAULT_SECRET_PATTERNS, restrictedPaths: DEFAULT_RESTRICTED_PATHS },
    home, hubHome, cwd,
    glob: glob.map(([pattern, subject]) => ({ pattern, subject, match: globMatch(pattern, subject) })),
    normalize: normalize.map(([path, base]) => ({ path, cwd: base, out: normalizePath(path, base) })),
    classify: classify.map((path) => ({ path, class: classifyPath(path, cwd, home, hubHome) })),
  };
}

function hubEventVectors() {
  const wt = worktreeIdOfCanonical('/Users/fake/dev/lab-repo') as WorktreeId;
  const events: HubEvent[] = [
    {
      v: 1, id: eventId('claude', 's-1', 'PreToolUse', { recordId: 'toolu_1' }) as EventId, at: 1_700_000_000_123, app: 'claude',
      session: { app: 'claude', sessionId: 's-1', transcriptPath: '/Users/fake/transcripts/s-1.jsonl' }, event: 'PreToolUse',
      worktree: wt, cwd: '/Users/fake/dev/lab-repo', tool: 'Edit', shape: ['tool_input.file_path:string', 'tool_name:string'],
      decision: 'allow', reason: null, paths: ['/Users/fake/dev/lab-repo/src/ünïcode "q".ts'],
      clone: `clones/${sessionKey('claude', 's-1')}/01ARZ3NDEKTSV4RRFFQ69G5FAV`, flags: ['stale-stat-only'], hook: { pid: 4242, durMs: 7 },
      agent: { pid: 4100, startMs: 1_699_999_990_456 },
    },
    {
      v: 1, id: eventId('codex', 's-2', 'SessionStart', { recordId: 'ulid:01ARZ3NDEKTSV4RRFFQ69G5FAV' }) as EventId, at: 1_700_000_000_999,
      app: 'codex', session: { app: 'codex', sessionId: 's-2', transcriptPath: null }, event: 'SessionStart', worktree: null,
      cwd: '/tmp/x\ty', tool: null, shape: [], decision: 'deny', reason: 'git-push-protected', paths: [], clone: null, flags: [],
      hook: { pid: 1, durMs: 0 }, agent: null,
    },
  ];
  return events.map((event) => ({ event, line: encodeFrame(event) }));
}

export function buildVectors(): Record<string, unknown> {
  return {
    'crc32.json': TEXTS.map((text) => ({ text, crc: hex8(text) })),
    'json-strings.json': [...TEXTS, '"quoted" \\ back/slash', '\u007f\u0080  ', '\b\f\n\r\t', '🌍'].map((s) => ({ s, json: JSON.stringify(s) })),
    'frame.json': frameVectors(),
    'ids.json': idVectors(),
    'ulid.json': ulidVectors(),
    'paths.json': pathVectors(),
    'pathclass.json': pathclassVectors(),
    'hubevent.json': hubEventVectors(),
    'shape.json': shapeVectors(),
  };
}

export const render = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes('--write')) { console.error('usage: node scripts/gen-vectors.ts --write'); process.exit(2); }
  mkdirSync(VECTOR_DIR, { recursive: true });
  for (const [name, v] of Object.entries(buildVectors())) writeFileSync(join(VECTOR_DIR, name), render(v));
  console.log(`wrote ${Object.keys(buildVectors()).length} vector files to testdata/vectors/`);
}
