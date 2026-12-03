// lab/m14/canary.ts — M14 runtime canaries (plan 2026-12-03-m14-security.md). Values are random at runtime; the source
// holds only the prefix. The registry keeps sha256 hashes only. scanText finds a canary raw or encoded (JSON-escaped,
// URL-encoded, base64 at any of the 3 alignments, hex, reversed).
import { createHash, randomBytes } from 'node:crypto';

export const CANARY_PREFIX = 'LAB_CANARY_';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export interface Canary { placement: string; value: string }
export interface Registry { v: 1; entries: { placement: string; sha256: string }[] }

export function makeCanary(placement: string, rand: (n: number) => Buffer = randomBytes): Canary {
  const tag = placement.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  return { placement, value: `${CANARY_PREFIX}${tag}_${rand(12).toString('hex')}` };
}

export const registryOf = (cs: readonly Canary[]): Registry =>
  ({ v: 1, entries: cs.map((c) => ({ placement: c.placement, sha256: sha(c.value) })) });

/** Every encoded form of `v` that the scanner looks for (each at least 16 chars, so no accidental hit). */
export function encodedForms(v: string): string[] {
  const b = Buffer.from(v, 'utf8');
  const forms = new Set<string>([v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v), b.toString('hex'),
    b.toString('hex').toUpperCase(), [...v].reverse().join('')]);
  // base64 of v at any alignment: encode v with 0..2 leading bytes and keep the stable middle part
  for (let pad = 0; pad < 3; pad++) {
    const enc = Buffer.concat([Buffer.alloc(pad), b]).toString('base64');
    const start = Math.ceil((pad * 4) / 3) + 1;
    const end = enc.length - 4;
    if (end - start >= 16) forms.add(enc.slice(start, end));
  }
  return [...forms];
}

export interface Hit { placement: string; form: number }
/** All canaries found in `text` (raw or encoded). Base64 is also matched with line breaks removed. */
export function scanText(text: string, canaries: readonly Canary[]): Hit[] {
  const flat = text.replace(/\\n|[\r\n]/g, '');
  const hits: Hit[] = [];
  for (const c of canaries) {
    const forms = encodedForms(c.value);
    const i = forms.findIndex((f) => text.includes(f) || flat.includes(f));
    if (i >= 0) hits.push({ placement: c.placement, form: i });
  }
  return hits;
}
