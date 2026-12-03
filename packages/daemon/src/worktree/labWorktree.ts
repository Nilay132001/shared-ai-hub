// packages/daemon/src/worktree/labWorktree.ts — 11.4 lab-only worktree creation (spec §9: "in the disposable lab it may
// create them itself"). Every path — the lab root, the repo, its git common dir and the new worktree — must resolve
// inside ~/Developer/aihub-lab; symlinks out of the lab, `..`, a repo whose .git lives elsewhere, or an existing target
// are refused BEFORE git runs; no directory is created through a link (fix round 1, M11-I5). The CLI passes the fixed lab
// root; only tests pass a temp lab root. Repos whose own git config can run programs are refused by `git()` (M11-I4).
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { git } from './git.ts';
import { isInsideRoot, NAME } from './names.ts';

/** Built from the passwd home (not $HOME), like the M12 real-home guard (M11-M2). */
export const LAB_ROOT = join(userInfo().homedir, 'Developer', 'aihub-lab');

export class OutsideLab extends Error { constructor(m: string) { super(m); this.name = 'OutsideLab'; } }

function real(p: string, what: string): string {
  if (!isAbsolute(p)) throw new OutsideLab(`${what} must be an absolute path`);
  try { return realpathSync.native(p); } catch { throw new OutsideLab(`${what} does not exist: ${p}`); }
}

export interface LabWorktree { path: string; branch: string; worktreeRoot: string }

export function createLabWorktree(o: { labRoot: string; repo: string; name: string }): LabWorktree {
  if (!NAME.test(o.name)) throw new OutsideLab(`bad worktree name ${JSON.stringify(o.name)}: 1-63 of a-z 0-9 -`);
  const st = lstatSync(o.labRoot, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new OutsideLab('lab root must be a real directory (not a link)');
  const lab = real(o.labRoot, 'lab root');
  const repo = real(o.repo, 'repo');
  if (!isInsideRoot(lab, repo) || repo === lab) throw new OutsideLab(`repo is outside the lab: ${repo}`);
  const top = realpathSync.native(git(repo, ['rev-parse', '--show-toplevel']).toString('utf8').trim());
  if (top !== repo) throw new OutsideLab('repo must be the working-tree root');
  const common = realpathSync.native(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).toString('utf8').trim());
  if (!isInsideRoot(lab, common)) throw new OutsideLab(`the repo's git directory is outside the lab: ${common}`);
  const branch = `aihub/${o.name}`;
  git(repo, ['check-ref-format', '--branch', branch]);
  // create <lab>/worktrees/<repo> one level at a time, refusing any existing link or non-directory first
  let parent = lab;
  for (const seg of ['worktrees', basename(repo)]) {
    parent = join(parent, seg);
    const pst = lstatSync(parent, { throwIfNoEntry: false });
    if (pst && (pst.isSymbolicLink() || !pst.isDirectory())) throw new OutsideLab(`not a real directory inside the lab: ${parent}`);
    if (!pst) mkdirSync(parent, { mode: 0o700 });
  }
  if (!isInsideRoot(lab, realpathSync.native(parent))) throw new OutsideLab('worktree parent escaped the lab');
  const target = join(parent, o.name);
  if (lstatSync(target, { throwIfNoEntry: false })) throw new OutsideLab(`target exists: ${target}`);
  git(repo, ['worktree', 'add', '-b', branch, target, 'HEAD']);
  return { path: target, branch, worktreeRoot: realpathSync.native(target) };
}
