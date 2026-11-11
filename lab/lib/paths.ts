// lab/lib/paths.ts
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';

export const DEFAULT_LAB_ROOT = join(homedir(), 'Developer', 'aihub-lab');
const TOKEN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function validateToken(kind: string, value: string): string {
  if (!TOKEN.test(value)) throw new Error(`invalid ${kind} ${JSON.stringify(value)}: use 1-63 characters a-z, 0-9, '-'`);
  return value;
}

export function isInside(root: string, p: string): boolean {
  return p === root || p.startsWith(root + sep);
}

function lexists(p: string): boolean {
  try { lstatSync(p); return true; } catch { return false; }
}

function assertRealDir(p: string): void {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) throw new Error(`symbolic link not allowed in a lab path: ${p}`);
  if (!st.isDirectory()) throw new Error(`not a directory: ${p}`);
}

export function labRoot(root: string): string {
  if (!existsSync(dirname(root))) throw new Error(`parent of the lab root does not exist: ${dirname(root)}`);
  if (lexists(root)) assertRealDir(root);
  else mkdirSync(root);
  return realpathSync(root);
}

export function safeLabDir(root: string, ...segments: string[]): string {
  for (const s of segments) validateToken('lab path segment', s); // validate everything before creating anything
  const base = labRoot(root);
  let cur = base;
  for (const s of segments) {
    cur = join(cur, s);
    if (lexists(cur)) assertRealDir(cur);
    else mkdirSync(cur);
    if (!isInside(base, realpathSync(cur))) throw new Error(`lab path escaped the lab root: ${cur}`);
  }
  return cur;
}

export function checkLabDir(root: string, ...segments: string[]): string {
  for (const s of segments) validateToken('lab path segment', s);
  assertRealDir(root);
  const base = realpathSync(root);
  let cur = base;
  for (const s of segments) {
    cur = join(cur, s);
    assertRealDir(cur); // throws ENOENT when missing; never creates
    if (!isInside(base, realpathSync(cur))) throw new Error(`lab path escaped the lab root: ${cur}`);
  }
  return cur;
}

export function assertInsideLab(base: string, p: string): string {
  if (lexists(p) && lstatSync(p).isSymbolicLink()) throw new Error(`symbolic link not allowed in a lab path: ${p}`);
  const real = realpathSync(lexists(p) ? p : dirname(p));
  if (!isInside(realpathSync(base), real)) throw new Error(`path is outside the lab: ${p}`);
  return p;
}

export function ensureLabSubdir(base: string, p: string): string {
  if (lexists(p)) assertRealDir(p);
  else { assertInsideLab(base, p); mkdirSync(p); }
  if (!isInside(realpathSync(base), realpathSync(p))) throw new Error(`lab path escaped the lab root: ${p}`);
  return p;
}

export function safeWriteFile(base: string, p: string, data: string): string {
  assertInsideLab(base, p);
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { flag: 'wx' }); // O_EXCL: fails on any existing entry, including a symlink
  renameSync(tmp, p); // replaces a symlink at p rather than writing through it
  return p;
}
