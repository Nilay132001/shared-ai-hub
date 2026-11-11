// lab/hook-recorder.ts
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { encodeLine, type App, type HookRecord, type Mode } from './lib/record.ts';
import { extract, contextOutput, shapeOf } from './lib/extract.ts';

const started = Date.now() - Math.round(process.uptime() * 1000);

const { values } = parseArgs({
  options: {
    app: { type: 'string' }, event: { type: 'string' }, log: { type: 'string' },
    mode: { type: 'string', default: 'record' },
    deny: { type: 'string', multiple: true, default: [] },
    'deny-edit': { type: 'string', multiple: true, default: [] },
    watch: { type: 'string', multiple: true, default: [] },
    'canary-file': { type: 'string' },
    'sleep-ms': { type: 'string', default: '0' },
    context: { type: 'string', default: '' },
  },
});

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { s += c; });
    process.stdin.on('end', () => resolve(s));
    process.stdin.on('error', () => resolve(s));
  });
}

const raw = await readStdin();
let payload: Record<string, unknown>;
try {
  const parsed: unknown = JSON.parse(raw);
  payload = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : { _unparsed: raw.length };
} catch {
  payload = { _unparsed: raw.length };
}

const x = extract(payload);
const event = values.event ?? '?';
const mode = values.mode as Mode;
const deny = values.deny ?? [];
const denyEdit = values['deny-edit'] ?? [];
const matched = [...deny, ...denyEdit, ...(values.watch ?? [])].filter((s) => s !== '' && x.haystack.includes(s));
const blocked = mode === 'deny' && (deny.some((s) => matched.includes(s)) || (x.editLike && denyEdit.some((s) => matched.includes(s))));
// Canary values live in a file, not on argv: Claude echoes the hook command line in deny results.
function loadCanaries(path: string | undefined): [string, string][] {
  if (!path) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    return Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string');
  } catch {
    return [];
  }
}
const canaries = loadCanaries(values['canary-file'])
  .filter(([name, value]) => name && value && raw.includes(value))
  .map(([name]) => name);

const rec: HookRecord = {
  v: 1, t: started, pid: process.pid, app: values.app as App, event, payloadEvent: x.payloadEvent,
  tool: x.tool, keys: Object.keys(payload).sort(), shape: shapeOf(payload), session: x.session, sessionId: x.sessionId,
  cwd: x.cwd, transcript: x.transcriptPath ? (existsSync(x.transcriptPath) ? 'exists' : 'missing') : 'none',
  transcriptPath: x.transcriptPath, status: x.status, mode, matched, editLike: x.editLike, canaries, blocked,
  durMs: Date.now() - started,
};

try {
  appendFileSync(values.log ?? '/dev/null', encodeLine(rec));
} catch (e) {
  process.stderr.write(`hooklab: log write failed: ${(e as Error).message}\n`);
}

if (blocked) {
  process.stderr.write('hooklab: blocked by lab policy\n');
  process.exit(2);
}
if (mode === 'sleep') await new Promise((r) => setTimeout(r, Number(values['sleep-ms'])));
if (mode === 'crash') {
  process.stdout.write('{not json');
  process.exit(1);
}
if (mode === 'context') process.stdout.write(contextOutput(rec.app, event, values.context ?? ''));
process.exit(0);
