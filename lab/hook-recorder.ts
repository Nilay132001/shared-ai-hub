// lab/hook-recorder.ts
import { appendFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { encodeLine, type App, type HookRecord, type Mode } from './lib/record.ts';
import { extract, contextOutput, shapeOf } from './lib/extract.ts';
import { resolvePlan } from './lib/plan.ts';
import { DEFAULT_LAB_ROOT } from './lib/paths.ts';

const started = Date.now() - Math.round(process.uptime() * 1000);

// No defaults here: argv mode (Claude, Cursor) is recognised by any per-event flag being present.
const { values } = parseArgs({
  options: {
    app: { type: 'string' }, event: { type: 'string' }, log: { type: 'string' },
    mode: { type: 'string' },
    deny: { type: 'string', multiple: true },
    'deny-edit': { type: 'string', multiple: true },
    watch: { type: 'string', multiple: true },
    'sleep-ms': { type: 'string' },
    context: { type: 'string' },
  },
});
const PER_EVENT = ['log', 'mode', 'deny', 'deny-edit', 'watch', 'sleep-ms', 'context'] as const;
const argvMode = PER_EVENT.some((k) => values[k] !== undefined);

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

interface Effective { log: string; mode: Mode; deny: string[]; denyEdit: string[]; watch: string[]; sleepMs: number; context: string }

function effective(): Effective | null {
  if (argvMode) {
    return { log: values.log ?? '/dev/null', mode: (values.mode ?? 'record') as Mode, deny: values.deny ?? [],
      denyEdit: values['deny-edit'] ?? [], watch: values.watch ?? [], sleepMs: Number(values['sleep-ms'] ?? '0'), context: values.context ?? '' };
  }
  // Stable hooks (Codex): per-run behaviour comes from the lab plan file. Outside a lab run there is none: stay inert.
  const plan = resolvePlan(process.env.HOOKLAB_PLAN, x.cwd, DEFAULT_LAB_ROOT, values.app ?? '');
  const m = plan?.modes[event];
  if (!plan || !m) return null;
  return { log: plan.log, mode: m, deny: m === 'deny' ? plan.deny : [], denyEdit: m === 'deny' ? plan.denyEdit : [], watch: plan.watch,
    sleepMs: m === 'sleep' && plan.slow?.event === event ? plan.slow.ms : 0,
    context: m === 'context' && plan.context?.event === event ? plan.context.text : '' };
}

const eff = effective();
if (!eff) process.exit(0); // silent: no log line, no output
const { mode, deny, denyEdit } = eff;
const matched = [...deny, ...denyEdit, ...eff.watch].filter((s) => s !== '' && x.haystack.includes(s));
const blocked = mode === 'deny' && (deny.some((s) => matched.includes(s)) || (x.editLike && denyEdit.some((s) => matched.includes(s))));
// Canaries are detected by a fixed pattern, never by values passed to the hook: Claude echoes the hook
// command line (and any file path on it) in deny results. Only the lowercased name is recorded.
const canaries = [...new Set([...raw.matchAll(/LAB_CANARY_([A-Z]+)_[A-Z0-9]+/g)].map((m) => m[1].toLowerCase()))];

const rec: HookRecord = {
  v: 1, t: started, pid: process.pid, app: values.app as App, event, payloadEvent: x.payloadEvent,
  tool: x.tool, keys: Object.keys(payload).sort(), shape: shapeOf(payload), session: x.session, sessionId: x.sessionId,
  cwd: x.cwd, transcript: x.transcriptPath ? (existsSync(x.transcriptPath) ? 'exists' : 'missing') : 'none',
  transcriptPath: x.transcriptPath, status: x.status, mode, matched, editLike: x.editLike, canaries, blocked,
  durMs: Date.now() - started,
};

try {
  appendFileSync(eff.log, encodeLine(rec));
} catch (e) {
  process.stderr.write(`hooklab: log write failed: ${(e as Error).message}\n`);
}

if (blocked) {
  process.stderr.write('hooklab: blocked by lab policy\n');
  process.exit(2);
}
if (mode === 'sleep') await new Promise((r) => setTimeout(r, eff.sleepMs));
if (mode === 'crash') {
  process.stdout.write('{not json');
  process.exit(1);
}
if (mode === 'context') process.stdout.write(contextOutput(rec.app, event, eff.context));
process.exit(0);
