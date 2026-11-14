// packages/core/src/paths.ts — hub home and its sub-paths (spec §5). Pure: creates nothing.
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const DEFAULT_HUB_HOME = join(homedir(), 'Library', 'Application Support', 'AIHub');
export const HUB_DIRS = Object.freeze(['config', 'spool', 'db', 'snapshots', 'clones', 'packets', 'audit', 'logs', 'state'] as const);
export const HUB_STATE_DIRS = Object.freeze(['state/leases', 'state/seen', 'state/verified', 'state/taint'] as const);

export interface HubPaths {
  home: string; config: string; projectsFile: string; policyCompiled: string; spool: string; spoolFile: string;
  db: string; dbFile: string; snapshots: string; clones: string; packets: string; audit: string; logs: string;
  state: string; leases: string; seen: string; verified: string; taint: string;
}

export function hubHome(env: Record<string, string | undefined> = process.env): string {
  const v = env.AIHUB_HOME;
  if (v === undefined || v === '') return DEFAULT_HUB_HOME;
  if (!isAbsolute(v)) throw new Error(`AIHUB_HOME must be an absolute path: ${v}`);
  return v;
}

export function hubPaths(home: string): HubPaths {
  if (!isAbsolute(home)) throw new Error(`hub home must be an absolute path: ${home}`);
  const d = (...n: string[]) => join(home, ...n);
  return {
    home, config: d('config'), projectsFile: d('config', 'projects.toml'), policyCompiled: d('config', 'policy.compiled.json'),
    spool: d('spool'), spoolFile: d('spool', 'events.ndjson'), db: d('db'), dbFile: d('db', 'aihub.sqlite'),
    snapshots: d('snapshots'), clones: d('clones'), packets: d('packets'), audit: d('audit'), logs: d('logs'),
    state: d('state'), leases: d('state', 'leases'), seen: d('state', 'seen'), verified: d('state', 'verified'), taint: d('state', 'taint'),
  };
}

// Per-item files. `worktreeId` is ids.worktreeId (64 hex); `sessionKey` is ids.sessionKey (64 hex), never a raw session id,
// so an app-supplied id can never steer a path.
const HEX64 = /^[0-9a-f]{64}$/;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
function hex64(kind: string, v: string): string {
  if (!HEX64.test(v)) throw new Error(`${kind} must be 64 lowercase hex: ${v}`);
  return v;
}
export const leaseFile = (p: HubPaths, worktreeId: string) => join(p.leases, `${hex64('worktreeId', worktreeId)}.json`);
export const seenFile = (p: HubPaths, sessionKey: string) => join(p.seen, `${hex64('sessionKey', sessionKey)}.json`);
export const verifiedFile = (p: HubPaths, sessionKey: string) => join(p.verified, `${hex64('sessionKey', sessionKey)}.json`);
export const taintFile = (p: HubPaths, sessionKey: string) => join(p.taint, `${hex64('sessionKey', sessionKey)}.json`);
export const packetFile = (p: HubPaths, worktreeId: string) => join(p.packets, `${hex64('worktreeId', worktreeId)}.json`);
export function cloneDir(p: HubPaths, sessionKey: string, ulid: string): string {
  if (!ULID.test(ulid)) throw new Error(`not a ulid: ${ulid}`);
  return join(p.clones, hex64('sessionKey', sessionKey), ulid);
}
