// packages/daemon/src/canonical.ts — canonical path of a possibly-missing path: realpath of the nearest existing
// ancestor plus the remaining components. Fails closed: any error other than "does not exist" throws.
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export function canonicalPath(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...rest.reverse());
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      // ENOENT for a component that is itself a (dangling) symlink: its target is unknown, so fail closed.
      let isLink = false;
      try { isLink = lstatSync(cur).isSymbolicLink(); } catch (e2) { if ((e2 as NodeJS.ErrnoException).code !== 'ENOENT') throw e2; }
      if (isLink) throw e;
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

/** True when the raw path has a `..` segment. `path.resolve` collapses it lexically, which differs from the kernel after
 *  a symlink, so callers that guard anything refuse such paths outright. */
export const hasDotDot = (p: string): boolean => p.split(/[\\/]/).includes('..');
