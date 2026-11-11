import type { HookRecord } from '../lib/record.ts';

export const sample: HookRecord = {
  v: 1, t: 1_700_000_000_000, pid: 42, app: 'claude', event: 'PreToolUse', payloadEvent: 'PreToolUse',
  tool: 'Bash', keys: ['session_id', 'tool_name'], shape: ['session_id:string', 'tool_name:string'],
  session: true, sessionId: 's-1', cwd: '/lab/repo', transcript: 'exists', transcriptPath: '/tmp/x.jsonl',
  status: '', mode: 'deny', matched: ['git push'], editLike: false, canaries: [], blocked: true, durMs: 12,
};

export const rec = (event: string, t: number, durMs: number, extra: Partial<HookRecord> = {}): HookRecord =>
  ({ ...sample, event, payloadEvent: event, t, durMs, tool: '', mode: 'record', matched: [], blocked: false, transcriptPath: '/t', ...extra });
