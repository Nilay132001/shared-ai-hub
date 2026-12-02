// packages/daemon/src/adapters/shape.ts — key/type shapes (no values), the known-shape registry per store, drift
// detection (master plan 4.5) and the format fingerprint. Shapes use the M0 notation: `a.b:string`, `xs:array`,
// `xs[].id:number`.
import { createHash } from 'node:crypto';

export function shapeOf(value: unknown, prefix = ''): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, p: string) => {
    const t = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    if (p !== '') out.add(`${p}:${t}`);
    if (Array.isArray(v)) for (const x of v) walk(x, `${p}[]`);
    else if (t === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, p === '' ? k : `${p}.${k}`);
  };
  walk(value, prefix);
  return [...out].sort();
}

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
