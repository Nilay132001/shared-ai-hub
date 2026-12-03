// worktree-cli.test.ts — `aihub worktree create` (M11 11.4): creates only inside the lab root. In-process runs use a
// temp lab root (the only override, a function argument); the subprocess run uses the real fixed lab root with a temp
// HOME and a repo OUTSIDE it, so it is refused and nothing is created anywhere.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWorktreeCli } from '../src/worktree-cli.ts';
import { g, labRepo, tempLab } from '../../daemon/test/worktree/helpers.ts';

const CLI = fileURLToPath(new URL('../src/main.ts', import.meta.url));
function io() { const out: string[] = []; const err: string[] = []; return { out, err, io: { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); } } }; }

test('in-process: creates aihub/<name> under <lab>/worktrees/<repo>/<name>; usage errors 64; outside the lab 1', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const a = io();
  assert.equal(runWorktreeCli(['create', '--repo', repo, '--name', 'w1'], a.io, lab), 0, a.err.join(''));
  assert.equal(a.out.join(''), `created ${join(lab, 'worktrees', 'repo', 'w1')} on branch aihub/w1\n`);
  assert.match(g(repo, 'worktree', 'list', '--porcelain'), /branch refs\/heads\/aihub\/w1/);
  for (const bad of [[], ['list'], ['create', '--repo', repo], ['create', '--repo', repo, '--name', 'x', '--lab-root', lab], ['create', '--name', 'x', '--name', 'y']]) {
    assert.equal(runWorktreeCli(bad, io().io, lab), 64, bad.join(' '));
  }
  const outside = labRepo(tempLab(), 'prod-like');
  const before = g(outside, 'worktree', 'list', '--porcelain');
  const b = io();
  assert.equal(runWorktreeCli(['create', '--repo', outside, '--name', 'x'], b.io, lab), 1);
  assert.match(b.err.join(''), /refused: repo is outside the lab/);
  assert.equal(g(outside, 'worktree', 'list', '--porcelain'), before);
});

test('subprocess: the real CLI uses the fixed lab root and refuses a temp repo outside it (nothing created)', () => {
  const outside = labRepo(tempLab(), 'prod-like');
  const before = g(outside, 'worktree', 'list', '--porcelain');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-cli-home-')));
  const r = spawnSync(process.execPath, [CLI, 'worktree', 'create', '--repo', outside, '--name', 'x'], { encoding: 'utf8',
    env: { ...process.env, HOME: home, AIHUB_HOME: join(home, 'hub') } });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /refused: (repo is outside the lab|lab root must be a real directory)/);
  assert.equal(g(outside, 'worktree', 'list', '--porcelain'), before);
});
