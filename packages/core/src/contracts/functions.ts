// packages/core/src/contracts/functions.ts — THE function table (contract m10-functions.md draft v6). The MCP tool
// list, the `aihub` CLI command tree and the daemon RPC method set are generated from FUNCTIONS; nothing is hand-listed.
// Pure data + tiny helpers; no I/O.
import type { JsonSchema } from './json-schema.ts';

export const FUNCTIONS_CONTRACT = Object.freeze({ name: 'functions', version: 1 });

export type Surface = 'mcp' | 'cli' | 'app';
export type Owner = 'M7' | 'M8' | 'M9' | 'M10' | 'M11';
export type FnName = 'takeover_task' | 'verify_context' | 'search_history' | 'get_session' | 'get_plan'
  | 'explain_change' | 'timeline' | 'task_status' | 'record_decision' | 'worktree_status' | 'request_lease'
  | 'resolve_item' | 'health_check';

export type FnErrorCode = 'invalid-input' | 'policy-denied' | 'not-found' | 'gate-closed' | 'ambiguous-task' | 'no-task'
  | 'surface-not-allowed' | 'audit-failed' | 'unavailable' | 'daemon-unavailable' | 'internal';

/** CLI exit code per error code (contract §3). Success 0; degraded/refused result 20; unknown code 1. */
export const EXIT_CODES: Readonly<Record<FnErrorCode, number>> = Object.freeze({
  'invalid-input': 64, 'policy-denied': 10, 'not-found': 11, 'gate-closed': 12, 'ambiguous-task': 14, 'no-task': 15,
  'surface-not-allowed': 16, 'audit-failed': 17, 'unavailable': 18, 'daemon-unavailable': 69, 'internal': 70,
});
export const EXIT_DEGRADED = 20;
export const EXIT_UNKNOWN_ERROR = 1;
export const exitCodeFor = (code: string): number =>
  Object.hasOwn(EXIT_CODES, code) ? EXIT_CODES[code as FnErrorCode] : TRANSPORT_CODES.includes(code) ? 70 : EXIT_UNKNOWN_ERROR;
/** M3 transport codes (incl. m3 v7 `unauthenticated`: a component call without kernel peer credentials) and the
 *  client-side `bad-reply`: never shown to callers, mapped to `internal` (exit 70). */
export const TRANSPORT_CODES: readonly string[] = Object.freeze(['bad-request', 'unknown-method', 'too-large', 'unauthenticated', 'bad-reply']);

export const COMMON_ERRORS: readonly FnErrorCode[] = Object.freeze(['invalid-input', 'surface-not-allowed', 'internal', 'daemon-unavailable']);

export type CliKind = 'string' | 'int' | 'abspath' | 'app' | 'bool' | 'session-key' | 'const';
export interface CliArg { key: string; kind: CliKind; value?: unknown }
export interface CliSpec { path: string[]; positionals: (CliArg & { required: boolean; name: string })[]; flags: Record<string, CliArg> }

export interface FnRow {
  name: FnName; version: 1; description: string;
  cli: CliSpec;
  surfaces: readonly Surface[];
  content: boolean;          // returns content → audit record mandatory
  writes: boolean;           // needs DB/state writes → 'unavailable' in disk read-only mode
  owner: Owner;
  errors: readonly FnErrorCode[];   // function-specific (COMMON_ERRORS apply to every row)
  input: JsonSchema;
  output: JsonSchema;        // `data` of the envelope; top-level keys pinned (M10-owned non-content rows: strict)
  /** JSON-pointer patterns (`*` = every array element) of the content-bearing fields. A non-null value at any of them
   *  while no audit item is decided `content` is a handler bug → `internal` (M10 review I2). */
  contentFields: readonly string[];
}

// ---- shared schema pieces --------------------------------------------------------------------------------------
const APP: JsonSchema = { type: 'string', enum: ['claude', 'codex', 'cursor'] };
const SESSION_ID: JsonSchema = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' };
const ULID: JsonSchema = { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' };
const ABS: JsonSchema = { type: 'string', minLength: 1, maxLength: 1024, pattern: '^/' };
const REL: JsonSchema = { type: 'string', minLength: 1, maxLength: 1024, pattern: '^(?!\\./)(?!/)(?!.*(^|/)\\.\\.(/|$)).+$' };
const MS: JsonSchema = { type: 'integer', minimum: 0 };
const int = (minimum: number, maximum: number, dflt?: number): JsonSchema =>
  dflt === undefined ? { type: 'integer', minimum, maximum } : { type: 'integer', minimum, maximum, default: dflt };
const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema =>
  ({ type: 'object', properties, required, additionalProperties: false });
/** output objects: required keys pinned, unknown keys allowed (optional fields may be added inside a major) */
const out = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema =>
  ({ type: 'object', properties, required });
const strict = (properties: Record<string, JsonSchema>): JsonSchema =>
  ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const ANY: JsonSchema = {};
const NSTR: JsonSchema = { type: ['string', 'null'] };
const DECISION: JsonSchema = { type: 'string', enum: ['content', 'metadata-only'] };
const AT_SOURCE: JsonSchema = { type: 'string', enum: ['recorded', 'fallback'] };
const V1: JsonSchema = { const: 1 };
const list = (items: JsonSchema): JsonSchema => ({ type: 'array', items });

const WT = { '--worktree': { key: 'worktree', kind: 'abspath' as const } };
const SESS = { '--session': { key: 'sessionId', kind: 'string' as const } };
const ALL: readonly Surface[] = Object.freeze(['mcp', 'cli', 'app']);

const rows: FnRow[] = [
  {
    name: 'takeover_task', version: 1, owner: 'M9', content: true, writes: true, surfaces: ALL,
    contentFields: ['/briefing/text'],
    description: 'Take over the active task in a worktree: health check, live freshness, recovery, lease transfer, pinned snapshot and briefing.',
    cli: { path: ['takeover'], positionals: [], flags: { ...WT, ...SESS, '--to': { key: 'to', kind: 'app' }, '--max-bytes': { key: 'maxBytes', kind: 'int' } } },
    errors: ['no-task', 'ambiguous-task', 'audit-failed', 'unavailable'],
    input: obj({ worktree: ABS, to: APP, sessionId: SESSION_ID, maxBytes: int(1024, 65536) }),
    output: out(Object.fromEntries(['v', 'status', 'handoff', 'refusedBecause', 'health', 'freshness', 'recovery', 'briefing',
      'lease', 'snapshot', 'editGate', 'isolation', 'handoffId', 'auditId'].map((k) => [k, ANY]))),
  },
  {
    name: 'verify_context', version: 1, owner: 'M9', content: true, writes: true, surfaces: ALL,
    contentFields: ['/briefingDelta/text'],
    description: 'Re-run the freshness check for this worktree and return what changed since the briefing.',
    cli: { path: ['verify'], positionals: [], flags: { ...WT, ...SESS } },
    errors: ['no-task', 'ambiguous-task', 'audit-failed', 'unavailable'],
    input: obj({ worktree: ABS, sessionId: SESSION_ID }),
    output: out({ v: V1, freshness: ANY, health: ANY, verifiedWritten: { type: 'boolean' },
      blockedBy: list({ type: 'string' }), briefingDelta: { type: ['object', 'null'] } }),
  },
  {
    name: 'search_history', version: 1, owner: 'M10', content: true, writes: false, surfaces: ALL,
    contentFields: ['/hits/*/snippet'],
    description: 'Full-text search over hub history the caller may read (redacted). Records the caller may not read are not returned or counted.',
    cli: { path: ['search'], positionals: [{ name: 'QUERY', key: 'query', kind: 'string', required: true }],
      flags: { '--app': { key: 'app', kind: 'app' }, ...SESS, '--since': { key: 'since', kind: 'int' }, '--limit': { key: 'limit', kind: 'int' } } },
    errors: ['gate-closed', 'audit-failed'],
    input: obj({ query: { type: 'string', minLength: 1, maxLength: 512 }, app: APP, sessionId: SESSION_ID, since: MS, limit: int(1, 100, 20) }, ['query']),
    output: out({ v: V1, truncated: { type: 'boolean' }, hits: list(out({ app: APP, sessionId: SESSION_ID, recordId: { type: 'string' },
      offset: { type: 'integer' }, at: MS, atSource: AT_SOURCE, kind: { type: 'string' }, snippet: { type: 'string' } })) }),
  },
  {
    name: 'get_session', version: 1, owner: 'M10', content: true, writes: false, surfaces: ALL,
    contentFields: ['/records/*/text'],
    description: 'Metadata and records of one session, filtered by project policy, taint and releases (redacted).',
    cli: { path: ['session'], positionals: [{ name: 'APP:ID', key: 'session', kind: 'session-key', required: true }],
      flags: { '--from-offset': { key: 'fromOffset', kind: 'int' }, '--limit': { key: 'limit', kind: 'int' }, '--tool-output': { key: 'toolOutput', kind: 'bool' } } },
    errors: ['not-found', 'policy-denied', 'gate-closed', 'audit-failed'],
    input: obj({ app: APP, sessionId: SESSION_ID, fromOffset: { type: 'integer', minimum: 0, default: 0 }, limit: int(1, 500, 100),
      toolOutput: { type: 'boolean', default: false } }, ['app', 'sessionId']),
    output: out({ v: V1, nextOffset: { type: 'integer', minimum: 0 }, truncated: { type: 'boolean' },
      session: out({ app: APP, sessionId: SESSION_ID, state: { type: 'string' }, worktree: NSTR, branch: NSTR, firstSeenAt: MS,
        lastActivityAt: MS, endedAt: { type: ['integer', 'null'] }, access: { type: 'string' }, tainted: { type: 'boolean' }, isolation: { type: 'string' } }),
      records: list(out({ recordId: { type: 'string' }, offset: { type: 'integer' }, at: MS, atSource: AT_SOURCE, kind: { type: 'string' },
        text: NSTR, decision: DECISION, reason: NSTR })) }),
  },
  {
    name: 'get_plan', version: 1, owner: 'M8', content: true, writes: false, surfaces: ALL,
    contentFields: ['/plan/steps/*/text', '/task/title', '/task/ticket'],   // M8 v2 shapes; re-pin when final (R7)
    description: 'The current plan of the active task, with provenance and state per step.',
    cli: { path: ['plan'], positionals: [], flags: { ...WT, '--task': { key: 'taskId', kind: 'string' } } },
    errors: ['no-task', 'ambiguous-task', 'not-found', 'audit-failed'],
    input: obj({ worktree: ABS, taskId: ULID }),
    output: out({ v: V1, task: ANY, plan: { type: ['object', 'null'] } }),
  },
  {
    name: 'explain_change', version: 1, owner: 'M7', content: true, writes: false, surfaces: ALL,
    contentFields: ['/changes/*/diff'],
    description: 'Who changed a file and when (attribution, reverts, conflicts), with same-project diffs.',
    cli: { path: ['explain'], positionals: [{ name: 'PATH', key: 'path', kind: 'string', required: true }],
      flags: { ...WT, '--since': { key: 'since', kind: 'int' }, '--limit': { key: 'limit', kind: 'int' } } },
    errors: ['not-found', 'policy-denied', 'audit-failed'],
    input: obj({ path: REL, worktree: ABS, since: MS, limit: int(1, 200, 50) }, ['path']),
    output: out({ v: V1, path: { type: 'string' }, truncated: { type: 'boolean' }, changes: list(out({ at: MS, change: { type: 'string' },
      source: ANY, confidence: { type: 'string' }, revertOf: ANY, conflict: ANY, snapshot: NSTR, diff: NSTR, decision: DECISION, reason: NSTR })) }),
  },
  {
    name: 'timeline', version: 1, owner: 'M7', content: true, writes: false, surfaces: ALL,
    contentFields: ['/entries/*/summary'],
    description: 'Actions in a worktree over time, with the agent that performed each.',
    cli: { path: ['timeline'], positionals: [], flags: { ...WT, '--since': { key: 'since', kind: 'int' }, '--until': { key: 'until', kind: 'int' },
      '--limit': { key: 'limit', kind: 'int' }, '--cursor': { key: 'cursor', kind: 'string' } } },
    errors: ['not-found', 'audit-failed'],
    input: obj({ worktree: ABS, since: MS, until: MS, limit: int(1, 500, 100), cursor: { type: 'string', maxLength: 128 } }),
    output: out({ v: V1, nextCursor: NSTR, truncated: { type: 'boolean' }, entries: list(out({ at: MS, atSource: AT_SOURCE, app: { type: ['string', 'null'] },   // v6: sourceless attributions
      sessionId: NSTR, kind: { type: 'string' }, tool: NSTR, paths: list({ type: 'string' }), summary: NSTR, decision: DECISION, reason: NSTR })) }),
  },
  {
    name: 'task_status', version: 1, owner: 'M8', content: true, writes: false, surfaces: ALL,
    contentFields: ['/items/*/text', '/items/*/title', '/task/title', '/task/ticket'],   // M8 v2 shapes; re-pin when final (R7)
    description: 'Ledger of the active task: done / probably done / uncertain / remaining items with provenance.',
    cli: { path: ['status'], positionals: [], flags: { ...WT, '--task': { key: 'taskId', kind: 'string' } } },
    errors: ['no-task', 'ambiguous-task', 'not-found', 'audit-failed'],
    input: obj({ worktree: ABS, taskId: ULID }),
    output: out({ v: V1, task: ANY, items: list(ANY), lease: ANY,
      counts: out({ done: { type: 'integer' }, probablyDone: { type: 'integer' }, uncertain: { type: 'integer' }, remaining: { type: 'integer' } }) }),
  },
  {
    name: 'record_decision', version: 1, owner: 'M8', content: false, writes: true, surfaces: ALL,
    contentFields: [],
    description: 'Record a decision for the active task (provenance: declared).',
    cli: { path: ['decide'], positionals: [{ name: 'TEXT', key: 'text', kind: 'string', required: true }],
      flags: { ...WT, ...SESS, '--supersedes': { key: 'supersedes', kind: 'string' } } },
    errors: ['no-task', 'ambiguous-task', 'not-found', 'unavailable'],
    input: obj({ text: { type: 'string', minLength: 1, maxLength: 2000 }, worktree: ABS, supersedes: ULID, sessionId: SESSION_ID }, ['text']),
    output: strict({ v: V1, itemId: ULID, task: { type: 'string' }, provenance: { const: 'declared' } }),
  },
  {
    name: 'worktree_status', version: 1, owner: 'M11', content: false, writes: false, surfaces: ALL,
    contentFields: [],
    description: 'Worktrees of the repository with branch, task, lease holder and overlap warnings (metadata only).',
    cli: { path: ['worktrees'], positionals: [], flags: { '--repo': { key: 'repo', kind: 'abspath' } } },
    errors: ['not-found'],
    input: obj({ repo: ABS }),
    output: strict({ v: V1, worktrees: list(strict({ path: { type: 'string' }, worktreeId: { type: 'string' }, branch: NSTR, head: NSTR,
      dirty: { type: 'boolean' }, task: NSTR, lease: ANY, overlaps: list({ type: 'string' }) })) }),
  },
  {
    name: 'request_lease', version: 1, owner: 'M11', content: false, writes: true, surfaces: ALL,
    contentFields: [],
    description: 'Request the write lease of a worktree for the calling session; --force (terminal user only) releases the current lease.',
    cli: { path: ['lease', 'request'], positionals: [], flags: { ...WT, ...SESS, '--force': { key: 'force', kind: 'bool' } } },
    errors: ['not-found', 'unavailable'],
    // `force`: user-only force release (M11 D15 follow-up). Any agent caller → policy-denied (audited), shown as not-found.
    input: obj({ worktree: ABS, sessionId: SESSION_ID, force: { type: 'boolean', default: false } }),
    output: out({ granted: { type: 'boolean' } }),
  },
  {
    name: 'resolve_item', version: 1, owner: 'M8', content: false, writes: true, surfaces: ALL,
    contentFields: [],
    description: 'Mark an uncertain work item as resolved or explicitly deferred (needed before the first edit).',
    cli: { path: ['resolve'], positionals: [{ name: 'ITEM', key: 'itemId', kind: 'string', required: true }],
      flags: { '--resolved': { key: 'resolution', kind: 'const', value: 'resolved' }, '--deferred': { key: 'resolution', kind: 'const', value: 'deferred' },
        '--note': { key: 'note', kind: 'string' }, ...SESS } },
    errors: ['not-found', 'unavailable'],
    input: obj({ itemId: ULID, resolution: { type: 'string', enum: ['resolved', 'deferred'] }, note: { type: 'string', maxLength: 500 }, sessionId: SESSION_ID },
      ['itemId', 'resolution']),
    output: strict({ v: V1, itemId: ULID, resolution: { type: 'string' }, blockedBy: list({ type: 'string' }), verifiedWritten: { type: 'boolean' } }),
  },
  {
    name: 'health_check', version: 1, owner: 'M9', content: false, writes: false, surfaces: ALL,
    contentFields: [],
    description: 'Connection Health Check (hooks, MCP connectivity, context freshness) for an app in a worktree.',
    cli: { path: ['health'], positionals: [], flags: { '--app': { key: 'app', kind: 'app' }, ...WT } },
    errors: [],
    input: obj({ app: APP, worktree: ABS }),
    output: out({ v: V1, app: APP, overall: { type: 'string', enum: ['ok', 'degraded'] }, checks: list(out({ id: { type: 'string' },
      required: { type: 'boolean' }, status: { type: 'string', enum: ['ok', 'failed', 'not-applicable'] }, evidence: { type: 'string' }, reason: NSTR })),
      worktreeId: { type: 'string' }, failed: list({ type: 'string' }), checkedAt: MS }),
  },
];

export const FUNCTIONS: readonly FnRow[] = Object.freeze(rows);
export const FUNCTION_BY_NAME: ReadonlyMap<string, FnRow> = new Map(rows.map((r) => [r.name, r]));

/** RPC method of a table function on the daemon socket (m3-interfaces v4 §1 component methods): `fn.<camelVerb>`. */
export const FN_COMPONENT = 'fn';
export const rpcMethodOf = (name: string): string =>
  `${FN_COMPONENT}.${name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())}`;
export const MCP_HELLO_METHOD = 'fn.mcpHello';

/** Contract §5a (coordinator ruling, fix round 2): component methods other milestones may register on the socket.
 *  M10's guardComponents WRAPS each one (identity from the peer, caller project, same-project inputs, output check):
 *  - agent-read: any caller; no caller project → not-found; every path input in the caller project; output entries
 *    carrying `worktree`/`worktreePath`/`repoId` must be in the caller project (else internal).
 *  - agent-write: as agent-read, and the caller must be a proven agent or user (no unknown-agent).
 *  - hub-internal: refused for every caller until its gate opens; then only the named hub binary of a proven agent. */
export type ComponentMethodKind = 'agent-read' | 'agent-write' | 'hub-internal';
export interface ComponentMethodRule { kind: ComponentMethodKind; owner: 'M4' | 'M6' | 'M9'; pathParams: readonly string[];
  repoParams: readonly string[]; gate: string | null; reason: string;
  /** [appKey, sessionIdKey]: the named session must belong to the caller project; a session of another project and an
   *  unknown session answer identically (`not-found`), so the method is no cross-project existence oracle (§5a). */
  sessionParams?: readonly [string, string] }
export const COMPONENT_METHODS: Readonly<Record<string, ComponentMethodRule>> = Object.freeze({
  'snapshots.list': { kind: 'agent-read', owner: 'M6', pathParams: ['worktree'], repoParams: ['repoId'], gate: null,
    reason: 'snapshot catalog of the caller project only' },
  'snapshots.report': { kind: 'agent-read', owner: 'M6', pathParams: [], repoParams: [], gate: null,
    reason: 'one snapshot report; M6 returns not-found unless the snapshot is in the caller project (output re-checked)' },
  'takeover.healthCheck': { kind: 'agent-read', owner: 'M9', pathParams: ['worktreePath'], repoParams: [], gate: null,
    reason: 'health report of a caller-project worktree; no content, no writes' },
  'snapshots.capture': { kind: 'agent-write', owner: 'M6', pathParams: ['worktreePath'], repoParams: [], gate: null,
    reason: 'capture of a caller-project worktree, attributed to the derived caller; never pins; quota-bounded (re-review R9)' },
  'snapshots.sync': { kind: 'hub-internal', owner: 'M6', pathParams: ['worktreePath'], repoParams: [], gate: 'risky-snapshot-then-allow',
    reason: 'M6 §9 hook sync; refused for every caller until Nilay approves the risky snapshot-then-allow switch' },
  'drift.check': { kind: 'agent-read', owner: 'M4', pathParams: [], repoParams: [], gate: null, sessionParams: ['app', 'sessionId'],
    reason: 'M4 format-drift flag {restricted} of one caller-project session; other/unknown session → not-found (m10 v6 §5a)' },
});

/** Contract §5a: the COMPLETE set of methods any component may register on the daemon socket. Every other name —
 *  from any component — fails the daemon start. Human-only actions are not on the socket at all. */
export const SOCKET_ALLOWLIST: ReadonlySet<string> = new Set([
  'ping', 'status', 'whoami',                         // M3 transport (v6 `whoami` returns the caller's own ctx only)
  ...rows.map((r) => rpcMethodOf(r.name)),             // table functions, all through invoke
  MCP_HELLO_METHOD,                                    // M10 internal, proven aihub-mcp peers only
  ...Object.keys(COMPONENT_METHODS),                   // wrapped by guardComponents (identity + project + output)
]);

/** Names that must never be MCP tools nor daemon RPC methods (contract §5). */
export const NEVER_EXPOSED = Object.freeze(['history_enable', 'history_disable', 'release_grant', 'release_revoke',
  'restore_preview', 'restore_apply', 'snapshot_pin', 'snapshot_unpin', 'daemon_install', 'daemon_uninstall', 'confirm_item',
  'install_plan', 'install_apply', 'install_uninstall', 'install_restore'] as const);
/** RPC methods that exist but are not table functions. */
export const NON_TABLE_RPC = Object.freeze(['ping', 'status', 'whoami', 'mcp_hello', 'fn.mcpHello'] as const);
/** Socket method names other milestones have proposed for human-only or identity-free actions (M6 v1 §8, M9 v1 §7,
 *  M3 v4 namespacing variants). The allowlist test proves none of them can be registered. */
export const FORBIDDEN_SOCKET_METHODS = Object.freeze(['snapshot_pin', 'snapshot_unpin', 'restore_preview', 'restore_apply',
  'snapshots.pin', 'snapshots.unpin', 'snapshots.restorePreview', 'snapshots.restoreApply', 'snapshots.restore-apply',
  'takeover_task', 'takeover.takeoverTask', 'takeover.run', 'history.enable', 'release.grant', 'ledger.confirmItem',
  'install.apply', 'snapshots.snapshotUnpin', 'snapshots.unpin', 'takeover.verifyContext', 'snapshots.restore'] as const);
/** CLI roots owned by other code paths — dispatched in main.ts by their owners: daemon (M3), history + release + policy (M5),
 *  restore + snapshot (M6), confirm (M8), install (M12). Never generated here. */
export const RESERVED_CLI_ROOTS = Object.freeze(['daemon', 'history', 'release', 'policy', 'restore', 'snapshot', 'confirm', 'install', 'worktree'] as const);
