// packages/daemon/test/snapshots/tree-hash.ts — thin wrapper so tests can switch to fixtures-lib `hashTree` (§5) once M4
// Task 4.0 lands; same semantics: lstat walk, never follows symlinks, 'f:<sha256>:<mode>' | 'l:<text>' | 'd'.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
export function hashTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name); const r = rel ? `${rel}/${name}` : name; const st = lstatSync(abs);
      if (st.isSymbolicLink()) out[r] = `l:${readlinkSync(abs)}`;
      else if (st.isDirectory()) { out[r] = 'd'; walk(abs, r); }
      else out[r] = `f:${createHash('sha256').update(readFileSync(abs)).digest('hex')}:${(st.mode & 0o7777).toString(8)}`;
    }
  };
  walk(root, '');
  return out;
}
