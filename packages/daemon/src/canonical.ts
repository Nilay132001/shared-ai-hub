// packages/daemon/src/canonical.ts — canonical path of a possibly-missing path: realpath of the nearest existing
// ancestor plus the remaining components. Fails closed: any error other than "does not exist" throws.
import { realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export function canonicalPath(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...rest.reverse());
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      const parent = dirname(cur);
      if (parent === cur) throw e;
      rest.push(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cur = parent;
    }
  }
}

/** Case-folded containment (APFS is case-insensitive by default, so fold both sides). */
export const isInside = (p: string, root: string): boolean => {
  const a = p.toLowerCase();
  const b = root.toLowerCase();
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
};
