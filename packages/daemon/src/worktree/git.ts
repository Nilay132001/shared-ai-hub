// packages/daemon/src/worktree/git.ts — fixed-argv git for the worktree coordinator with the SafeGit protections of
// spec §7.3: SafeGit env and flags (no hooks, no fsmonitor, no global/system config, no pager, no prompts) AND the
// vendored repo-config gate (fix round 1, M11-I4): before every command the repository's own config is listed and the
// call is refused when it can run programs (filter drivers, *.command, include, …) or moves the work tree
// (core.worktree). Never runs a shell.
import { execFileSync } from 'node:child_process';
import { SAFE_GIT_ENV, SAFE_GIT_FLAGS } from '../../../core/src/vendor-companion/src/git/safeGit.ts';
import { describeKeys, parseConfigList, programKeys, repoShapeKeys } from '../../../core/src/vendor-companion/src/git/configGate.ts';

export const GIT = '/usr/bin/git';

export class GitFailed extends Error {
  readonly status: number | null;
  constructor(args: string[], status: number | null, stderr: string) {
    super(`git ${args[0] ?? ''} failed (${String(status)}): ${stderr.trim().split('\n')[0] ?? ''}`);
    this.name = 'GitFailed'; this.status = status;
  }
}

export class GitRefused extends Error {
  readonly reason: string;
  constructor(reason: string) { super(`repository refused: ${reason}`); this.name = 'GitRefused'; this.reason = reason; }
}

function raw(cwd: string, args: string[], opts: { timeoutMs?: number; maxBytes?: number }): Buffer {
  try {
    return execFileSync(GIT, ['-C', cwd, ...args], {
      env: { ...SAFE_GIT_ENV }, timeout: opts.timeoutMs ?? 10_000, maxBuffer: opts.maxBytes ?? 16 << 20, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    const err = e as { status?: number | null; stderr?: Buffer };
    throw new GitFailed(args, err.status ?? null, err.stderr?.toString('utf8') ?? '');
  }
}

/** The vendored SafeGit gate. Listed WITHOUT the -c safety flags (those are command-scope keys the gate would flag). */
export function checkRepoConfig(cwd: string): void {
  const out = raw(cwd, ['config', '--list', '--null', '--show-scope', '--no-includes'], { maxBytes: 1 << 20 }).toString('utf8');
  const entries = parseConfigList(out);
  const bad = programKeys(entries);
  if (bad.length > 0) throw new GitRefused(`its git config can run programs (${describeKeys(bad)})`);
  const shape = repoShapeKeys(entries);
  if (shape.length > 0) throw new GitRefused(`its git config moves the work tree (${describeKeys(shape)})`);
}

export function git(cwd: string, args: string[], opts: { timeoutMs?: number; maxBytes?: number } = {}): Buffer {
  checkRepoConfig(cwd);
  return raw(cwd, [...SAFE_GIT_FLAGS, ...args], opts);
}
