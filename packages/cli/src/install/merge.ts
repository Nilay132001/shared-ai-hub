// packages/cli/src/install/merge.ts — pure additive merge (12.2) and entry-level uninstall (12.3) over file TEXTS.
// No I/O here: the caller reads files, shows the dry run, and writes only after approval. Every change is a text
// splice (json-span.ts) or the delimited TOML block (toml-block.ts); nothing a user wrote is edited, reordered or removed.
import { createHash } from 'node:crypto';
import { addMember, appendArrayItem, at, canonical, JsonSyntaxError, parseJson, pointerOf, removeChild, styleOf, type JNode, type Style } from './json-span.ts';
import { appendBlock, blockConflicts, codexBlock, removeBlock, scanToml, TomlScanError } from './toml-block.ts';
import { hookGroup, hookLine, HOOK_EVENTS, mcpServer, MCP_NAME, TARGETS, type TargetId } from './entries.ts';

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

export type ManifestEntry =
  | { kind: 'hook'; app: 'claude' | 'codex'; event: string; pointer: string; command: string; entrySha256: string; createdContainers: string[] }
  | { kind: 'mcp'; pointer: string; name: string; entrySha256: string; createdContainers: string[] }
  | { kind: 'toml-block'; name: string; prefix: string; blockSha256: string };

export interface Insertion { pointer: string; text: string }
export interface FilePlan {
  target: TargetId; format: 'json' | 'toml'; existedBefore: boolean;
  before: string | null; after: string; entries: ManifestEntry[]; insertions: Insertion[];
}
export type Conflict = { target: TargetId; reason: string };
export type InstallPlan = { ok: true; files: FilePlan[] } | { ok: false; conflicts: Conflict[] };

export interface InstallInput { hookBinary: string; mcpBinary: string; files: Partial<Record<TargetId, string | null>> }

class Refuse extends Error {}

/** Records which text a splice added (insertion-only edit: common prefix + common suffix). */
function inserted(before: string, after: string): string {
  let p = 0;
  while (p < before.length && before[p] === after[p]) p++;
  let s = 0;
  while (s < before.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  return after.slice(p, after.length - s);
}

function asContainer(root: JNode, pointer: string, kind: 'object' | 'array'): JNode | undefined {
  const n = at(root, pointer);
  if (n !== undefined && n.kind !== kind) throw new Refuse(`${pointer || '/'} is not an ${kind}`);
  return n;
}

/** Ensures object members along `keys` exist (creating `{}` or a final `[]`); returns the pointers it created. */
function ensurePath(text: string, keys: string[], leaf: 'object' | 'array', style: Style): { text: string; created: string[] } {
  const created: string[] = [];
  for (let k = 1; k <= keys.length; k++) {
    const root = parseJson(text);
    const p = pointerOf(...keys.slice(0, k));
    const kind = k === keys.length ? leaf : 'object';
    if (asContainer(root, p, kind) !== undefined) continue;
    const parent = asContainer(root, pointerOf(...keys.slice(0, k - 1)), 'object')!;
    text = addMember(text, parent, keys[k - 1], kind === 'array' ? [] : {}, style);
    created.push(p);
  }
  return { text, created };
}

function planJson(target: TargetId, original: string | null, input: InstallInput): FilePlan {
  let text = original ?? '{}\n';
  let root: JNode;
  try { root = parseJson(text); } catch (e) { throw new Refuse(e instanceof JsonSyntaxError ? e.message : 'unreadable JSON'); }
  if (root.kind !== 'object') throw new Refuse('top level is not an object');
  const style: Style = original === null ? 'pretty' : styleOf(original);   // keep a one-line file on one line
  const entries: ManifestEntry[] = [];
  const insertions: Insertion[] = [];
  const push = (pointer: string, before: string): void => { insertions.push({ pointer, text: inserted(before, text) }); };

  if (target === 'claude-settings' || target === 'codex-hooks') {
    const app = target === 'claude-settings' ? 'claude' : 'codex';
    for (const event of HOOK_EVENTS[app]) {
      const command = hookLine(input.hookBinary, app, event)!;
      const existing = at(parseJson(text), pointerOf('hooks', event));
      if (existing?.kind === 'array' && existing.items.some((x) => canonical(text, x).includes(JSON.stringify(command).slice(1, -1)))) {
        throw new Refuse(`an aihub hook for ${event} is already present without a manifest`);
      }
      const before = text;
      const ens = ensurePath(text, ['hooks', event], 'array', style);
      text = ens.text;
      const group = hookGroup(input.hookBinary, app, event);
      text = appendArrayItem(text, at(parseJson(text), pointerOf('hooks', event))!, group, style);
      const pointer = pointerOf('hooks', event);
      entries.push({ kind: 'hook', app, event, pointer, command, entrySha256: sha256(JSON.stringify(group)), createdContainers: ens.created });
      push(pointer, before);
    }
  } else if (target === 'cursor-mcp') {
    const servers = asContainer(parseJson(text), pointerOf('mcpServers'), 'object');
    if (servers && servers.kind === 'object' && servers.members.some((m) => m.key === MCP_NAME)) throw new Refuse(`mcpServers.${MCP_NAME} already exists`);
    const before = text;
    const ens = ensurePath(text, ['mcpServers'], 'object', style);
    text = ens.text;
    const value = mcpServer(input.mcpBinary, 'cursor');
    text = addMember(text, at(parseJson(text), pointerOf('mcpServers'))!, MCP_NAME, value, style);
    entries.push({ kind: 'mcp', pointer: pointerOf('mcpServers'), name: MCP_NAME, entrySha256: sha256(JSON.stringify(value)), createdContainers: ens.created });
    push(pointerOf('mcpServers', MCP_NAME), before);
  }
  parseJson(text);   // the result must still be strict JSON
  return { target, format: 'json', existedBefore: original !== null, before: original, after: text, entries, insertions };
}

function planToml(original: string | null, input: InstallInput): FilePlan {
  const text = original ?? '';
  let conflicts: string[];
  try { conflicts = blockConflicts(scanToml(text)); } catch (e) { throw new Refuse(e instanceof TomlScanError ? e.message : 'unreadable TOML'); }
  if (conflicts.length > 0) throw new Refuse(conflicts.join(', '));
  const r = appendBlock(text, codexBlock(input.mcpBinary));
  return {
    target: 'codex-config', format: 'toml', existedBefore: original !== null, before: original, after: r.text,
    entries: [{ kind: 'toml-block', name: MCP_NAME, prefix: r.prefix, blockSha256: r.blockSha256 }],
    insertions: [{ pointer: '(end of file)', text: r.prefix + r.block }],
  };
}

/** The targets AI Hub writes. `cursor-hooks` is inventoried only: Cursor hooks are BLOCKED. */
export const WRITE_TARGETS: readonly TargetId[] = ['claude-settings', 'codex-hooks', 'codex-config', 'cursor-mcp'];

export function planInstall(input: InstallInput): InstallPlan {
  if (!input.hookBinary.startsWith('/') || !input.mcpBinary.startsWith('/')) throw new Error('binary paths must be absolute');
  const files: FilePlan[] = [];
  const conflicts: Conflict[] = [];
  for (const target of WRITE_TARGETS) {
    const original = input.files[target] ?? null;
    try {
      files.push(TARGETS[target].format === 'toml' ? planToml(original, input) : planJson(target, original, input));
    } catch (e) {
      if (!(e instanceof Refuse)) throw e;
      conflicts.push({ target, reason: e.message });
    }
  }
  return conflicts.length > 0 ? { ok: false, conflicts } : { ok: true, files };
}

// ---- uninstall -------------------------------------------------------------------------------------------------------

export type EntryOutcome = { entry: ManifestEntry; status: 'removed' | 'removed-displaced' | 'absent' | 'modified' | 'ambiguous' | 'keys-after-block' | 'invalid'; detail: string | null };
export interface UninstallFileResult { after: string; outcomes: EntryOutcome[]; containersRemoved: string[] }

function removeJsonEntry(text: string, e: Extract<ManifestEntry, { kind: 'hook' | 'mcp' }>): { text: string; outcome: EntryOutcome } {
  const root = parseJson(text);
  const c = at(root, e.pointer);
  const mark = e.kind === 'hook' ? JSON.stringify(e.command).slice(1, -1) : null;
  if (e.kind === 'hook') {
    if (c?.kind !== 'array') return { text, outcome: { entry: e, status: 'absent', detail: null } };
    // M12R-I3: more than one group matching the hash or carrying the command mark → ambiguous, nothing removed
    const hits = c.items.filter((x) => sha256(canonical(text, x)) === e.entrySha256 || canonical(text, x).includes(mark!)).length;
    if (hits > 1) return { text, outcome: { entry: e, status: 'ambiguous', detail: `${hits} AI Hub hook groups match; left in place` } };
    const k = c.items.findIndex((x) => sha256(canonical(text, x)) === e.entrySha256);
    if (k >= 0) return { text: removeChild(text, c, k), outcome: { entry: e, status: 'removed', detail: null } };
    const edited = c.items.some((x) => canonical(text, x).includes(mark!));
    return { text, outcome: { entry: e, status: edited ? 'modified' : 'absent', detail: edited ? 'hook group edited after install; left in place' : null } };
  }
  if (c?.kind !== 'object') return { text, outcome: { entry: e, status: 'absent', detail: null } };
  const k = c.members.findIndex((m) => m.key === e.name);
  if (k < 0) return { text, outcome: { entry: e, status: 'absent', detail: null } };
  if (sha256(canonical(text, c.members[k].value)) !== e.entrySha256) {
    return { text, outcome: { entry: e, status: 'modified', detail: `${e.name} edited after install; left in place` } };
  }
  return { text: removeChild(text, c, k), outcome: { entry: e, status: 'removed', detail: null } };
}

export function planUninstall(format: 'json' | 'toml', current: string, entries: ManifestEntry[]): UninstallFileResult {
  const outcomes: EntryOutcome[] = [];
  const containersRemoved: string[] = [];
  let text = current;
  if (format === 'toml') {
    for (const e of entries) {
      if (e.kind !== 'toml-block') throw new Error('json entry in a toml file');
      const r = removeBlock(text, e.blockSha256, e.prefix);
      text = r.text;
      outcomes.push({ entry: e, status: r.status === 'invalid-toml' ? 'invalid' : r.status, detail: 'detail' in r ? r.detail : null });
    }
    return { after: text, outcomes, containersRemoved };
  }
  try { parseJson(text); } catch (e) {
    return { after: text, outcomes: entries.map((entry) => ({ entry, status: 'invalid' as const, detail: (e as Error).message })), containersRemoved };
  }
  for (const e of entries) {
    if (e.kind === 'toml-block') throw new Error('toml entry in a json file');
    const r = removeJsonEntry(text, e);
    text = r.text;
    outcomes.push(r.outcome);
  }
  // M12R-I3: any ambiguous entry leaves the whole file byte-identical (no partial uninstall of a JSON file)
  if (outcomes.some((o) => o.status === 'ambiguous')) {
    return { after: current, containersRemoved, outcomes: outcomes.map((o) => (o.status === 'removed' || o.status === 'removed-displaced'
      ? { ...o, status: 'ambiguous' as const, detail: 'not removed: another AI Hub entry in this file is ambiguous' } : o)) };
  }
  // containers AI Hub created are removed only when they are empty now (deepest first)
  const created = [...new Set(entries.flatMap((e) => (e.kind === 'toml-block' ? [] : e.createdContainers)))]
    .sort((a, b) => b.split('/').length - a.split('/').length);
  for (const p of created) {
    const root = parseJson(text);
    const n = at(root, p);
    if (!n || (n.kind === 'object' ? n.members.length : n.kind === 'array' ? n.items.length : 1) !== 0) continue;
    const keys = p.split('/').slice(1);
    const parent = at(root, keys.length === 1 ? '' : p.slice(0, p.lastIndexOf('/')))!;
    if (parent.kind !== 'object') continue;
    const k = parent.members.findIndex((m) => m.value === n);
    text = removeChild(text, parent, k);
    containersRemoved.push(p);
  }
  return { after: text, outcomes, containersRemoved };
}
