// packages/daemon/src/adapters/shape.ts — key/type shapes (no values), the known-shape registry per store, drift
// detection (master plan 4.5) and the format fingerprint. Shapes use the M0 notation: `a.b:string`, `xs:array`,
// `xs[].id:number`.
import { createHash } from 'node:crypto';

export const SHAPE_MAX_DEPTH = 32;
export const SHAPE_MAX_ENTRIES = 1024;
export const TOO_DEEP = '<too-deep>';
export const TOO_MANY_KEYS = '<too-many-keys>';
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Key/type shape of a parsed line. Never throws (review I1): nesting beyond SHAPE_MAX_DEPTH becomes `<p>:<too-deep>` and
 *  more than SHAPE_MAX_ENTRIES entries ends with `<p>:<too-many-keys>`. Keys are content, so a key segment that is not a
 *  plain identifier becomes `<key>`, and nothing below an `open` prefix is descended into (review Minor 3). */
export function shapeOf(value: unknown, prefix = '', open: readonly string[] = []): string[] {
  const out = new Set<string>();
  let full = false;
  const isOpen = (p: string) => open.some((o) => o !== '' && p.startsWith(o));
  const wholeOpen = open.includes('');   // '' = whole record open: top-level keys recorded, nothing below them
  const add = (e: string) => {
    if (full) return;
    if (out.size >= SHAPE_MAX_ENTRIES - 1) { out.add(`${prefix}:${TOO_MANY_KEYS}`); full = true; return; }
    out.add(e);
  };
  const walk = (v: unknown, p: string, depth: number) => {
    if (full) return;
    const t = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    if (p !== '' && isOpen(p)) return;   // open sub-keys are content: neither recorded nor descended into
    if (depth > SHAPE_MAX_DEPTH) { add(`${p}:${TOO_DEEP}`); return; }
    if (p !== '') add(`${p}:${t}`);
    if (wholeOpen && depth >= 1) return;
    if (Array.isArray(v)) { for (const x of v) { if (full) return; walk(x, `${p}[]`, depth + 1); } }
    else if (t === 'object') {
      for (const k in v as Record<string, unknown>) {
        if (full) return;
        if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
        const seg = KEY_RE.test(k) ? k : '<key>';
        walk((v as Record<string, unknown>)[k], p === '' ? seg : `${p}.${seg}`, depth + 1);
      }
    }
  };
  walk(value, prefix, 0);
  return [...out].sort();
}

/** True when shapeOf hit a cap on this line. */
export const shapeTruncated = (shape: string[]): boolean => shape.some((e) => e.endsWith(`:${TOO_DEEP}`) || e.endsWith(`:${TOO_MANY_KEYS}`));

export type Provenance = 'spec' | 'vendored-parser' | 'm0-hook-shape' | 'lab-shape-extract' | 'assumed';
export interface KnownRecordType {
  type: string;
  fields: string[];         // allowed keypath:type entries (a keypath may appear with several types)
  required: string[];       // keypaths that must be present
  open: string[];           // keypath prefixes whose sub-keys are not checked ('' = whole record open)
  provenance: Provenance;   // of the record type and its fields…
  assumed?: string[];       // …except these keypaths, whose provenance is 'assumed' (review Minor 3)
}
export interface KnownShapes { v: 1; store: string; version: number; types: KnownRecordType[] }

export interface ShapeIssue { kind: 'unknown-record-type' | 'unknown-field' | 'type-changed' | 'missing-required-field';
  recordType: string; keypath: string | null; expectedType: string | null; seenType: string | null }

/** Open keypath prefixes of a record type (none for an unknown type). */
export function openPrefixes(k: KnownShapes, recordType: string): string[] {
  return k.types.find((t) => t.type === recordType)?.open ?? [];
}

export function compileShapes(k: KnownShapes): (recordType: string, shape: string[]) => ShapeIssue[] {
  const byType = new Map(k.types.map((t) => {
    const types = new Map<string, Set<string>>();
    for (const f of t.fields) {
      const i = f.lastIndexOf(':');
      const kp = f.slice(0, i);
      if (!types.has(kp)) types.set(kp, new Set());
      types.get(kp)!.add(f.slice(i + 1));
    }
    return [t.type, { t, types }] as const;
  }));
  return (recordType, shape) => {
    const known = byType.get(recordType);
    if (!known) return [{ kind: 'unknown-record-type', recordType, keypath: null, expectedType: null, seenType: null }];
    const { t, types } = known;
    const isOpen = (kp: string) => t.open.some((o) => o === '' || kp.startsWith(o));
    const issues: ShapeIssue[] = [];
    const seen = new Set<string>();
    for (const entry of shape) {
      const i = entry.lastIndexOf(':');
      const kp = entry.slice(0, i);
      const ty = entry.slice(i + 1);
      seen.add(kp);
      if (isOpen(kp)) continue;
      const allowed = types.get(kp);
      if (!allowed) issues.push({ kind: 'unknown-field', recordType, keypath: kp, expectedType: null, seenType: ty });
      else if (!allowed.has(ty)) issues.push({ kind: 'type-changed', recordType, keypath: kp, expectedType: [...allowed].sort().join('|'), seenType: ty });
    }
    for (const r of t.required) if (!seen.has(r)) issues.push({ kind: 'missing-required-field', recordType, keypath: r, expectedType: [...(types.get(r) ?? [])].join('|') || null, seenType: null });
    return issues;
  };
}

/** Fingerprint of the format an adapter understands: `<store>/v<version>:<sha256 of the sorted known lines>`. */
export function shapesFingerprint(k: KnownShapes): string {
  const lines = new Set<string>();
  for (const t of k.types) {
    lines.add(`${t.type}|`);
    for (const f of t.fields) lines.add(`${t.type}|${f}`);
    for (const o of t.open) lines.add(`${t.type}|open:${o}`);
    for (const r of t.required) lines.add(`${t.type}|required:${r}`);
  }
  const body = [...lines].sort().join('\n') + '\n';
  return `${k.store}/v${k.version}:${createHash('sha256').update(body).digest('hex')}`;
}
