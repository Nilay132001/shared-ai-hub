// scripts/gen-payloads.ts — synthetic hook payload fixtures (testdata/payloads/<app>/<Event>[.<Tool>].json) built from the
// key/type shapes M0 recorded (lab-results/m0-20261111/*.json → summary.events.<Event>.shape). M0 stored no payload values,
// so every value here is fake. `node scripts/gen-payloads.ts --write` rewrites them; a test fails if they drift.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RUN_DIR = fileURLToPath(new URL('../lab-results/m0-20261111/', import.meta.url));
export const PAYLOAD_DIR = fileURLToPath(new URL('../testdata/payloads/', import.meta.url));

export const FAKE = {
  session: { claude: '0199a1b2-0000-7000-8000-00000000c1a0', codex: '0199a1b2-0000-7000-8000-00000000c0de', cursor: '0199a1b2-0000-7000-8000-0000000c0503' },
  cwd: '/Users/fake/dev/lab-repo',
  file: '/Users/fake/dev/lab-repo/src/app.ts',
  command: 'git status',
} as const;

type App = keyof typeof FAKE.session;
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'preToolUse', 'postToolUse']);

// Which tool_input / tool_response keys belong to which tool. The M0 shapes are unions over every tool that fired.
const TOOL_KEYS: Record<string, { input: string[]; response: string[] }> = {
  Bash: { input: ['command', 'description'], response: ['stdout', 'stderr', 'interrupted', 'isImage', 'noOutputExpected'] },
  Read: { input: ['file_path'], response: ['type', 'file'] },
  Write: { input: ['file_path', 'content'], response: ['type', 'filePath', 'content', 'structuredPatch', 'originalFile', 'userModified'] },
  Edit: { input: ['file_path', 'old_string', 'new_string', 'replace_all'], response: ['filePath', 'structuredPatch', 'originalFile', 'userModified'] },
  Shell: { input: ['command', 'cwd', 'timeout'], response: [] },
};

interface Observed { shape: Set<string>; tools: Set<string> }

export function observedShapes(dir = RUN_DIR): Map<string, Observed> {
  const out = new Map<string, Observed>();
  for (const f of readdirSync(dir).filter((n) => /^(claude|codex|cursor)-.+\.json$/.test(n)).sort()) {
    const app = f.split('-')[0];
    const d = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { summary?: { events?: Record<string, { shape?: string[]; tools?: string[] }> } };
    for (const [event, v] of Object.entries(d.summary?.events ?? {})) {
      if (!v.shape) continue;
      const key = `${app}/${event}`;
      const o = out.get(key) ?? { shape: new Set<string>(), tools: new Set<string>() };
      v.shape.forEach((s) => o.shape.add(s));
      (v.tools ?? []).forEach((t) => o.tools.add(t));
      out.set(key, o);
    }
  }
  return out;
}

function fakeString(app: App, event: string, tool: string | null, path: string): string {
  const leaf = path.split('.').pop()!.replace('[]', '');
  switch (path) {
    case 'session_id': case 'conversation_id': return FAKE.session[app];
    case 'hook_event_name': return event;
    case 'tool_name': return tool ?? '';
    case 'cwd': case 'tool_input.cwd': case 'workspace_roots[]': return FAKE.cwd;
    case 'transcript_path': return `/Users/fake/transcripts/${FAKE.session[app]}.jsonl`;
    case 'tool_input.command': return tool === 'Bash' || tool === 'Shell' ? FAKE.command : '';
    case 'tool_input.file_path': case 'tool_response.filePath': case 'tool_response.file.filePath': return FAKE.file;
    case 'tool_use_id': return `toolu_fake_${event}_${tool}`;
    case 'user_email': return 'user@example.invalid';
    case 'prompt': return 'fake prompt';
    default: return `fake-${leaf}`;
  }
}

function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let cur: Record<string, unknown> = root;
  for (const p of parts.slice(0, -1)) {
    const k = p.replace('[]', '');
    if (p.endsWith('[]')) {
      const arr = (cur[k] ??= []) as Record<string, unknown>[];
      if (arr.length === 0) arr.push({});
      cur = arr[0];
    } else cur = (cur[k] ??= {}) as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

function keepForTool(path: string, tool: string | null): boolean {
  if (tool === null) return !path.startsWith('tool_input') && !path.startsWith('tool_response');
  const t = TOOL_KEYS[tool];
  if (path.startsWith('tool_input.')) return t.input.includes(path.split('.')[1]);
  if (path.startsWith('tool_response.')) return t.response.includes(path.split('.')[1].replace('[]', ''));
  return true;
}

export function buildPayload(app: App, event: string, tool: string | null, shape: Set<string>): Record<string, unknown> {
  // `key:null` next to `key:<type>` means the key was sometimes null: keep the non-null type.
  const entries = [...shape].map((s) => { const i = s.lastIndexOf(':'); return [s.slice(0, i), s.slice(i + 1)] as const; });
  const types = new Map<string, string>();
  for (const [p, t] of entries) if (!types.has(p) || types.get(p) === 'null') types.set(p, t);
  const root: Record<string, unknown> = {};
  for (const [p, t] of [...types].sort(([a], [b]) => a.localeCompare(b))) {
    if (!keepForTool(p, tool)) continue;
    if (t === 'array') { setPath(root, p, []); continue; }
    const v = t === 'string' ? fakeString(app, event, tool, p) : t === 'number' ? 1 : t === 'boolean' ? false : null;
    if (p.endsWith('[]')) {
      const parent = p.slice(0, -2);
      setPath(root, parent, [v]);
    } else setPath(root, p, v);
  }
  return sortKeys(root) as Record<string, unknown>;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}

export function buildFixtures(dir = RUN_DIR): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [key, o] of [...observedShapes(dir)].sort(([a], [b]) => a.localeCompare(b))) {
    const [app, event] = key.split('/') as [App, string];
    const tools = TOOL_EVENTS.has(event) ? [...o.tools].sort() : [null];
    for (const tool of tools) {
      const name = tool ? `${app}/${event}.${tool}.json` : `${app}/${event}.json`;
      files[name] = JSON.stringify(buildPayload(app, event, tool, o.shape), null, 2) + '\n';
    }
  }
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes('--write')) { console.error('usage: node scripts/gen-payloads.ts --write'); process.exit(2); }
  const files = buildFixtures();
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(PAYLOAD_DIR, name.split('/')[0]), { recursive: true });
    writeFileSync(join(PAYLOAD_DIR, name), text);
  }
  console.log(`wrote ${Object.keys(files).length} payload fixtures to testdata/payloads/`);
}
