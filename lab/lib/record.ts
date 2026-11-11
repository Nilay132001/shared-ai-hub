import { crc32 } from 'node:zlib';
import { existsSync, readFileSync } from 'node:fs';

export type App = 'claude' | 'codex' | 'cursor';
export type Mode = 'record' | 'deny' | 'sleep' | 'crash' | 'context';

export interface HookRecord {
  v: 1;
  t: number;                 // epoch ms when the hook process started
  pid: number;
  app: App;
  event: string;             // event name from the config (authoritative)
  payloadEvent: string;      // event name found in the payload ('' if none)
  tool: string;
  keys: string[];            // top-level payload keys, sorted
  shape: string[];           // key/type paths only (no values), e.g. 'tool_input.command:string' — fixture source for M2
  session: boolean;
  sessionId: string;
  cwd: string;
  transcript: 'exists' | 'missing' | 'none';
  transcriptPath: string | null;
  status: string;
  mode: Mode;
  matched: string[];         // deny / deny-edit / watch markers found in command, patch or paths
  editLike: boolean;         // edit tool, patch, or shell command with write intent
  canaries: string[];        // canary NAMES whose values appear anywhere in the raw payload
  blocked: boolean;
  durMs: number;             // hook overhead before any sleep
}

const hex = (n: number): string => n.toString(16).padStart(8, '0');

export function encodeLine(r: HookRecord): string {
  const json = JSON.stringify(r);
  return `${json}\t${hex(crc32(json))}\n`;
}

export function decodeLine(line: string): HookRecord | null {
  const i = line.lastIndexOf('\t');
  if (i < 0) return null;
  const json = line.slice(0, i);
  if (hex(crc32(json)) !== line.slice(i + 1).trim()) return null;
  try { return JSON.parse(json) as HookRecord; } catch { return null; }
}

export function readLog(path: string): { records: HookRecord[]; corrupt: number } {
  if (!existsSync(path)) return { records: [], corrupt: 0 };
  const records: HookRecord[] = [];
  let corrupt = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    const r = decodeLine(line);
    if (r) records.push(r); else corrupt++;
  }
  return { records, corrupt };
}
