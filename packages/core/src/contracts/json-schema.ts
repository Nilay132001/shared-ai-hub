// packages/core/src/contracts/json-schema.ts — the JSON Schema subset used by the M10 function table
// (contract m10-functions.md §0). Pure, no dependencies. Keywords: type, properties, required,
// additionalProperties (false only), enum, const, items, minLength, maxLength, minimum, maximum, pattern, oneOf,
// default (applied by applyDefaults, ignored by validate), description (ignored).
export type JsonType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null';
export interface JsonSchema {
  type?: JsonType | JsonType[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: false;
  enum?: readonly unknown[];
  const?: unknown;
  items?: JsonSchema;
  minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number;
  pattern?: string;
  oneOf?: JsonSchema[];
  default?: unknown;
  description?: string;
}
export type Validation = { ok: true } | { ok: false; pointer: string };

const KNOWN = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'const', 'items', 'minLength',
  'maxLength', 'minimum', 'maximum', 'pattern', 'oneOf', 'default', 'description']);

function typeOf(v: unknown): JsonType | 'undefined' | 'other' {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'object') return typeof v as JsonType;
  return v === undefined ? 'undefined' : 'other';
}

function typeMatches(want: JsonType, v: unknown): boolean {
  const t = typeOf(v);
  if (want === 'number') return t === 'number' || t === 'integer';
  if (want === 'integer') return t === 'integer' && Number.isSafeInteger(v);
  return t === want;
}

const esc = (k: string) => k.replace(/~/g, '~0').replace(/\//g, '~1');

export function validate(schema: JsonSchema, v: unknown, at = ''): Validation {
  const fail = (p = at): Validation => ({ ok: false, pointer: p === '' ? '/' : p });
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, v))) return fail();
  }
  if (schema.const !== undefined && v !== schema.const) return fail();
  if (schema.enum !== undefined && !schema.enum.includes(v)) return fail();
  if (typeof v === 'string') {
    if (schema.minLength !== undefined && v.length < schema.minLength) return fail();
    if (schema.maxLength !== undefined && v.length > schema.maxLength) return fail();
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(v)) return fail();
  }
  if (typeof v === 'number') {
    if (schema.minimum !== undefined && v < schema.minimum) return fail();
    if (schema.maximum !== undefined && v > schema.maximum) return fail();
  }
  if (Array.isArray(v) && schema.items) {
    for (let i = 0; i < v.length; i++) {
      const r = validate(schema.items, v[i], `${at}/${i}`);
      if (!r.ok) return r;
    }
  }
  if (typeOf(v) === 'object' && (schema.properties || schema.required || schema.additionalProperties === false)) {
    const o = v as Record<string, unknown>;
    for (const k of schema.required ?? []) if (!Object.hasOwn(o, k)) return fail(`${at}/${esc(k)}`);
    for (const [k, val] of Object.entries(o)) {
      const sub = schema.properties && Object.hasOwn(schema.properties, k) ? schema.properties[k] : undefined;
      if (!sub) { if (schema.additionalProperties === false) return fail(`${at}/${esc(k)}`); continue; }
      const r = validate(sub, val, `${at}/${esc(k)}`);
      if (!r.ok) return r;
    }
  }
  if (schema.oneOf) {
    const n = schema.oneOf.filter((s) => validate(s, v, at).ok).length;
    if (n !== 1) return fail();
  }
  return { ok: true };
}

/** Returns a copy of `input` with top-level `default`s filled in (inputs are flat objects). */
export function applyDefaults(schema: JsonSchema, input: Record<string, unknown>): Record<string, unknown> {
  const out = { ...input };
  for (const [k, s] of Object.entries(schema.properties ?? {})) {
    if (!Object.hasOwn(out, k) && s.default !== undefined) out[k] = s.default;
  }
  return out;
}

/** Schema lint: only the subset above, so the MCP inputSchema and our validator never disagree. */
export function lintSchema(schema: JsonSchema, at = ''): string[] {
  const errs: string[] = [];
  for (const k of Object.keys(schema)) if (!KNOWN.has(k)) errs.push(`${at || '/'}: unknown keyword ${k}`);
  for (const [k, s] of Object.entries(schema.properties ?? {})) errs.push(...lintSchema(s, `${at}/properties/${k}`));
  if (schema.items) errs.push(...lintSchema(schema.items, `${at}/items`));
  for (const [i, s] of (schema.oneOf ?? []).entries()) errs.push(...lintSchema(s, `${at}/oneOf/${i}`));
  return errs;
}
