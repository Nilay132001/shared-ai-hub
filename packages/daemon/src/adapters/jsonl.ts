// packages/daemon/src/adapters/jsonl.ts — read complete JSONL lines from a byte position. Adapters pass an opener
// (store-fs openStoreFile: O_RDONLY | O_NOFOLLOW, no symlinked component); a plain path is opened O_RDONLY | O_NOFOLLOW.
// A last line without '\n' is never returned (held back, not drift: the writer may be mid-append). Lines longer than
// maxLine are reported as too long (text null).
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';

export interface Line { start: number; end: number; text: string | null }   // text null = too long; end = after '\n'

export const MAX_LINE_BYTES = 16 * 1024 * 1024;

export async function* readLines(file: string | (() => Promise<FileHandle>), startByte: number, maxLine = MAX_LINE_BYTES): AsyncGenerator<Line> {
  const fh = typeof file === 'string' ? await open(file, constants.O_RDONLY | constants.O_NOFOLLOW) : await file();
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    let pos = startByte;                  // file position of the next read
    let lineStart = startByte;
    let parts: Buffer[] = [];
    let partBytes = 0;
    let tooLong = false;
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (bytesRead === 0) return;        // incomplete tail (if any) is held back
      let from = 0;
      for (;;) {
        const nl = chunk.indexOf(10, from);
        if (nl === -1 || nl >= bytesRead) break;
        const end = pos + nl + 1;
        if (!tooLong && partBytes + (nl - from) <= maxLine) {
          parts.push(Buffer.from(chunk.subarray(from, nl)));
          yield { start: lineStart, end, text: Buffer.concat(parts).toString('utf8') };
        } else {
          yield { start: lineStart, end, text: null };
        }
        parts = []; partBytes = 0; tooLong = false;
        lineStart = end;
        from = nl + 1;
      }
      if (from < bytesRead) {
        const rest = bytesRead - from;
        if (partBytes + rest > maxLine) { tooLong = true; parts = []; partBytes = maxLine + 1; }
        else { parts.push(Buffer.from(chunk.subarray(from, bytesRead))); partBytes += rest; }
      }
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
}

/** Parse a JSONL line into an object; anything else (bad JSON, array, scalar) → null. */
export function parseObject(text: string): Record<string, unknown> | null {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
