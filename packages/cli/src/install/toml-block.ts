// packages/cli/src/install/toml-block.ts — the delimited AI Hub block in ~/.codex/config.toml (spec §10). TOML is NEVER
// re-serialised: install appends one text block, uninstall removes that exact span. A small line lexer (strings,
// multi-line strings, comments, brackets) finds table headers and top-level keys so a conflicting file is refused
// instead of being made invalid. It is not a TOML parser and never rewrites anything it reads.
import { createHash } from 'node:crypto';

export const BLOCK_START = '# >>> aihub >>>';
export const BLOCK_END = '# <<< aihub <<<';
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

export interface TomlScan {
  headers: { path: string[]; array: boolean; line: number }[];
  /** keys defined by `key = value` lines, as full dotted paths (table path + key path) */
  keys: { path: string[]; line: number }[];
  /** 0-based line numbers of lines that are exactly a marker, outside strings */
  startMarkers: number[]; endMarkers: number[];
}

export class TomlScanError extends Error {
  readonly line: number;
  constructor(msg: string, line: number) { super(`${msg} (line ${line + 1})`); this.name = 'TomlScanError'; this.line = line; }
}

const BARE = /^[A-Za-z0-9_-]+/;

/** Parses a key path like `a."b.c".'d'` starting at `s[i]`; returns the segments and the index after it. */
function keyPath(s: string, i: number, line: number): { path: string[]; next: number } {
  const path: string[] = [];
  for (;;) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] === '"') {
      const m = /^"(?:[^"\\]|\\.)*"/.exec(s.slice(i));
      if (!m) throw new TomlScanError('bad quoted key', line);
      try {
        path.push(JSON.parse(m[0].replace(/\\U([0-9a-fA-F]{8})/g, (_x, h: string) => JSON.stringify(String.fromCodePoint(parseInt(h, 16))).slice(1, -1))) as string);
      } catch { throw new TomlScanError('unsupported escape in quoted key', line); }
      i += m[0].length;
    } else if (s[i] === "'") {
      const e = s.indexOf("'", i + 1);
      if (e < 0) throw new TomlScanError('bad literal key', line);
      path.push(s.slice(i + 1, e)); i = e + 1;
    } else {
      const m = BARE.exec(s.slice(i));
      if (!m) throw new TomlScanError('bad key', line);
      path.push(m[0]); i += m[0].length;
    }
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] === '.') { i++; continue; }
    return { path, next: i };
  }
}

export function scanToml(text: string): TomlScan {
  const lines = text.split('\n');
  const out: TomlScan = { headers: [], keys: [], startMarkers: [], endMarkers: [] };
  let table: string[] = [];
  let ml: '"""' | "'''" | null = null;   // open multi-line string delimiter
  let depth = 0;                          // open [ / { inside a value that spans lines
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n].endsWith('\r') ? lines[n].slice(0, -1) : lines[n];
    let i = 0;
    const atValueStart = ml === null && depth === 0;
    if (atValueStart) {
      const t = raw.trim();
      if (t === BLOCK_START) { out.startMarkers.push(n); continue; }
      if (t === BLOCK_END) { out.endMarkers.push(n); continue; }
      while (raw[i] === ' ' || raw[i] === '\t') i++;
      if (i === raw.length || raw[i] === '#') continue;
      if (raw[i] === '[') {
        const array = raw[i + 1] === '[';
        const kp = keyPath(raw, i + (array ? 2 : 1), n);
        const close = array ? ']]' : ']';
        if (!raw.startsWith(close, kp.next)) throw new TomlScanError('bad table header', n);
        const rest = raw.slice(kp.next + close.length).trim();
        if (rest !== '' && !rest.startsWith('#')) throw new TomlScanError('text after table header', n);
        table = kp.path;
        out.headers.push({ path: kp.path, array, line: n });
        continue;
      }
      const kp = keyPath(raw, i, n);
      if (raw[kp.next] !== '=') throw new TomlScanError('expected =', n);
      out.keys.push({ path: [...table, ...kp.path], line: n });
      i = kp.next + 1;
    }
    // lex the rest of the line as (part of) a value
    while (i < raw.length) {
      if (ml !== null) {
        const e = raw.indexOf(ml, i);
        if (e < 0) { i = raw.length; break; }
        if (ml === '"""') { let b = 0; for (let k = e - 1; k >= i && raw[k] === '\\'; k--) b++; if (b % 2 === 1) { i = e + 1; continue; } }
        i = e + 3; while (raw[i] === ml[0]) i++;   // up to two extra quotes belong to the string
        ml = null; continue;
      }
      const c = raw[i];
      if (c === '#') break;
      if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) { ml = raw.startsWith('"""', i) ? '"""' : "'''"; i += 3; continue; }
      if (c === '"') { const m = /^"(?:[^"\\]|\\.)*"/.exec(raw.slice(i)); if (!m) throw new TomlScanError('unterminated string', n); i += m[0].length; continue; }
      if (c === "'") { const e = raw.indexOf("'", i + 1); if (e < 0) throw new TomlScanError('unterminated literal string', n); i = e + 1; continue; }
      if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') { depth--; if (depth < 0) throw new TomlScanError('unbalanced bracket', n); }
      i++;
    }
  }
  if (ml !== null) throw new TomlScanError('unterminated multi-line string', lines.length - 1);
  if (depth !== 0) throw new TomlScanError('unterminated array or inline table', lines.length - 1);
  return out;
}

/** TOML basic string. */
export function tomlString(s: string): string {
  return `"${s.replace(/[\\"]/g, '\\$&').replace(/[\u0000-\u001f\u007f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;
}

/** The block text, byte-stable for the same binary path (no time, id or per-run value). */
export function codexBlock(mcpBinary: string): string {
  return [
    BLOCK_START,
    '# Managed by AI Hub. "aihub install uninstall" removes this block; edits inside it are reported, never merged.',
    '[mcp_servers.aihub]',
    `command = ${tomlString(mcpBinary)}`,
    'args = ["--client", "codex"]',
    BLOCK_END,
    '',
  ].join('\n');
}

export type BlockConflict = 'markers-present' | 'aihub-server-defined' | 'mcp-servers-not-a-table';

export function blockConflicts(scan: TomlScan): BlockConflict[] {
  const c = new Set<BlockConflict>();
  if (scan.startMarkers.length > 0 || scan.endMarkers.length > 0) c.add('markers-present');
  const isAihub = (p: string[]) => p[0] === 'mcp_servers' && p[1] === 'aihub';
  if (scan.headers.some((h) => isAihub(h.path)) || scan.keys.some((k) => isAihub(k.path))) c.add('aihub-server-defined');
  // `mcp_servers = {…}` / `mcp_servers = […]` or `[[mcp_servers]]` make a later `[mcp_servers.aihub]` invalid TOML
  if (scan.keys.some((k) => k.path.length === 1 && k.path[0] === 'mcp_servers')) c.add('mcp-servers-not-a-table');
  if (scan.headers.some((h) => h.array && h.path.length === 1 && h.path[0] === 'mcp_servers')) c.add('mcp-servers-not-a-table');
  return [...c];
}

export interface AppendResult { text: string; prefix: string; block: string; blockSha256: string }

/** Appends the block. `prefix` (recorded in the manifest) is what separates it from the user's last byte. */
export function appendBlock(original: string, block: string): AppendResult {
  const conflicts = blockConflicts(scanToml(original));
  if (conflicts.length > 0) throw new Error(`config.toml conflicts: ${conflicts.join(', ')}`);
  const prefix = original === '' ? '' : original.endsWith('\n') ? '\n' : '\n\n';
  return { text: original + prefix + block, prefix, block, blockSha256: sha256(block) };
}

export type RemoveOutcome =
  | { status: 'removed' | 'removed-displaced'; text: string }
  | { status: 'absent'; text: string }
  | { status: 'modified' | 'ambiguous' | 'keys-after-block' | 'invalid-toml'; text: string; detail: string };

/** Lines in the block, end marker included (the block text ends with a newline). */
const BLOCK_LINE_COUNT = codexBlock('/x').split('\n').length - 1;

/**
 * Removes the block as a text span. Refuses — and leaves the text unchanged — when the block was edited, when markers
 * are duplicated, or when key/value lines follow the block body before any table header (removing the block would move
 * those keys into another table).
 *
 * Displaced end marker (fix round 1, M12-I4): a format-preserving TOML writer (Codex) may append its own table between
 * our body and our end-marker comment. When the start marker plus the next BLOCK_LINE_COUNT-1 lines plus the end-marker
 * line hash to the recorded block, exactly those lines are removed and the outcome is `removed-displaced`.
 *
 * Separator (M12-I1): the recorded prefix is removed only as far as it cannot join two lines — `"\n"` (a blank line) only
 * when a newline still precedes it; `"\n\n"` (the original had no final newline) fully only when the block is at end
 * of file, otherwise one newline is kept as the original last line's terminator.
 */
export function removeBlock(text: string, expectedSha256: string, prefix: string): RemoveOutcome {
  let scan: TomlScan;
  try { scan = scanToml(text); } catch (e) { return { status: 'invalid-toml', text, detail: (e as Error).message }; }
  if (scan.startMarkers.length === 0 && scan.endMarkers.length === 0) return { status: 'absent', text };
  if (scan.startMarkers.length !== 1 || scan.endMarkers.length !== 1 || scan.endMarkers[0] < scan.startMarkers[0]) {
    return { status: 'ambiguous', text, detail: `${scan.startMarkers.length} start and ${scan.endMarkers.length} end markers` };
  }
  const lines = text.split('\n');
  const offsetOf = (line: number): number => lines.slice(0, line).reduce((a, l) => a + l.length + 1, 0);
  const endOf = (line: number): number => Math.min(text.length, offsetOf(line) + lines[line].length + 1);
  const startLine = scan.startMarkers[0];
  const endLine = scan.endMarkers[0];
  const s = offsetOf(startLine);
  let ranges: [number, number][];
  let bodyEnd: number;          // last line of the block body that stays our table
  let displaced = false;
  if (sha256(text.slice(s, endOf(endLine))) === expectedSha256) {
    ranges = [[s, endOf(endLine)]]; bodyEnd = endLine;
  } else {
    const lastBody = startLine + BLOCK_LINE_COUNT - 2;
    const moved = endLine > lastBody && sha256(text.slice(s, endOf(lastBody)) + text.slice(offsetOf(endLine), endOf(endLine))) === expectedSha256;
    if (!moved) return { status: 'modified', text, detail: 'the AI Hub block was edited after install' };
    ranges = [[s, endOf(lastBody)], [offsetOf(endLine), endOf(endLine)]]; bodyEnd = lastBody; displaced = true;
  }
  const nextHeader = scan.headers.find((h) => h.line > bodyEnd)?.line ?? Infinity;
  if (scan.keys.some((k) => k.line > bodyEnd && k.line < nextHeader)) {
    return { status: 'keys-after-block', text, detail: 'keys follow the block before any table header' };
  }
  const before = text.slice(0, s);
  const atEof = !displaced && ranges[0][1] === text.length;
  const nl = before.endsWith('\n\n') ? 2 : before.endsWith('\n') ? 1 : 0;
  let cut = 0;
  if (prefix === '\n' && nl === 2) cut = 1;
  else if (prefix === '\n\n') cut = atEof ? nl : Math.max(0, nl - 1);
  let out = text.slice(0, s - cut);
  let pos = s;
  for (const [a, b] of ranges) { out += text.slice(pos, a); pos = b; }
  out += text.slice(pos);
  return { status: displaced ? 'removed-displaced' : 'removed', text: out };
}
