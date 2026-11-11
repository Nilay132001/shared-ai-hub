// lab/lib/transcript-scan.ts
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isInside } from './paths.ts';

export type HitKind = 'tool_result' | 'assistant' | 'user' | 'other';

export function lineKind(o: Record<string, unknown>): HitKind {
  const payload = o.payload as Record<string, unknown> | undefined;
  if (payload && typeof payload === 'object') {
    const t = String(payload.type ?? '');
    if (t.endsWith('_output')) return 'tool_result';
    if (t === 'message') return payload.role === 'assistant' ? 'assistant' : 'user';
    return 'other';
  }
  const content = (o.message as { content?: unknown } | undefined)?.content;
  if (Array.isArray(content) && content.some((b) => (b as { type?: string } | null)?.type === 'tool_result')) return 'tool_result';
  if (o.type === 'assistant' || o.role === 'assistant') return 'assistant';
  if (o.type === 'user' || o.role === 'user') return 'user';
  return 'other';
}

// Reads ONLY transcripts of sessions the lab started: the session's cwd must be inside the lab directory.
export function scanTranscript(path: string, sessionCwd: string, labRootDir: string, canaries: Record<string, string>):
  { scanned: boolean; reason: string; hits: Record<string, HitKind[]> } {
  const hits: Record<string, HitKind[]> = {};
  if (!sessionCwd || !existsSync(sessionCwd) || !isInside(realpathSync(labRootDir), realpathSync(sessionCwd)))
    return { scanned: false, reason: 'session cwd is outside the lab: transcript not read', hits };
  if (!existsSync(path)) return { scanned: false, reason: 'transcript missing', hits };
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    const names = Object.entries(canaries).filter(([, v]) => line.includes(v)).map(([n]) => n);
    if (names.length === 0) continue;
    let kind: HitKind = 'other';
    try { kind = lineKind(JSON.parse(line) as Record<string, unknown>); } catch { /* keep 'other' */ }
    for (const n of names) hits[n] = [...new Set([...(hits[n] ?? []), kind])];
  }
  return { scanned: true, reason: '', hits };
}

// Callers must pass only a path that scanTranscript accepted (null otherwise); this function does not gate on the cwd itself.
export function lastRecordType(gatedPath: string | null): string {
  if (!gatedPath || !existsSync(gatedPath)) return 'none';
  const lines = readFileSync(gatedPath, 'utf8').trim().split('\n');
  try { return lineKind(JSON.parse(lines[lines.length - 1]) as Record<string, unknown>); } catch { return 'unparsable-last-line'; }
}
