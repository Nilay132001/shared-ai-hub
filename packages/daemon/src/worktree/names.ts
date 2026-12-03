// packages/daemon/src/worktree/names.ts — shared guards and quoting for the worktree coordinator.
import { sep } from 'node:path';

/** Worktree / lab names: 1-63 of a-z 0-9 -, not starting with '-'. */
export const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function isInsideRoot(root: string, p: string): boolean { return p === root || p.startsWith(root + sep); }

/** POSIX single quoting for command text the hub shows (never runs). */
export const shellQuote = (s: string): string => (/^[A-Za-z0-9_./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
