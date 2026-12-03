// packages/daemon/src/worktree/discovery.ts — 11.1: worktrees of a repository from `git worktree list --porcelain -z`,
// with their M2 worktree ids, mapped to the active task of each worktree (M8 lookup). Metadata only.
import { realpathSync } from 'node:fs';
import { worktreeId } from '../../../core/src/ids.ts';
import { git, type GitOpts } from './git.ts';

export interface WorktreeInfo {
  path: string; worktreeId: string | null;      // null when the directory is gone (prunable)
  head: string | null; branch: string | null; detached: boolean; bare: boolean;
  locked: string | null; prunable: string | null; // reason text ('' when git gives none)
}

/** Parses `git worktree list --porcelain -z`: NUL-terminated lines, records separated by an empty line. */
export function parsePorcelainZ(out: string): Omit<WorktreeInfo, 'worktreeId'>[] {
  const recs: Omit<WorktreeInfo, 'worktreeId'>[] = [];
  let cur: Omit<WorktreeInfo, 'worktreeId'> | null = null;
  for (const line of out.split('\0')) {
    if (line === '') { if (cur) recs.push(cur); cur = null; continue; }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const val = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') { if (cur) recs.push(cur); cur = { path: val, head: null, branch: null, detached: false, bare: false, locked: null, prunable: null }; continue; }
    if (!cur) throw new Error(`porcelain: ${key} before worktree`);
    if (key === 'HEAD') cur.head = val;
    else if (key === 'branch') cur.branch = val.startsWith('refs/heads/') ? val.slice('refs/heads/'.length) : val;
    else if (key === 'detached') cur.detached = true;
    else if (key === 'bare') cur.bare = true;
    else if (key === 'locked') cur.locked = val;
    else if (key === 'prunable') cur.prunable = val;
  }
  if (cur) recs.push(cur);
  return recs;
}

const idOf = (p: string): string | null => { try { realpathSync(p); return worktreeId(p); } catch { return null; } };

/** Optional `until`/`clock` deadline (impl-review I2) is passed to every git process. */
export type DeadlineOpts = Pick<GitOpts, 'until' | 'clock'>;

export function listWorktrees(repo: string, opts: DeadlineOpts = {}): WorktreeInfo[] {
  const out = git(repo, ['worktree', 'list', '--porcelain', '-z'], opts).toString('utf8');
  return parsePorcelainZ(out).map((w) => ({ ...w, worktreeId: w.bare ? null : idOf(w.path) }));
}

/** The repository identity shared by all its worktrees: realpath of the git common dir. */
export function commonDir(repo: string, opts: DeadlineOpts = {}): string {
  const out = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'], opts).toString('utf8').trim();
  return realpathSync(out);
}

export interface TaskLookup { activeTask(worktreeId: string): string | null }

export function mapToTasks(ws: WorktreeInfo[], tasks: TaskLookup): { worktree: WorktreeInfo; task: string | null }[] {
  return ws.map((w) => ({ worktree: w, task: w.worktreeId === null ? null : tasks.activeTask(w.worktreeId) }));
}
