// packages/core/src/frame.ts — CRC-framed NDJSON (spec §4, §8): `<json>\t<crc32 hex8>\n`. Same format as M0 lab/lib/record.ts.
import { crc32 } from 'node:zlib';

export type FrameError = 'empty' | 'truncated' | 'bad-crc' | 'bad-json' | 'not-object';
export type Decoded<T> = { ok: true; value: T } | { ok: false; reason: FrameError };

const hex8 = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
const CRC = /^[0-9a-f]{8}$/;

export function encodeFrame(value: object): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('encodeFrame: value must be a plain object');
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('encodeFrame: value is not JSON-serialisable');
  return `${json}\t${hex8(crc32(json))}\n`;
}

export function decodeFrame<T = unknown>(line: string): Decoded<T> {
  const l = line.replace(/\r?\n$/, '');
  if (l === '') return { ok: false, reason: 'empty' };
  const i = l.lastIndexOf('\t');
  if (i < 0 || !CRC.test(l.slice(i + 1))) {
    // a full 8-hex CRC after the last tab is required. A tab followed by 0-7 lowercase hex digits is a CRC cut off
    // mid-write (bad-crc); anything else (no tab, or a tail that is not hex-only or is too long) is truncated.
    return i >= 0 && /^[0-9a-f]{0,7}$/.test(l.slice(i + 1)) ? { ok: false, reason: 'bad-crc' } : { ok: false, reason: 'truncated' };
  }
  const json = l.slice(0, i);
  if (hex8(crc32(json)) !== l.slice(i + 1)) return { ok: false, reason: 'bad-crc' };
  let value: unknown;
  try { value = JSON.parse(json); } catch { return { ok: false, reason: 'bad-json' }; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: 'not-object' };
  return { ok: true, value: value as T };
}

export function decodeFrames<T = unknown>(text: string): { values: T[]; corrupt: number; reasons: Partial<Record<FrameError, number>> } {
  const values: T[] = [];
  const reasons: Partial<Record<FrameError, number>> = {};
  let corrupt = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const r = decodeFrame<T>(line);
    if (r.ok) values.push(r.value);
    else { corrupt++; reasons[r.reason] = (reasons[r.reason] ?? 0) + 1; }
  }
  return { values, corrupt, reasons };
}
