// packages/cli/src/worktree-cli.ts — `aihub worktree create --repo <abs path> --name <name>` (M11 11.4). Creates a
// worktree ONLY inside the disposable lab (`~/Developer/aihub-lab`, passwd home): every path guard is in
// daemon/src/worktree/labWorktree.ts. The CLI always passes the fixed LAB_ROOT; there is no flag to change it (tests call
// `runWorktreeCli` with a temp lab root). For any other repo the hub only prints the app's native command (spec §9).
// Exit codes: 0 created, 1 refused, 64 usage. Not a function-table row (a lab-only helper): reserved CLI root.
import { GitFailed, GitRefused } from '../../daemon/src/worktree/git.ts';
import { createLabWorktree, LAB_ROOT, OutsideLab } from '../../daemon/src/worktree/labWorktree.ts';

export const WORKTREE_USAGE = 'usage: aihub worktree create --repo <absolute path under ~/Developer/aihub-lab> --name <a-z0-9->\n';

export function runWorktreeCli(argv: string[], io: { out(s: string): void; err(s: string): void }, labRoot: string = LAB_ROOT): number {
  if (argv[0] !== 'create') { io.err(WORKTREE_USAGE); return 64; }
  let repo: string | null = null;
  let name: string | null = null;
  for (let i = 1; i < argv.length; i++) {
    const v = argv[i + 1];
    if (argv[i] === '--repo' && v !== undefined && repo === null) { repo = v; i++; }
    else if (argv[i] === '--name' && v !== undefined && name === null) { name = v; i++; }
    else { io.err(WORKTREE_USAGE); return 64; }
  }
  if (repo === null || name === null) { io.err(WORKTREE_USAGE); return 64; }
  try {
    const w = createLabWorktree({ labRoot, repo, name });
    io.out(`created ${w.path} on branch ${w.branch}\n`);
    return 0;
  } catch (e) {
    if (e instanceof OutsideLab || e instanceof GitRefused || e instanceof GitFailed) { io.err(`aihub worktree: refused: ${e.message}\n`); return 1; }
    throw e;
  }
}
