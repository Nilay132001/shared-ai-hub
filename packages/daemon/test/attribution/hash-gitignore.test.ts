// packages/daemon/test/attribution/hash-gitignore.test.ts — review fixes M1 (no TOCTOU, no FIFO block, byte cap) and
// M2 (GIT_* env stripped, fsmonitor off, a non-repo root means nothing ignored).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileState } from '../../src/attribution/hash.ts';
import { gitIgnored } from '../../src/attribution/git-ignore.ts';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m7hg-')));

test('M1: a FIFO is never read (no block), a symlink is not followed, the size cap holds', () => {
  const d = tmp();
  try {
    execFileSync('mkfifo', [join(d, 'pipe')]);
    assert.equal(fileState(join(d, 'pipe'), { maxBytes: 100, secret: false }).kind, 'other');
    writeFileSync(join(d, 'real'), 'x'.repeat(10));
    symlinkSync(join(d, 'real'), join(d, 'link'));
    assert.equal(fileState(join(d, 'link'), { maxBytes: 100, secret: false }).kind, 'symlink');
    const big = fileState(join(d, 'real'), { maxBytes: 5, secret: false });
    assert.deepEqual(big, { kind: 'file', size: 10, sha256: null, blob: null });
    const ok = fileState(join(d, 'real'), { maxBytes: 10, secret: false });
    assert.ok(ok.kind === 'file' && ok.sha256 !== null && ok.size === 10);
    assert.equal(fileState(join(d, 'missing'), { maxBytes: 10, secret: false }).kind, 'missing');
    assert.equal(fileState(d, { maxBytes: 10, secret: false }).kind, 'dir');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('M2: a non-repo root is "nothing ignored"; the daemon GIT_* env does not redirect git', async () => {
  const d = tmp();
  const r = tmp();
  const saved = process.env.GIT_DIR;
  try {
    assert.deepEqual(await gitIgnored(d, ['a.txt']), new Set());
    execFileSync('git', ['init', '-q', r], { env: { ...process.env, GIT_DIR: undefined } as NodeJS.ProcessEnv });
    writeFileSync(join(r, '.gitignore'), '*.log\n');
    process.env.GIT_DIR = join(d, 'not-a-git-dir');
    assert.deepEqual(await gitIgnored(r, ['a.log', 'b.txt']), new Set(['a.log']));
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
    rmSync(d, { recursive: true, force: true }); rmSync(r, { recursive: true, force: true });
  }
});
