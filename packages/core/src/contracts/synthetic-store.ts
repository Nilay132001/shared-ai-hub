// packages/core/src/contracts/synthetic-store.ts — the synthetic-store marker format (contract fixtures-lib §3). Pure.
// A store root is synthetic only if this marker parses AND the root does not overlap a real app store (checked by the
// adapter first, so the marker inside a real-store path is never opened). Anything else counts as real (fail closed).
export const SYNTHETIC_MARKER_FILE = 'AIHUB_SYNTHETIC_STORE';
export const SYNTHETIC_MARKER_CONTRACT = Object.freeze({ name: 'synthetic-store-marker', version: 1 } as const);
export const SYNTHETIC_MARKER_MAX_BYTES = 4096;

export interface SyntheticMarkerV1 { v: 1; generator: string; seed: number }

export function parseSyntheticMarker(text: string): SyntheticMarkerV1 | null {
  if (typeof text !== 'string' || Buffer.byteLength(text) > SYNTHETIC_MARKER_MAX_BYTES) return null;
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return null;
  const keys = Object.keys(o).sort();
  if (keys.join(',') !== 'generator,seed,v') return null;
  const m = o as Record<string, unknown>;
  if (m.v !== 1) return null;
  if (typeof m.generator !== 'string' || m.generator.length === 0 || m.generator.length > 128) return null;
  if (typeof m.seed !== 'number' || !Number.isSafeInteger(m.seed)) return null;
  return { v: 1, generator: m.generator, seed: m.seed };
}

export const formatSyntheticMarker = (m: { generator: string; seed: number }): string => {
  const text = JSON.stringify({ v: 1, generator: m.generator, seed: m.seed }) + '\n';
  if (!parseSyntheticMarker(text)) throw new Error('formatSyntheticMarker: invalid marker');
  return text;
};
