// packages/daemon/src/attribution/git-ignore.ts — which worktree-relative paths git ignores, via
// `git check-ignore --stdin -z` run in the worktree (read-only; never writes to the repo).
import { spawn } from 'node:child_process';

export function gitIgnored(root: string, relPaths: string[], git = 'git'): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    if (relPaths.length === 0) { resolve(new Set()); return; }
    // Review M2: the daemon's own GIT_* variables never redirect git; the repo's fsmonitor program never runs.
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    env.GIT_OPTIONAL_LOCKS = '0';
    const p = spawn(git, ['-c', 'core.fsmonitor=false', '-C', root, 'check-ignore', '--stdin', '-z'], { stdio: ['pipe', 'pipe', 'pipe'], env });
    const chunks: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (d: Buffer) => chunks.push(d));
    p.stderr.on('data', (d: Buffer) => { if (err.length < 4096) err += d.toString('utf8'); });
    p.on('error', reject);
    p.on('close', (code) => {
      // exit 0: some ignored; 1: none ignored; anything else: error
      // A root that is not a git repository has nothing git ignores (otherwise every batch would fail and rescan forever).
      if (code === 128 && /not a git repository/i.test(err)) { resolve(new Set()); return; }
      if (code !== 0 && code !== 1) { reject(new Error(`git check-ignore exited ${code}`)); return; }
      resolve(new Set(Buffer.concat(chunks).toString('utf8').split('\0').filter((s) => s !== '')));
    });
    p.stdin.end(relPaths.join('\0') + '\0');
  });
}
