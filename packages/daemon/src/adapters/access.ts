// packages/daemon/src/adapters/access.ts — store kind and the per-session access decision (inner layer of the two-layer
// history gate, m3-interfaces.md §2; contract m4-records.md §4; spec §7.5).
// A store root is 'synthetic' only if it does NOT overlap a real app store (checked first, lexically, so a real-store
// path is never touched) AND carries a valid AIHUB_SYNTHETIC_STORE marker. Everything else is 'real' (fail closed):
// while the 5.7 gate is closed only lab sessions are read from a real root.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { parseSyntheticMarker, SYNTHETIC_MARKER_FILE, SYNTHETIC_MARKER_MAX_BYTES } from '../../../core/src/contracts/synthetic-store.ts';
import { DEFAULT_LAB_ROOT, historyGateOpen, isLabCwd, overlapsRealStore } from '../adapter.ts';
import type { App } from '../../../core/src/types.ts';
import { canonicalPath, isInside } from '../canonical.ts';
import type { StoreAccess, StoreKind } from './record.ts';

export interface AccessOptions {
  home?: string;                                      // tests inject a fake home (M3 realStoreRoots)
  labRoot?: string;                                   // default ~/Developer/aihub-lab
  gateOpen?: () => boolean;                           // default M3 historyGateOpen (always false until M5.7)
  neverIngest?: (app: App, sessionId: string) => boolean;   // M5.6 list; default: none
  /** A cwd recorded OUTSIDE the transcript for a session (e.g. the hub's own spool event or a lab-run manifest).
   *  Cursor transcripts carry no cwd (assumed), so on a real store a Cursor session is readable only when this
   *  returns a lab cwd for it (review C1). Default: none. */
  recordedCwd?: (app: App, sessionId: string) => string | null;
}

export function readMarkerFile(root: string): string | null {
  let fd: number;
  try { fd = openSync(join(root, SYNTHETIC_MARKER_FILE), constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return null; }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(SYNTHETIC_MARKER_MAX_BYTES + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch { return null; } finally { closeSync(fd); }
}

export function storeKindOf(storeRoot: string, home?: string): StoreKind {
  // Lexical first, never opening a real-store path. Both the account's real homes AND an injected home are checked
  // (review Minor 2: M3's realStoreRoots(home) replaces the real homes with the injected one).
  if (overlapsRealStore(storeRoot) || (home !== undefined && overlapsRealStore(storeRoot, home))) return 'real';
  const text = readMarkerFile(resolve(storeRoot));
  return text !== null && parseSyntheticMarker(text) !== null ? 'synthetic' : 'real';
}

export function decideSessionAccess(input: {
  storeKind: StoreKind; gateOpen: boolean; recordedCwd: string | null; labRoot: string; neverIngested: boolean;
}): StoreAccess {
  if (input.neverIngested) return { allow: false, reason: 'never-ingest' };   // wins over everything
  if (input.storeKind === 'synthetic') return { allow: true, reason: 'synthetic-store' };
  if (input.gateOpen) return { allow: true, reason: 'gate-open' };
  const cwd = input.recordedCwd;
  if (cwd === null || cwd === '') return { allow: false, reason: 'cwd-missing' };
  if (!isAbsolute(cwd)) return { allow: false, reason: 'cwd-outside-lab' };
  const lexIn = isInside(resolve(cwd), resolve(input.labRoot));
  let canonIn: boolean;
  try { canonIn = isInside(canonicalPath(cwd), canonicalPath(input.labRoot)); } catch { return { allow: false, reason: 'cwd-unresolvable' }; }
  if (lexIn && canonIn) return { allow: true, reason: 'lab-session' };
  if (!lexIn && canonIn) return { allow: false, reason: 'cwd-symlink-from-outside' };
  return { allow: false, reason: 'cwd-outside-lab' };
}

/** Same verdict as M3's isLabCwd (the reconciler's check) — asserted in the access tests. */
export const agreesWithM3 = (cwd: string | null, labRoot: string): boolean =>
  isLabCwd(cwd, labRoot) === decideSessionAccess({ storeKind: 'real', gateOpen: false, recordedCwd: cwd, labRoot, neverIngested: false }).allow;

/** Claude/Cursor project-dir encoding: every character outside [A-Za-z0-9] becomes '-'. Claude keeps the leading '-'
 *  from '/'; Cursor (assumed) drops it. */
export const encodeProjectDir = (path: string, leadingDash: boolean): string => {
  const e = path.replace(/[^A-Za-z0-9]/g, '-');
  return leadingDash ? e : e.replace(/^-/, '');
};

/** A project dir can only hold lab sessions if its name is the encoded lab root, or that plus '-…'. Names only:
 *  used to skip non-lab sessions of a real store without opening any of their files. */
export function isLabCandidateDir(dirName: string, labRoot: string, leadingDash: boolean): boolean {
  const prefix = encodeProjectDir(resolve(labRoot), leadingDash).toLowerCase();
  const name = dirName.toLowerCase();
  return name === prefix || name.startsWith(prefix + '-');
}

/** Every EXISTING directory whose path encodes to `name` (names-only walk from '/', bounded; review I1/C1). Stops at
 *  two matches (ambiguity is all a caller needs to know). `null` = the walk hit its bound (treat as ambiguous). */
export async function decodeExistingDirs(name: string, leadingDash: boolean, maxListings = 2000): Promise<string[] | null> {
  const enc = (n: string) => n.replace(/[^A-Za-z0-9]/g, '-');
  const target = leadingDash ? name.replace(/^-/, '') : name;
  const found: string[] = [];
  let listings = 0;
  let capped = false;
  const walk = async (dir: string, rest: string): Promise<void> => {
    if (found.length > 1 || capped) return;
    if (++listings > maxListings) { capped = true; return; }
    let names: string[];
    try { names = (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return; }
    for (const n of names) {
      const e = enc(n);
      if (rest === e) found.push(join(dir, n));
      else if (rest.startsWith(e + '-')) await walk(join(dir, n), rest.slice(e.length + 1));
      if (found.length > 1 || capped) return;
    }
  };
  if (target !== '') await walk('/', target);
  return capped ? null : found;
}

/** Real store, gate closed: a project dir may be looked into only if its name is lab-shaped AND exactly one existing
 *  directory on this machine encodes to it AND that directory is a lab cwd. Still a pre-filter: a colliding directory
 *  that has since been deleted is not seen, so the recorded cwd is always decided afterwards (Claude: first cwd line;
 *  Cursor: recordedCwd). */
export async function isLabProjectDir(name: string, labRoot: string, leadingDash: boolean): Promise<boolean> {
  if (!isLabCandidateDir(name, labRoot, leadingDash)) return false;
  const dirs = await decodeExistingDirs(name, leadingDash);
  return dirs !== null && dirs.length === 1 && isLabCwd(dirs[0], labRoot);
}

export function resolveAccessOptions(o: AccessOptions): Required<Pick<AccessOptions, 'labRoot' | 'gateOpen'>> & AccessOptions {
  return { ...o, labRoot: o.labRoot ?? DEFAULT_LAB_ROOT, gateOpen: o.gateOpen ?? historyGateOpen };
}
