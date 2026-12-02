// packages/cli/src/fn-cli.ts — the `aihub` function commands, GENERATED from the function table (contract
// m10-functions.md §4). Parsing, the RPC call and exit codes live here; `main.ts` only dispatches to `cliMain` for
// non-reserved roots. Human output is a stable key: value rendering of `data`; `--json` prints the RPC envelope.
import { resolve as resolvePath } from 'node:path';
import { EXIT_DEGRADED, exitCodeFor, FUNCTIONS, RESERVED_CLI_ROOTS, rpcMethodOf } from '../../core/src/contracts/functions.ts';
import type { FnRow } from '../../core/src/contracts/functions.ts';
import { localHealthFallback, safeWorktreeId } from '../../core/src/contracts/mcp-health.ts';
import { isApp } from '../../core/src/types.ts';
import type { App } from '../../core/src/types.ts';

export type Call = (method: string, params: Record<string, unknown>) => Promise<unknown>;
export interface CliEnv { cwd: string; now(): number; out(s: string): void; err(s: string): void; call: Call }
export type Parsed = { ok: true; row: FnRow; input: Record<string, unknown>; json: boolean } | { ok: false; message: string };

const OFFLINE = new Set(['ENOENT', 'ECONNREFUSED', 'timeout', 'ECONNRESET', 'EPIPE']);

export function usage(): string {
  const lines = FUNCTIONS.map((r) => {
    const pos = r.cli.positionals.map((p) => (p.required ? p.name : `[${p.name}]`)).join(' ');
    const flags = Object.entries(r.cli.flags).map(([f, a]) => (a.kind === 'bool' || a.kind === 'const' ? `[${f}]` : `[${f} X]`)).join(' ');
    return `  aihub ${[...r.cli.path, pos, flags].filter(Boolean).join(' ')}`;
  });
  return `usage:\n${lines.join('\n')}\n  (add --json for the raw response)\n`;
}

function convert(kind: string, raw: string, cwd: string): unknown {
  switch (kind) {
    case 'int': return /^-?\d+$/.test(raw) ? Number(raw) : raw;      // left as a string → schema rejects it (invalid-input)
    case 'abspath': return resolvePath(cwd, raw);
    default: return raw;
  }
}

export function parseArgv(argv: string[], cwd: string): Parsed {
  const rows = [...FUNCTIONS].sort((a, b) => b.cli.path.length - a.cli.path.length);
  const row = rows.find((r) => r.cli.path.every((p, i) => argv[i] === p));
  if (!row) return { ok: false, message: 'unknown command' };
  const input: Record<string, unknown> = {};
  const rest = argv.slice(row.cli.path.length);
  const pos: string[] = [];
  let json = false;
  let endOfOptions = false;                        // after `--` every word is a positional (review Minor 8)
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!endOfOptions && a === '--') { endOfOptions = true; continue; }
    if (!endOfOptions && a === '--json') { json = true; continue; }
    if (!endOfOptions && a.startsWith('--')) {
      const spec = Object.hasOwn(row.cli.flags, a) ? row.cli.flags[a] : undefined;
      if (!spec) return { ok: false, message: `unknown option ${a}` };
      if (Object.hasOwn(input, spec.key)) return { ok: false, message: `option given twice: ${spec.key}` };
      if (spec.kind === 'bool') input[spec.key] = true;
      else if (spec.kind === 'const') input[spec.key] = spec.value;
      else {
        const v = rest[++i];
        if (v === undefined) return { ok: false, message: `missing value for ${a}` };
        if (spec.kind === 'app' && !isApp(v)) return { ok: false, message: `${a} must be claude, codex or cursor` };
        input[spec.key] = convert(spec.kind, v, cwd);
      }
    } else pos.push(a);
  }
  if (pos.length > row.cli.positionals.length) return { ok: false, message: 'too many arguments' };
  for (const [i, p] of row.cli.positionals.entries()) {
    const v = pos[i];
    if (v === undefined) { if (p.required) return { ok: false, message: `missing ${p.name}` }; continue; }
    if (p.kind === 'session-key') {
      const m = /^(claude|codex|cursor):(.+)$/.exec(v);
      if (!m) return { ok: false, message: `${p.name} must be <app>:<session id>` };
      input.app = m[1]; input.sessionId = m[2];
    } else input[p.key] = convert(p.kind, v, cwd);
  }
  return { ok: true, row, input, json };
}

function render(x: unknown, indent = ''): string {
  if (x === null || typeof x !== 'object') return `${JSON.stringify(x)}\n`;
  if (Array.isArray(x)) return x.length === 0 ? '[]\n' : '\n' + x.map((e) => `${indent}- ${render(e, indent + '  ').trimStart()}`).join('');
  const ents = Object.entries(x as Record<string, unknown>);
  if (ents.length === 0) return '{}\n';
  return '\n' + ents.map(([k, v]) => `${indent}${k}: ${render(v, indent + '  ').replace(/^\n/, '\n')}`).join('');
}

function degraded(fn: string, data: unknown): boolean {
  const d = data as { status?: string; overall?: string; health?: { overall?: string } };
  if (fn === 'health_check') return d.overall === 'degraded';
  if (fn === 'takeover_task') return d.status !== 'complete';
  if (fn === 'verify_context') return d.health?.overall === 'degraded';
  return false;
}

export async function cliMain(argv: string[], env: CliEnv): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === 'help') { env.out(usage()); return argv.length === 0 ? 64 : 0; }
  if ((RESERVED_CLI_ROOTS as readonly string[]).includes(argv[0])) { env.err(`aihub ${argv[0]}: handled by its own command\n`); return 64; }
  const p = parseArgv(argv, env.cwd);
  if (!p.ok) { env.err(`aihub: ${p.message}\n${usage()}`); return 64; }
  const params = { input: p.input, caller: { surface: 'cli', client: null, sessionId: null, cwd: env.cwd } };
  let res: { data: unknown };
  try {
    res = (await env.call(rpcMethodOf(p.row.name), params)) as { data: unknown };
  } catch (e) {
    const code = (e as { code?: string }).code ?? 'internal';
    const msg = (e as { message?: string }).message ?? code;
    if (OFFLINE.has(code)) {
      if (p.row.name === 'health_check') {
        const app = (p.input.app as App | undefined) ?? 'claude';
        const rep = localHealthFallback(app, safeWorktreeId((p.input.worktree as string | undefined) ?? env.cwd), code, env.now());
        env.out(p.json ? JSON.stringify({ v: 1, fn: 'health_check', fnVersion: 1, data: rep, meta: { auditId: null, caller: { app: 'user', proven: false, surface: 'cli' }, redactions: 0, truncated: false, offline: true } }) + '\n'
          : `hub offline\n${render(rep).trimStart()}`);
        return EXIT_DEGRADED;
      }
      env.err(`aihub: hub offline (daemon-unavailable: ${code})\n`);
      return exitCodeFor('daemon-unavailable');
    }
    env.err(`aihub: ${OFFLINE.has(code) ? 'hub offline' : msg}\n`);
    return exitCodeFor(code);
  }
  env.out(p.json ? JSON.stringify(res) + '\n' : render(res.data).trimStart());
  return degraded(p.row.name, res.data) ? EXIT_DEGRADED : 0;
}
