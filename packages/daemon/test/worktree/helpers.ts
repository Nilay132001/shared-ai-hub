// helpers.ts — temp "lab roots" with throwaway git repos. Never touches ~/Developer/aihub-lab or any real repo.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ENV = { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
export const g = (cwd: string, ...args: string[]): string =>
  execFileSync('/usr/bin/git', ['-c', 'user.name=lab', '-c', 'user.email=lab@example.invalid', '-c', 'init.defaultBranch=main',
    '-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], { env: ENV, encoding: 'utf8' });

export function tempLab(): string { return realpathSync(mkdtempSync(join(tmpdir(), 'aihub-lab-'))); }

export function labRepo(lab: string, name = 'repo'): string {
  const repo = join(lab, name);
  mkdirSync(repo);
  g(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  writeFileSync(join(repo, 'b.txt'), 'b\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-q', '-m', 'init');
  return repo;
}
