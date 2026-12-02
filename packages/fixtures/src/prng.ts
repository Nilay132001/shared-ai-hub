// packages/fixtures/src/prng.ts — seeded PRNG for synthetic fixtures (contract fixtures-lib §1). sfc32 seeded by
// splitmix32; fork(label) gives an independent, reproducible sub-stream without consuming the parent's draws.
// No unseeded randomness anywhere in fixtures: same seed → byte-identical fixtures.

// Alphabets are built from character ranges (a literal alphabet string looks like a high-entropy secret to the lint).
const range = (from: string, to: string): string =>
  Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(from.charCodeAt(0) + i)).join('');
const DIGITS = range('0', '9');
const UPPER = range('A', 'Z');
const LOWER = range('a', 'z');

export const ALPHABETS = Object.freeze({
  base62: DIGITS + UPPER + LOWER,
  hex: DIGITS + range('a', 'f'),
  upperAlnum: DIGITS + UPPER,
  lowerAlnum: DIGITS + LOWER,
  base64url: UPPER + LOWER + DIGITS + '-_',
});

export interface Prng {
  u32(): number;
  float(): number;
  int(min: number, max: number): number;
  pick<T>(xs: readonly T[]): T;
  chars(alphabet: string, n: number): string;
  hex(n: number): string;
  uuid(): string;
  fork(label: string): Prng;
}

function splitmix32(state: number): () => number {
  let s = state >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

export function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(s)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h >>> 0;
}

function seedWords(seed: number): number {
  const lo = seed >>> 0;
  const hi = Math.floor(seed / 2 ** 32) >>> 0;
  return (lo ^ Math.imul(hi, 0x27d4eb2d)) >>> 0;
}

export function createPrng(seed: number): Prng {
  if (!Number.isSafeInteger(seed)) throw new Error(`createPrng: seed must be a safe integer, got ${seed}`);
  return make(seedWords(seed));
}

function make(seed32: number): Prng {
  const sm = splitmix32(seed32);
  let a = sm(), b = sm(), c = sm(), d = sm();
  const u32 = (): number => {
    const t = (((a + b) >>> 0) + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = ((c << 21) | (c >>> 11)) >>> 0;
    c = (c + t) >>> 0;
    return t >>> 0;
  };
  for (let i = 0; i < 16; i++) u32();
  const float = () => u32() / 2 ** 32;
  const int = (min: number, max: number): number => {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) throw new Error(`int: bad range ${min}..${max}`);
    const span = max - min + 1;
    if (span <= 2 ** 32) return min + Math.floor(float() * span);
    return min + Math.floor((u32() * 2 ** 21 + (u32() >>> 11)) / 2 ** 53 * span);
  };
  const chars = (alphabet: string, n: number): string => {
    if (alphabet.length === 0) throw new Error('chars: empty alphabet');
    let s = '';
    for (let i = 0; i < n; i++) s += alphabet[Math.floor(float() * alphabet.length)];
    return s;
  };
  const hex = (n: number) => chars(ALPHABETS.hex, n);
  return {
    u32, float, int, chars, hex,
    pick<T>(xs: readonly T[]): T {
      if (xs.length === 0) throw new Error('pick: empty list');
      return xs[Math.floor(float() * xs.length)];
    },
    uuid() {
      const h = hex(32).split('');
      h[12] = '4';
      h[16] = '89ab'[parseInt(h[16], 16) & 3];
      const s = h.join('');
      return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
    },
    fork(label: string) { return make((seed32 ^ fnv1a32(label) ^ 0x5bd1e995) >>> 0); },
  };
}
