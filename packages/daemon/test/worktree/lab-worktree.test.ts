// lab-worktree.test.ts — 11.4: the lab-only creation helper and its path guard (temp lab roots only).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createLabWorktree, LAB_ROOT, OutsideLab } from '../../src/worktree/labWorktree.ts';
import { g, labRepo, tempLab } from './helpers.ts';

test('lab helper: the production root is ~/Developer/aihub-lab', () => {
  assert.ok(LAB_ROOT.endsWith('/Developer/aihub-lab'));
});

test('path guard: nothing outside the lab root, no links out, no foreign .git, no bad names, no existing target', () => {
  const lab = tempLab();
  const outside = tempLab();
  const outRepo = labRepo(outside, 'prod-like');
  const before = g(outRepo, 'worktree', 'list', '--porcelain');
  const refuse = (o: { labRoot: string; repo: string; name: string }, re: RegExp) => assert.throws(() => createLabWorktree(o), (e: Error) => e instanceof OutsideLab && re.test(e.message));
  refuse({ labRoot: lab, repo: outRepo, name: 'x' }, /outside the lab/);
  symlinkSync(outRepo, join(lab, 'link'));
  refuse({ labRoot: lab, repo: join(lab, 'link'), name: 'x' }, /outside the lab/);
  refuse({ labRoot: lab, repo: join(lab, '..', outRepo.split('/').slice(-2).join('/')), name: 'x' }, /outside the lab/);
  refuse({ labRoot: lab, repo: lab, name: 'x' }, /outside the lab/);
  const linkLab = join(outside, 'lab-link'); symlinkSync(lab, linkLab);
  refuse({ labRoot: linkLab, repo: join(lab, 'link'), name: 'x' }, /real directory/);
  // a repo inside the lab whose git directory lives outside it (gitdir file)
  const foreign = join(lab, 'foreign'); mkdirSync(foreign);
  g(outside, 'init', '-q', '--separate-git-dir', join(outside, 'foreign.git'), foreign);
  refuse({ labRoot: lab, repo: foreign, name: 'x' }, /git directory is outside the lab/);
  const repo = labRepo(lab);
  for (const bad of ['../x', 'X', '', 'a/b', '-x', 'a'.repeat(64)]) refuse({ labRoot: lab, repo, name: bad }, /bad worktree name/);
  refuse({ labRoot: lab, repo: join(repo, 'sub-not-root'), name: 'x' }, /does not exist/);
  createLabWorktree({ labRoot: lab, repo, name: 'ok' });
  refuse({ labRoot: lab, repo, name: 'ok' }, /target exists/);
  assert.equal(g(outRepo, 'worktree', 'list', '--porcelain'), before, 'the outside repo gained no worktree');
});

test('M11-I5: a symlinked <lab>/worktrees is refused before anything is created outside the lab', () => {
  const lab = tempLab();
  const outside = tempLab();
  const repo = labRepo(lab);
  symlinkSync(outside, join(lab, 'worktrees'));
  assert.throws(() => createLabWorktree({ labRoot: lab, repo, name: 'x' }), (e: Error) => e instanceof OutsideLab && /not a real directory inside the lab/.test(e.message));
  assert.deepEqual(readdirSync(outside), [], 'nothing created outside the lab');
  const lab2 = tempLab();
  const repo2 = labRepo(lab2);
  mkdirSync(join(lab2, 'worktrees'));
  symlinkSync(outside, join(lab2, 'worktrees', 'repo'));
  assert.throws(() => createLabWorktree({ labRoot: lab2, repo: repo2, name: 'y' }), /not a real directory inside the lab/);
  assert.deepEqual(readdirSync(outside), []);
});
