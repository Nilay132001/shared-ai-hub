// lab/lib/extract.ts
import type { App } from './record.ts';

export interface Extracted {
  payloadEvent: string; tool: string; command: string; haystack: string; editLike: boolean;
  session: boolean; sessionId: string; cwd: string; transcriptPath: string | null; status: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
// '>' or '>>' redirect not preceded by '<', a digit or '&' (so '2>&1' is not a write), plus in-place editors and file movers.
const WRITE_SHELL = /(^|[^<0-9&])>>?\s*[^&\s]|\btee\b|\bsed\s+-i|\bperl\s+-[a-z]*i|\btruncate\b|\bmv\b|\bcp\b|\brm\b/;
const EDIT_TOOL = /edit|write|patch|replace/i;
const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;

export function shapeOf(v: unknown, prefix = '', depth = 0, out: string[] = []): string[] {
  if (depth > 5 || out.length >= 200) return out;
  if (Array.isArray(v)) {
    out.push(`${prefix}:array`);
    if (v.length > 0) shapeOf(v[0], `${prefix}[]`, depth + 1, out);
    return out;
  }
  if (v !== null && typeof v === 'object') {
    for (const k of Object.keys(v).sort()) {
      const name = PLAIN_KEY.test(k) ? k : '<key>';
      shapeOf((v as Record<string, unknown>)[k], prefix ? `${prefix}.${name}` : name, depth + 1, out);
    }
    return out;
  }
  out.push(`${prefix}:${v === null ? 'null' : typeof v}`);
  return out;
}

export function extract(d: Record<string, unknown>): Extracted {
  const ti = (d.tool_input ?? d.toolInput ?? {}) as Record<string, unknown>;
  const command = str(ti.command) || str(ti.cmd) || str(d.command);
  const patch = str(ti.patch) || str(ti.input);
  const paths = [ti.file_path, ti.path, ti.target_file, d.file_path, d.path].map(str).filter(Boolean);
  const tool = str(d.tool_name) || str(d.toolName);
  const sessionId = str(d.session_id) || str(d.conversation_id);
  const roots = Array.isArray(d.workspace_roots) ? d.workspace_roots : [];
  return {
    payloadEvent: str(d.hook_event_name) || str(d.hookEventName),
    tool,
    command,
    haystack: [command, patch, ...paths].join('\n'),
    editLike: EDIT_TOOL.test(tool) || patch !== '' || WRITE_SHELL.test(command),
    session: sessionId !== '',
    sessionId,
    cwd: str(d.cwd) || str(roots[0]),
    transcriptPath: str(d.transcript_path) || null,
    status: str(d.error) || str(d.error_type) || str(d.status) || str(d.reason) || str(d.source),
  };
}

// Output shapes are hypotheses from each vendor's docs; H13 confirms or refutes them per app.
export function contextOutput(app: App, event: string, text: string): string {
  if (app === 'cursor') return JSON.stringify({ additional_context: text });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
}
