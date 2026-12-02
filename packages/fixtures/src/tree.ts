// packages/fixtures/src/tree.ts — temp roots, safe writes inside a root, and tree hashing (contract fixtures-lib §5).
// Nothing here deletes anything; temp roots stay in the OS temp dir like the M1/M3 test dirs.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export function makeTempRoot(label: string): string {
  if (!/^[a-z0-9-]{1,32}$/.test(label)) throw new Error(`makeTempRoot: bad label ${label}`);
  const root = realpathSync(mkdtempSync(join(tmpdir(), `aihub-fx-${label}-`)));
  const home = homedir();
  if (root === home || root.startsWith(home + sep)) throw new Error('makeTempRoot: temp dir resolved inside $HOME; refusing');
  return root;
}

export function writeInside(root: string, rel: string, data: string | Uint8Array): string {
  if (isAbsolute(rel) || rel.split(/[\\/]/).includes('..') || rel === '') throw new Error(`writeInside: bad relative path ${rel}`);
  const abs = resolve(root, rel);
  const r = relative(resolve(root), abs);
  if (r === '' || r.startsWith('..') || isAbsolute(r)) throw new Error(`writeInside: ${rel} escapes ${root}`);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, data);
  return abs;
}

export interface TreeHash { [rel: string]: string }

export function hashTree(root: string): TreeHash {
  const out: TreeHash = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = relative(root, abs).split(sep).join('/');
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) out[rel] = `l:${readlinkSync(abs)}`;
      else if (st.isDirectory()) { out[rel] = 'd'; walk(abs); }
      else if (st.isFile()) out[rel] = `f:${createHash('sha256').update(readFileSync(abs)).digest('hex')}:${(st.mode & 0o7777).toString(8)}`;
      else out[rel] = 'o';
    }
  };
  walk(root);
  return out;
}

export function diffTreeHash(a: TreeHash, b: TreeHash): { added: string[]; removed: string[]; changed: string[] } {
  const added = Object.keys(b).filter((k) => !(k in a)).sort();
  const removed = Object.keys(a).filter((k) => !(k in b)).sort();
  const changed = Object.keys(a).filter((k) => k in b && a[k] !== b[k]).sort();
  return { added, removed, changed };
}
