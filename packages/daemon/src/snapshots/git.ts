// packages/daemon/src/snapshots/git.ts — run git with a clean environment. Source-repo commands keep the user's git
// config (so ignore rules match what the user sees) but never run fsmonitor or hooks and never take optional locks;
// store commands ignore global and system config entirely.
import { execFileSync, spawn } from 'node:child_process';

export class GitError extends Error {
  readonly code: number | null;
  readonly stderr: string;
  constructor(message: string, code: number | null, stderr: string) { super(message); this.code = code; this.stderr = stderr; }
}

export interface GitEnv { [k: string]: string }

/** process.env without any GIT_* variable (a daemon started from a git hook must not inherit GIT_DIR etc.). */
export function cleanEnv(extra: GitEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_') && v !== undefined) env[k] = v;
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';
  return { ...env, ...extra };
}

export const SOURCE_FLAGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false'];
export const STORE_ENV: GitEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

export interface GitOpts { cwd?: string; env?: GitEnv; input?: string | Buffer; maxBuffer?: number; timeoutMs?: number }

/** The git subcommand of an argument list (skips `-c k=v`, `--git-dir X`, `--work-tree X`, `-C X`). */
export function subcommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (['-c', '--git-dir', '--work-tree', '-C'].includes(args[i])) { i++; continue; }
    if (!args[i].startsWith('-')) return args[i];
  }
  return '?';
}

export function gitSync(args: string[], o: GitOpts = {}): Buffer {
  try {
    return execFileSync('git', args, { cwd: o.cwd, env: cleanEnv(o.env), input: o.input, maxBuffer: o.maxBuffer ?? 1 << 30,
      stdio: ['pipe', 'pipe', 'pipe'], timeout: o.timeoutMs, killSignal: 'SIGKILL' });
  } catch (e) {
    const x = e as { status?: number; stderr?: Buffer; message: string };
    const stderr = x.stderr?.toString('utf8') ?? '';
    throw new GitError(`git ${subcommand(args)} failed: ${stderr.trim().slice(0, 300)}`, x.status ?? null, stderr);
  }
}

export const gitText = (args: string[], o: GitOpts = {}): string => gitSync(args, o).toString('utf8');

/** Splits NUL-terminated output; drops the trailing empty element. */
export function splitZ(b: Buffer | string): string[] {
  const s = typeof b === 'string' ? b : b.toString('utf8');
  const parts = s.split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

export interface StreamingGit {
  write(chunk: string | Buffer): Promise<void>;
  end(): Promise<{ stdout: Buffer; stderr: string }>;
  kill(): void;
}

/** A git process fed through stdin with backpressure (used for fast-import). `signal` aborts it (deadline). */
export function gitStream(args: string[], o: GitOpts & { signal?: AbortSignal } = {}): StreamingGit {
  const child = spawn('git', args, { cwd: o.cwd, env: cleanEnv(o.env), stdio: ['pipe', 'pipe', 'pipe'], signal: o.signal });
  const out: Buffer[] = [];
  const errb: Buffer[] = [];
  child.stdout.on('data', (d: Buffer) => out.push(d));
  child.stderr.on('data', (d: Buffer) => errb.push(d));
  let failure: Error | null = null;
  child.on('error', (e) => { failure = e; });
  child.stdin.on('error', (e) => { failure ??= e; });
  const done = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return {
    write(chunk) {
      if (failure) return Promise.reject(failure);
      if (child.stdin.write(chunk)) return Promise.resolve();
      return new Promise((res, rej) => {
        const onDrain = () => { cleanup(); res(); };
        const onClose = () => { cleanup(); rej(failure ?? new GitError('git exited while writing', null, Buffer.concat(errb).toString('utf8'))); };
        const cleanup = () => { child.stdin.off('drain', onDrain); child.off('close', onClose); };
        child.stdin.once('drain', onDrain);
        child.once('close', onClose);
      });
    },
    async end() {
      child.stdin.end();
      const code = await done;
      const stderr = Buffer.concat(errb).toString('utf8');
      if (failure) throw failure;
      if (code !== 0) throw new GitError(`git ${subcommand(args)} exited ${code}: ${stderr.trim().slice(0, 300)}`, code, stderr);
      return { stdout: Buffer.concat(out), stderr };
    },
    kill() { child.kill('SIGKILL'); },
  };
}

/** Quote a path for fast-import (C-style, always quoted). */
export function fastImportPath(p: string): string {
  let s = '"';
  for (const b of Buffer.from(p, 'utf8')) {
    if (b === 0x22) s += '\\"';
    else if (b === 0x5c) s += '\\\\';
    else if (b === 0x0a) s += '\\n';
    else if (b < 0x20 || b >= 0x7f) s += '\\' + b.toString(8).padStart(3, '0');
    else s += String.fromCharCode(b);
  }
  return s + '"';
}
