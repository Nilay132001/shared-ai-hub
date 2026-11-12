// packages/core/src/paths.ts — hub home and its sub-paths (spec §5). Pure: creates nothing.
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const DEFAULT_HUB_HOME = join(homedir(), 'Library', 'Application Support', 'AIHub');
export const HUB_DIRS = Object.freeze(['config', 'spool', 'db', 'snapshots', 'clones', 'packets', 'audit', 'logs'] as const);

export interface HubPaths {
  home: string; config: string; projectsFile: string; spool: string; db: string; dbFile: string;
  snapshots: string; clones: string; packets: string; audit: string; logs: string;
}

export function hubHome(env: Record<string, string | undefined> = process.env): string {
  const v = env.AIHUB_HOME;
  if (v === undefined || v === '') return DEFAULT_HUB_HOME;
  if (!isAbsolute(v)) throw new Error(`AIHUB_HOME must be an absolute path: ${v}`);
  return v;
}

export function hubPaths(home: string): HubPaths {
  if (!isAbsolute(home)) throw new Error(`hub home must be an absolute path: ${home}`);
  const d = (n: string) => join(home, n);
  return {
    home, config: d('config'), projectsFile: join(home, 'config', 'projects.toml'), spool: d('spool'), db: d('db'),
    dbFile: join(home, 'db', 'aihub.sqlite'), snapshots: d('snapshots'), clones: d('clones'), packets: d('packets'),
    audit: d('audit'), logs: d('logs'),
  };
}
