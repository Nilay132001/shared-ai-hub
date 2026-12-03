// packages/daemon/src/worktree/overlap.ts — 11.3 overlap warnings: a worktree-relative path changed in two or more
// worktrees of the same repository (uncommitted, untracked, or committed since the merge base with the base ref).
// Detection only (spec §11: conflict prevention is best effort); nothing is blocked.
import { git, type GitOpts } from './git.ts';

export type ChangeKind = 'uncommitted' | 'committed';
export interface WorktreeChanges { worktreeId: string; paths: Map<string, ChangeKind> }
export interface Overlap { path: string; worktrees: { worktreeId: string; kind: ChangeKind }[] }

/** `git status --porcelain=v1 -z`: "XY path\0", renames/copies add "\0origPath". Returns paths (both sides of renames). */
export function parseStatusZ(out: string): string[] {
  const parts = out.split('\0');
  const paths: string[] = [];
  for (let k = 0; k < parts.length; k++) {
    const e = parts[k];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    paths.push(e.slice(3));
    if (xy[0] === 'R' || xy[0] === 'C') { k++; if (parts[k]) paths.push(parts[k]); }
  }
  return paths;
}

export function changesOf(worktreePath: string, worktreeId: string, baseRef: string, timeoutMs = 10_000, bound: Pick<GitOpts, 'until' | 'clock'> = {}): WorktreeChanges {
  const paths = new Map<string, ChangeKind>();
  const o: GitOpts = { timeoutMs, ...bound };   // `bound` re-derives the remaining time before every git process
  let base: string | null = null;
  try { base = git(worktreePath, ['merge-base', 'HEAD', baseRef], o).toString('utf8').trim(); } catch { base = null; }
  if (base) {
    const committed = git(worktreePath, ['diff', '--no-renames', '--name-only', '-z', `${base}..HEAD`], o).toString('utf8');
    for (const p of committed.split('\0')) if (p) paths.set(p, 'committed');
  }
  const st = git(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], o).toString('utf8');
  for (const p of parseStatusZ(st)) paths.set(p, 'uncommitted');
  return { worktreeId, paths };
}

export function findOverlaps(ws: WorktreeChanges[]): Overlap[] {
  const by = new Map<string, { worktreeId: string; kind: ChangeKind }[]>();
  for (const w of ws) for (const [p, kind] of w.paths) {
    const l = by.get(p) ?? [];
    l.push({ worktreeId: w.worktreeId, kind });
    by.set(p, l);
  }
  return [...by].filter(([, l]) => l.length > 1).map(([path, worktrees]) => ({ path, worktrees })).sort((a, b) => (a.path < b.path ? -1 : 1));
}
