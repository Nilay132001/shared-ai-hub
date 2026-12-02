// packages/fixtures/src/git-trees.ts — M6 synthetic git trees (fixtures-lib.md §0: the one fixtures module allowed to
// import node:child_process; it runs `git` only inside temp roots it created). Every tree records its own EXPECTED
// coverage from the generator's choices, never from the code under test.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrng } from './prng.ts';
import type { Prng } from './prng.ts';
import { makeTempRoot, writeInside } from './tree.ts';

/** Env for every git call in tests: no user/system config, fixed identity, no hooks, no fsmonitor. */
export function testGitEnv(): Record<string, string> {
  // GIT_CEILING_DIRECTORIES: repo discovery never walks above the temp dir, so a test can never reach a real repo
  // even if $TMPDIR were inside one (review M4).
  return { GIT_CEILING_DIRECTORIES: realpathSync.native(tmpdir()), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '1700000000 +0000',
    GIT_COMMITTER_DATE: '1700000000 +0000' };
}

export function git(cwd: string, args: string[], input?: string): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_') && v !== undefined) env[k] = v;
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', ...args],
    { cwd, env: { ...env, ...testGitEnv() }, input, stdio: ['pipe', 'pipe', 'pipe'] }).toString('utf8');
}

export function initRepo(label: string): string {
  const root = makeTempRoot(label);
  git(root, ['init', '-q', '-b', 'main']);
  return root;
}

export const blobSha1 = (b: Buffer | string) => {
  const buf = typeof b === 'string' ? Buffer.from(b, 'utf8') : b;
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
};

export interface ExpectedFile { sha1: string; exec: boolean; content: Buffer }
export interface ExpectedTree {
  root: string; seed: number;
  protected: Map<string, ExpectedFile>;            // NFC rel → content (stored, no reason)
  symlinks: Map<string, string>;                   // NFC rel → link text (stored, partial symlink)
  ignored: Set<string>;                            // NFC rel of every ignored file (report: entry or under an entry dir)
  secrets: Map<string, { tracked: boolean; content: Buffer }>;   // never stored
  emptyDirs: Set<string>;                          // NFC rel + '/'
}

const NAME_PARTS = ['a', 'b', 'src', 'lib', 'Doc', 'x y', '-dash', 'q"t', 'été', 'naïve', '日本', 'data.v2', 'z_9', 'tab\tname'];
const nfc = (s: string) => s.normalize('NFC');

function content(p: Prng, maxBytes: number): Buffer {
  const size = Math.min(maxBytes, Math.floor(Math.exp(p.float() * Math.log(maxBytes + 1))) - 1);
  if (p.float() < 0.7) {                                            // text
    let s = '';
    while (s.length < size) s += `line ${p.int(0, 9999)} ${p.hex(8)}\n`;
    return Buffer.from(s.slice(0, Math.max(0, size)), 'utf8');
  }
  const b = Buffer.alloc(Math.max(0, size));
  for (let i = 0; i < b.length; i++) b[i] = p.int(0, 255);
  return b;
}

/** One random tree (fixtures plan §6.1). `maxBytes` defaults to 64 KiB (the long run uses 2 MiB). */
export function randomTree(seed: number, opts: { maxFiles?: number; maxBytes?: number; canary?: (n: number) => string } = {}): ExpectedTree {
  const p = createPrng(seed).fork('git-trees');
  const root = initRepo(`tree${seed}`);
  const exp: ExpectedTree = { root, seed, protected: new Map(), symlinks: new Map(), ignored: new Set(), secrets: new Map(), emptyDirs: new Set() };
  const canary = opts.canary ?? ((n: number) => `LAB_CANARY_${seed < 0 ? 'm' + -seed : seed}_${n}`);
  writeInside(root, '.gitignore', 'ign/\n*.tmp\nnode_modules/\n');
  writeInside(root, 'sub/.gitignore', '*.log\n');
  const nFiles = p.int(1, opts.maxFiles ?? 120);
  const used = new Set<string>(['.gitignore', 'sub/.gitignore']);
  const files: { rel: string; data: Buffer; exec: boolean; ignored: boolean; secret: boolean }[] = [];
  for (let i = 0; i < nFiles; i++) {
    const depth = p.int(0, 5);
    const dirs = Array.from({ length: depth }, () => p.pick(NAME_PARTS));
    const roll = p.float();
    let name = `${p.pick(NAME_PARTS)}-${i}`;
    let ignored = false; let secret = false;
    if (roll < 0.06) { dirs.unshift(p.pick(['ign', 'node_modules'])); ignored = true; }
    else if (roll < 0.10) { name += '.tmp'; ignored = true; }
    else if (roll < 0.13) { dirs.splice(0, dirs.length, 'sub'); name += '.log'; ignored = true; }
    else if (roll < 0.17) {
      const kind = p.pick(['.env', '.env.local', 'pem', 'key', 'credentials']);
      name = kind === 'pem' ? `x-${i}.pem` : kind === 'key' ? `id-${i}.key` : kind === 'credentials' ? 'credentials' : `${kind}-${i}`;
      secret = true;
    }
    if (p.float() < 0.3 && !ignored) name = name.normalize('NFD');
    const rel = [...dirs, name].join('/');
    if (used.has(nfc(rel).toLowerCase()) || [...used].some((u) => nfc(rel).toLowerCase().startsWith(u + '/') || u.startsWith(nfc(rel).toLowerCase() + '/'))) continue;
    used.add(nfc(rel).toLowerCase());
    const data = secret ? Buffer.from(`TOKEN=${canary(i)}\n`) : content(p, opts.maxBytes ?? 65536);
    files.push({ rel, data, exec: !secret && p.float() < 0.1, ignored, secret });
  }
  for (const f of files) { const abs = writeInside(root, f.rel, f.data); chmodSync(abs, f.exec ? 0o755 : 0o644); }
  // track a random subset (never ignored files), commit, then modify some tracked files
  const toTrack = files.filter((f) => !f.ignored && p.float() < 0.6);
  if (toTrack.length > 0) {
    git(root, ['add', '--', '.gitignore', 'sub/.gitignore', ...toTrack.map((f) => f.rel)]);
    git(root, ['commit', '-q', '-m', 'fixture']);
  }
  const tracked = new Set(toTrack.map((f) => f.rel));
  for (const f of files) {
    if (tracked.has(f.rel) && !f.secret && p.float() < 0.2) { f.data = Buffer.concat([f.data, Buffer.from('edited\n')]); writeFileSync(join(root, f.rel), f.data); }
  }
  for (const f of files) {
    const key = nfc(f.rel);
    if (f.ignored) exp.ignored.add(key);
    else if (f.secret) exp.secrets.set(key, { tracked: tracked.has(f.rel), content: f.data });
    else exp.protected.set(key, { sha1: blobSha1(f.data), exec: f.exec, content: f.data });
  }
  exp.protected.set('.gitignore', { sha1: blobSha1('ign/\n*.tmp\nnode_modules/\n'), exec: false, content: Buffer.from('ign/\n*.tmp\nnode_modules/\n') });
  exp.protected.set('sub/.gitignore', { sha1: blobSha1('*.log\n'), exec: false, content: Buffer.from('*.log\n') });
  // symlinks: in-tree, dangling, outside
  const nLinks = p.int(0, 3);
  for (let i = 0; i < nLinks; i++) {
    const rel = `link-${i}`;
    const target = p.pick(['.gitignore', 'does/not/exist', '/etc/hosts', '../outside']);
    symlinkSync(target, join(root, rel));
    exp.symlinks.set(rel, target);
  }
  // empty dirs
  const nEmpty = p.int(0, 2);
  for (let i = 0; i < nEmpty; i++) { mkdirSync(join(root, `empty-${i}`, 'inner'), { recursive: true }); exp.emptyDirs.add(`empty-${i}/`); }
  return exp;
}

/** A sparse file of `bytes` (no real disk use), e.g. the > 50 MiB row. */
export function sparseFile(abs: string, bytes: number): void {
  execFileSync('/usr/bin/truncate', ['-s', String(bytes), abs]);
}

/** macOS metadata builders for the §5.1 partial rows (no elevated permission needed). */
export function setXattr(abs: string, name: string, value: string): void { execFileSync('/usr/bin/xattr', ['-w', name, value, abs]); }
export function addAcl(abs: string): void { execFileSync('/bin/chmod', ['+a', 'everyone deny delete', abs]); }
export function mkfifo(abs: string): void { execFileSync('/usr/bin/mkfifo', [abs]); }
