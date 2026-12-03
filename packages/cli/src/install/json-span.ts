// packages/cli/src/install/json-span.ts — strict JSON parser that keeps the byte span of every value, plus text-splice
// edits (spec §10). The installer never re-serialises a user's JSON file: it inserts or removes one element's text, so
// every other byte (key order, spacing, number spelling, escapes) stays as it was. Comments, trailing commas, a BOM and
// duplicate keys are rejected (the file is then left alone and reported).
export type JNode =
  | { kind: 'object'; start: number; end: number; members: JMember[] }
  | { kind: 'array'; start: number; end: number; items: JNode[] }
  | { kind: 'string'; start: number; end: number; value: string }
  | { kind: 'number' | 'true' | 'false' | 'null'; start: number; end: number };
export interface JMember { key: string; keyStart: number; value: JNode }

export class JsonSyntaxError extends Error {
  readonly offset: number;
  constructor(msg: string, offset: number) { super(`${msg} at offset ${offset}`); this.name = 'JsonSyntaxError'; this.offset = offset; }
}

const WS = new Set([' ', '\t', '\n', '\r']);
const NUM = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const STR = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const MAX_DEPTH = 64;

export function parseJson(text: string): JNode {
  if (text.charCodeAt(0) === 0xfeff) throw new JsonSyntaxError('byte order mark not supported', 0);
  let i = 0;
  const ws = (): void => { while (i < text.length && WS.has(text[i])) i++; };
  const fail = (m: string): never => {
    if (text.startsWith('//', i) || text.startsWith('/*', i)) throw new JsonSyntaxError('comments are not JSON', i);
    throw new JsonSyntaxError(m, i);
  };
  const str = (): { value: string; start: number; end: number } => {
    STR.lastIndex = i;
    const m = STR.exec(text);
    if (!m) fail('bad string');
    const start = i; i += m![0].length;
    return { value: JSON.parse(m![0]) as string, start, end: i };
  };
  const value = (depth: number): JNode => {
    if (depth > MAX_DEPTH) fail('nesting too deep');
    ws();
    const start = i;
    const c = text[i];
    if (c === '{') {
      i++; ws();
      const members: JMember[] = [];
      const seen = new Set<string>();
      if (text[i] === '}') { i++; return { kind: 'object', start, end: i, members }; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail('expected key');
        const k = str();
        if (seen.has(k.value)) throw new JsonSyntaxError(`duplicate key ${JSON.stringify(k.value)}`, k.start);
        seen.add(k.value);
        ws(); if (text[i] !== ':') fail('expected colon'); i++;
        members.push({ key: k.value, keyStart: k.start, value: value(depth + 1) });
        ws();
        if (text[i] === ',') { i++; ws(); if (text[i] === '}') fail('trailing comma'); continue; }
        if (text[i] === '}') { i++; return { kind: 'object', start, end: i, members }; }
        fail('expected , or }');
      }
    }
    if (c === '[') {
      i++; ws();
      const items: JNode[] = [];
      if (text[i] === ']') { i++; return { kind: 'array', start, end: i, items }; }
      for (;;) {
        items.push(value(depth + 1));
        ws();
        if (text[i] === ',') { i++; ws(); if (text[i] === ']') fail('trailing comma'); continue; }
        if (text[i] === ']') { i++; return { kind: 'array', start, end: i, items }; }
        fail('expected , or ]');
      }
    }
    if (c === '"') { const s = str(); return { kind: 'string', ...s }; }
    for (const lit of ['true', 'false', 'null'] as const) {
      if (text.startsWith(lit, i)) { i += lit.length; return { kind: lit, start, end: i }; }
    }
    NUM.lastIndex = i;
    const n = NUM.exec(text);
    if (n && n[0].length > 0) { i += n[0].length; return { kind: 'number', start, end: i }; }
    return fail('unexpected character');
  };
  const root = value(0);
  ws();
  if (i !== text.length) fail('trailing data');
  return root;
}

/** Compact text of a node with original key order and scalar spelling: the identity used by the install manifest. */
export function canonical(text: string, n: JNode): string {
  switch (n.kind) {
    case 'object': return `{${n.members.map((m) => `${JSON.stringify(m.key)}:${canonical(text, m.value)}`).join(',')}}`;
    case 'array': return `[${n.items.map((x) => canonical(text, x)).join(',')}]`;
    default: return text.slice(n.start, n.end);
  }
}

export function member(n: JNode, key: string): JMember | undefined {
  return n.kind === 'object' ? n.members.find((m) => m.key === key) : undefined;
}

/** Follows an RFC 6901 pointer through object members only (arrays are never addressed by index in a manifest). */
export function at(root: JNode, pointer: string): JNode | undefined {
  if (pointer === '') return root;
  let cur: JNode | undefined = root;
  for (const raw of pointer.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    cur = cur && member(cur, key)?.value;
  }
  return cur;
}

export const pointerOf = (...keys: string[]): string => keys.map((k) => `/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');

// ---- layout helpers -------------------------------------------------------------------------------------------------

const lineStart = (text: string, pos: number): number => text.lastIndexOf('\n', pos - 1) + 1;
const indentAt = (text: string, pos: number): string => /^[ \t]*/.exec(text.slice(lineStart(text, pos)))![0];

/** The file's indent unit: the smallest leading run of spaces (or one tab) on an indented line; default two spaces. */
export function indentUnit(text: string): string {
  let best: string | null = null;
  for (const line of text.split('\n')) {
    const m = /^([ \t]+)\S/.exec(line);
    if (!m) continue;
    if (m[1].startsWith('\t')) return '\t';
    if (best === null || m[1].length < best.length) best = m[1];
  }
  return best ?? '  ';
}

/** Pretty-prints a new value with the file's indent unit, every line after the first indented by `base`. */
export function render(value: unknown, unit: string, base: string): string {
  return JSON.stringify(value, null, unit).split('\n').map((l, k) => (k === 0 ? l : base + l)).join('\n');
}

interface Splice { at: number; remove: number; insert: string }
export const applySplice = (text: string, s: Splice): string => text.slice(0, s.at) + s.insert + text.slice(s.at + s.remove);

/** Inserts `itemText` (already rendered for the item's indent) as the last element of a container. */
function appendChild(text: string, c: JNode & { kind: 'object' | 'array' }, itemText: string, unit: string): Splice {
  const children = c.kind === 'object' ? c.members.map((m) => ({ start: m.keyStart, end: m.value.end })) : c.items;
  if (children.length > 0) {
    const last = children[children.length - 1];
    const first = children[0];
    // separator: copy what sits between `[`/`{` and the first child (newline + indent, a space, or nothing)
    const lead = text.slice(c.start + 1, first.start);
    return { at: last.end, remove: 0, insert: `,${lead}${itemText}` };
  }
  const base = indentAt(text, c.start);
  return { at: c.start + 1, remove: c.end - 1 - (c.start + 1), insert: `\n${base}${unit}${itemText}\n${base}` };
}

/** Indentation an inserted child of `c` gets: the indent of its existing first child's line, else parent's + unit. */
export function childIndent(text: string, c: JNode & { kind: 'object' | 'array' }, unit: string): string {
  const first = c.kind === 'object' ? c.members[0]?.keyStart : c.items[0]?.start;
  if (first !== undefined && text.lastIndexOf('\n', first) > c.start) return indentAt(text, first);
  return indentAt(text, c.start) + unit;
}

/** 'compact' for a file written on one line (its new text is single-line too), else 'pretty'. */
export type Style = 'pretty' | 'compact';
export const styleOf = (text: string): Style => (text.trimEnd().includes('\n') ? 'pretty' : 'compact');

export function appendArrayItem(text: string, arr: JNode, value: unknown, style: Style = 'pretty'): string {
  if (arr.kind !== 'array') throw new Error('not an array');
  if (style === 'compact') return applySplice(text, arr.items.length > 0
    ? { at: arr.items[arr.items.length - 1].end, remove: 0, insert: `,${JSON.stringify(value)}` }
    : { at: arr.start + 1, remove: arr.end - arr.start - 2, insert: JSON.stringify(value) });
  const unit = indentUnit(text);
  const ind = childIndent(text, arr, unit);
  return applySplice(text, appendChild(text, arr, render(value, unit, ind), unit));
}

export function addMember(text: string, obj: JNode, key: string, value: unknown, style: Style = 'pretty'): string {
  if (obj.kind !== 'object') throw new Error('not an object');
  if (member(obj, key)) throw new Error(`key exists: ${key}`);
  if (style === 'compact') {
    const m = `${JSON.stringify(key)}:${JSON.stringify(value)}`;
    return applySplice(text, obj.members.length > 0
      ? { at: obj.members[obj.members.length - 1].value.end, remove: 0, insert: `,${m}` }
      : { at: obj.start + 1, remove: obj.end - obj.start - 2, insert: m });
  }
  const unit = indentUnit(text);
  const ind = childIndent(text, obj, unit);
  return applySplice(text, appendChild(text, obj, `${JSON.stringify(key)}: ${render(value, unit, ind)}`, unit));
}

/** Removes child `k` of a container together with exactly one adjoining comma and the whitespace that led into it. */
export function removeChild(text: string, c: JNode, k: number): string {
  const spans = c.kind === 'object' ? c.members.map((m) => ({ start: m.keyStart, end: m.value.end }))
    : c.kind === 'array' ? c.items.map((x) => ({ start: x.start, end: x.end })) : null;
  if (!spans || k < 0 || k >= spans.length) throw new Error('no such child');
  if (spans.length === 1) {
    // the container becomes empty: drop everything between the brackets
    return text.slice(0, c.start + 1) + text.slice(c.end - 1);
  }
  if (k > 0) return text.slice(0, spans[k - 1].end) + text.slice(spans[k].end);   // removes ",<ws><child>"
  return text.slice(0, spans[0].start) + text.slice(spans[1].start);              // removes "<child>,<ws>"
}
