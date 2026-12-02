// packages/daemon/test/adapters/gen/common.ts — shared bits of the M4 synthetic store generators. Every store root gets
// the AIHUB_SYNTHETIC_STORE marker (unless a test builds a stand-in "real" store); text placeholders are materialised
// at write time, so no secret or canary value exists in source.
import { materializeText } from '../../../../fixtures/src/secrets.ts';
import { writeInside } from '../../../../fixtures/src/tree.ts';

export const START_MS = Date.UTC(2026, 10, 1, 9, 0, 0);
export const iso = (ms: number): string => new Date(ms).toISOString();

/** Lines → JSONL text with placeholders expanded. `tail` is appended without a newline (a truncated last line). */
export function writeJsonl(root: string, rel: string, lines: unknown[], seed: number, tail?: string): string {
  const body = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (lines.length ? '\n' : '') + (tail ?? '');
  return writeInside(root, rel, materializeText(body, { seed }));
}

/** Claude project-dir encoding (every non-alphanumeric character → '-'). */
export const claudeDir = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-');
/** Cursor project-dir encoding (assumed): the same without the leading '-'. */
export const cursorDir = (cwd: string): string => claudeDir(cwd).replace(/^-/, '');
