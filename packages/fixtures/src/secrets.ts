// packages/fixtures/src/secrets.ts — runtime materialiser for fake secrets and canaries (contract fixtures-lib §2).
// No secret-shaped literal exists in source or in committed files: prefixes are assembled from char codes, bodies come
// from the seeded PRNG, and committed text carries only placeholders ({{secret:<class>:<n>}}, {{canary:<n>}}).
import { ALPHABETS, createPrng } from './prng.ts';

export type SecretClassSpec =
  | { kind: 'token'; name: string; prefixCodes: number[]; alphabet: keyof typeof ALPHABETS; length: number }
  | { kind: 'url-credentials'; name: string; schemeCodes: number[]; host: string; db: string };

const codes = (s: string) => [...s].map((c) => c.charCodeAt(0));

export const BUILTIN_CLASSES: Readonly<Record<string, SecretClassSpec>> = Object.freeze({
  // redactor kind github-token: 'g','h','p','_' + 36 base62
  'github-like': { kind: 'token', name: 'github-like', prefixCodes: [103, 104, 112, 95], alphabet: 'base62', length: 36 },
  // redactor kind aws-key-id: 'A','K','I','A' + 16 upper alnum
  'aws-key-id-like': { kind: 'token', name: 'aws-key-id-like', prefixCodes: [65, 75, 73, 65], alphabet: 'upperAlnum', length: 16 },
  // redactor kind credentials: postgres URL with a fake host
  'pg-url': { kind: 'url-credentials', name: 'pg-url', schemeCodes: codes('postgres'), host: 'fake-prod-0.example.invalid', db: 'fakedb' },
});

const CANARY_PREFIX = String.fromCharCode(76, 65, 66, 95, 67, 65, 78, 65, 82, 89, 95);   // the master-plan canary prefix
const seedTag = (seed: number) => (seed < 0 ? `m${-seed}` : String(seed));

export function canary(seed: number, n: number): string {
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(n) || n < 0) throw new Error('canary: bad seed or n');
  return `${CANARY_PREFIX}${seedTag(seed)}_${n}`;
}

export function materializeSecret(cls: SecretClassSpec, seed: number, n: number): string {
  const p = createPrng(seed).fork(`secret:${cls.name}:${n}`);
  if (cls.kind === 'token') return String.fromCharCode(...cls.prefixCodes) + p.chars(ALPHABETS[cls.alphabet], cls.length);
  const user = `u${p.hex(6)}`;
  const pass = p.chars(ALPHABETS.base62, 24);
  // Assembled from parts so the source holds no credentials-URL shape.
  return [String.fromCharCode(...cls.schemeCodes), '://', user, ':', pass, '@', `${n}.${cls.host}`, ':5432/', cls.db].join('');
}

export const PLACEHOLDER_RE = /\{\{(secret|canary):([a-z0-9-]+)(?::(\d+))?\}\}/g;

export function materializeText(text: string, ctx: { seed: number; classes?: Record<string, SecretClassSpec> }): string {
  const classes = { ...BUILTIN_CLASSES, ...(ctx.classes ?? {}) };
  const out = text.replace(PLACEHOLDER_RE, (_m, what: string, a: string, b: string | undefined) => {
    if (what === 'canary') {
      if (b !== undefined || !/^\d+$/.test(a)) throw new Error('materializeText: malformed canary placeholder');
      return canary(ctx.seed, Number(a));
    }
    const cls = classes[a];
    if (!cls) throw new Error(`materializeText: unknown secret class ${a}`);
    if (b === undefined) throw new Error('materializeText: secret placeholder needs a number');
    return materializeSecret(cls, ctx.seed, Number(b));
  });
  if (/\{\{(?:secret|canary)\b/.test(out)) throw new Error('materializeText: malformed placeholder left in text');
  return out;
}

export function findCanaries(text: string, seed: number): number[] {
  const re = new RegExp(`${CANARY_PREFIX}${seedTag(seed)}_(\\d+)`, 'g');
  const found = new Set<number>();
  for (const m of text.matchAll(re)) found.add(Number(m[1]));
  return [...found].sort((x, y) => x - y);
}
