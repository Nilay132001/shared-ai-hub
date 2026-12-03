// overlap.test.ts — 11.3: overlap warnings across worktrees of one repository.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { changesOf, findOverlaps, parseStatusZ } from '../../src/worktree/overlap.ts';
import { createLabWorktree } from '../../src/worktree/labWorktree.ts';
import { GitRefused } from '../../src/worktree/git.ts';
import { listWorktrees } from '../../src/worktree/discovery.ts';
import { g, labRepo, tempLab } from './helpers.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('status -z parser keeps both sides of a rename', () => {
  assert.deepEqual(parseStatusZ('R  new.txt\0old.txt\0 M a.txt\0?? dir/u.txt\0'), ['new.txt', 'old.txt', 'a.txt', 'dir/u.txt']);
});

test('seeded overlapping edits across 3 worktrees are all reported (uncommitted, untracked, committed)', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const w1 = createLabWorktree({ labRoot: lab, repo, name: 'w1' });
  const w2 = createLabWorktree({ labRoot: lab, repo, name: 'w2' });
  const w3 = createLabWorktree({ labRoot: lab, repo, name: 'w3' });
  writeFileSync(join(w1.path, 'a.txt'), 'a1\n');                                   // uncommitted
  writeFileSync(join(w2.path, 'a.txt'), 'a2\n'); writeFileSync(join(w2.path, 'b.txt'), 'b2\n');
  g(w2.path, 'commit', '-q', '-am', 'w2');                                          // committed since base
  mkdirSync(join(w3.path, 'n'));
  writeFileSync(join(w3.path, 'b.txt'), 'b3\n'); writeFileSync(join(w3.path, 'n', 'only3.txt'), 'x\n');   // modified + untracked
  writeFileSync(join(w1.path, 'only1.txt'), 'x\n');
  const ch = [w1, w2, w3].map((w) => changesOf(w.path, sha(w.path), 'main'));
  const o = findOverlaps(ch);
  assert.deepEqual(o.map((x) => [x.path, x.worktrees.map((y) => `${y.worktreeId === sha(w1.path) ? 'w1' : y.worktreeId === sha(w2.path) ? 'w2' : 'w3'}:${y.kind}`)]), [
    ['a.txt', ['w1:uncommitted', 'w2:committed']],
    ['b.txt', ['w2:committed', 'w3:uncommitted']],
  ]);
});

test('M11-I4: a repo whose own config can run programs (filter driver) is refused; the program never runs', () => {
  const lab = tempLab();
  const repo = labRepo(lab);
  const marker = join(lab, 'FILTER-RAN');
  const script = join(lab, 'probe.sh');
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 });
  writeFileSync(join(repo, '.gitattributes'), '*.txt filter=probe\n');
  g(repo, 'config', 'filter.probe.smudge', script);
  g(repo, 'config', 'filter.probe.clean', script);
  const isRefused = (e: Error) => e instanceof GitRefused && /can run programs \(filter\.probe/.test(e.message);
  assert.throws(() => createLabWorktree({ labRoot: lab, repo, name: 'x' }), isRefused);
  assert.throws(() => changesOf(repo, 'id', 'main'), isRefused);
  assert.throws(() => listWorktrees(repo), isRefused);
  assert.equal(existsSync(marker), false, 'the filter program never ran');
  const lab2 = tempLab();
  const repo2 = labRepo(lab2);
  g(repo2, 'config', 'core.worktree', lab2);
  assert.throws(() => listWorktrees(repo2), (e: Error) => e instanceof GitRefused && /moves the work tree/.test(e.message));
});
