// packages/daemon/src/snapshots/scan.ts — list a worktree the way git sees it (never writing the source repo or its
// index) and probe what git cannot store: extended attributes, resource forks, ACLs.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SOURCE_FLAGS, cleanEnv, gitSync, splitZ } from './git.ts';

export interface Listing {
  tracked: Map<string, { mode: string; sha: string }>;   // index entries (stage 0 or first stage seen)
  untracked: string[];                                     // non-ignored untracked files; nested repos end with '/'
  ignored: string[];                                       // collapsed ignored paths (dirs end with '/')
  emptyDirs: string[];                                     // untracked dirs with no file below them (end with '/')
}

export function listWorktree(root: string, env: Record<string, string> = {}, timeoutMs?: number): Listing {
  const g = (args: string[]) => splitZ(gitSync([...SOURCE_FLAGS, 'ls-files', '-z', ...args], { cwd: root, env, timeoutMs }));
  const tracked = new Map<string, { mode: string; sha: string }>();
  for (const line of g(['--cached', '-s'])) {
    const tab = line.indexOf('\t');
    const [mode, sha] = line.slice(0, tab).split(' ');
    const path = line.slice(tab + 1);
    if (!tracked.has(path)) tracked.set(path, { mode, sha });
  }
  const untracked = g(['--others', '--exclude-standard']);
  const ignored = g(['--others', '--ignored', '--exclude-standard', '--directory']);
  const emptyDirs: string[] = [];
  for (const d of g(['--others', '--exclude-standard', '--directory'])) {
    if (!d.endsWith('/')) continue;
    const abs = join(root, d);
    if (existsSync(join(abs, '.git'))) continue;          // nested repo or linked worktree: reported via `untracked`
    if (!hasFileBelow(abs)) emptyDirs.push(d);
  }
  return { tracked, untracked, ignored, emptyDirs };
}

function hasFileBelow(dir: string): boolean {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const e of entries) {
    if (!e.isDirectory()) return true;
    if (hasFileBelow(join(dir, e.name))) return true;
  }
  return false;
}

export interface AttrFlags { xattr: boolean; resourceFork: boolean; acl: boolean }
export const IGNORED_XATTRS: readonly string[] = Object.freeze(['com.apple.provenance']);
const BATCH = 200;

/** xattr names per absolute path via /usr/bin/xattr (batched; ≥ 2 args so every line is prefixed with its path). */
export function probeXattrs(paths: string[], timeoutMs?: number): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const plain = paths.filter((p) => !p.includes('\n'));
  for (const p of paths.filter((p) => p.includes('\n'))) out.set(p, xattrNames([p], timeoutMs).get(p) ?? []);
  for (let i = 0; i < plain.length; i += BATCH) for (const [k, v] of xattrNames(plain.slice(i, i + BATCH), timeoutMs)) out.set(k, v);
  return out;
}

function xattrNames(batch: string[], timeoutMs?: number): Map<string, string[]> {
  const res = new Map<string, string[]>(batch.map((p) => [p, []]));
  if (batch.length === 0) return res;
  const args = batch.length === 1 ? ['--', batch[0], batch[0]] : ['--', ...batch];
  let text: string;
  try { text = execFileSync('/usr/bin/xattr', args, { env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs }).toString('utf8'); }
  catch (e) {
    if ((e as { code?: string }).code === 'ETIMEDOUT') throw e;                 // deadline: surface, never treat as "no xattrs"
    text = ((e as { stdout?: Buffer }).stdout ?? Buffer.alloc(0)).toString('utf8');   // vanished files → exit 1
  }
  // Output is in argument order: "<path>: <name>". Walk the batch in order to resolve paths containing ": ".
  let i = 0;
  const lines = batch.length === 1 && !batch[0].includes('\n') ? text.split('\n') : text.split('\n');
  for (const line of lines) {
    if (line === '') continue;
    let j = i;
    while (j < batch.length && !line.startsWith(batch[j] + ': ')) j++;
    if (j === batch.length) continue;
    i = j;
    const name = line.slice(batch[j].length + 2);
    const list = res.get(batch[j])!;
    if (!list.includes(name)) list.push(name);
  }
  return res;
}

/** Paths that carry an ACL, via /bin/ls -ldef (argument order kept; ACL lines start with " <n>: "). */
export function probeAcls(paths: string[], timeoutMs?: number): Set<string> {
  const out = new Set<string>();
  const plain = paths.filter((p) => !p.includes('\n'));
  for (let i = 0; i < plain.length; i += BATCH) {
    const batch = plain.slice(i, i + BATCH);
    let text: string;
    try { text = execFileSync('/bin/ls', ['-ldef', '--', ...batch], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs }).toString('utf8'); }
    catch (e) {
      if ((e as { code?: string }).code === 'ETIMEDOUT') throw e;
      text = ((e as { stdout?: Buffer }).stdout ?? Buffer.alloc(0)).toString('utf8');
    }
    let idx = -1;
    const present = batch.filter((p) => { try { lstatSync(p); return true; } catch { return false; } });
    for (const line of text.split('\n')) {
      if (line === '') continue;
      if (/^ \d+: /.test(line)) { if (idx >= 0) out.add(present[idx]); } else idx++;
    }
  }
  return out;
}

export function attrFlags(paths: string[], timeoutMs?: number): Map<string, AttrFlags> {
  const x = probeXattrs(paths, timeoutMs);
  const acl = probeAcls(paths, timeoutMs);
  const res = new Map<string, AttrFlags>();
  for (const p of paths) {
    const names = (x.get(p) ?? []).filter((n) => !IGNORED_XATTRS.includes(n));
    res.set(p, { xattr: names.some((n) => n !== 'com.apple.ResourceFork'), resourceFork: names.includes('com.apple.ResourceFork'), acl: acl.has(p) });
  }
  return res;
}
