// packages/daemon/src/attribution/git-ignore.ts — which worktree-relative paths git ignores, via
// `git check-ignore --stdin -z` run in the worktree (read-only; never writes to the repo).
import { spawn } from 'node:child_process';

export function gitIgnored(root: string, relPaths: string[], git = 'git'): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    if (relPaths.length === 0) { resolve(new Set()); return; }
    const p = spawn(git, ['-C', root, 'check-ignore', '--stdin', '-z'], { stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    const chunks: Buffer[] = [];
    p.stdout.on('data', (d: Buffer) => chunks.push(d));
    p.on('error', reject);
    p.on('close', (code) => {
      // exit 0: some ignored; 1: none ignored; anything else: error
      if (code !== 0 && code !== 1) { reject(new Error(`git check-ignore exited ${code}`)); return; }
      resolve(new Set(Buffer.concat(chunks).toString('utf8').split('\0').filter((s) => s !== '')));
    });
    p.stdin.end(relPaths.join('\0') + '\0');
  });
}
