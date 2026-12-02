// packages/daemon/test/snapshots/helpers.ts — engine on a temp hub home with the M3 schema + the M6 migration.
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { MIGRATIONS } from '../../src/schema.ts';
import { m6Migration } from '../../src/snapshots/catalog.ts';
import { SnapshotEngine } from '../../src/snapshots/engine.ts';
import type { EngineOptions } from '../../src/snapshots/engine.ts';
import { worktreeId } from '../../../core/src/ids.ts';
import type { TriggerInput, TriggerKind } from '../../../core/src/contracts/snapshot.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { testGitEnv } from '../../../fixtures/src/git-trees.ts';

export const M6_MIGRATIONS = [...MIGRATIONS, m6Migration(MIGRATIONS[MIGRATIONS.length - 1].version + 1)];

export function makeEngine(o: Partial<EngineOptions> = {}): { engine: SnapshotEngine; hub: string } {
  const hub = makeTempRoot('hub');
  const db = openDb(join(hub, 'db', 'aihub.sqlite'), M6_MIGRATIONS);
  const engine = new SnapshotEngine({ db, snapshotsDir: join(hub, 'snapshots'), hubHome: hub, gitEnv: testGitEnv(), ...o });
  return { engine, hub };
}

export function trig(root: string, kind: TriggerKind = 'user', at = Date.now()): TriggerInput {
  return { kind, at, worktree: worktreeId(root), worktreePath: root, session: null, spoolEventId: null, paths: [], cloneRef: null };
}

export function must<T>(r: { ok: true; value: T } | { ok: false; error: string; detail: string }): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.error}: ${r.detail}`);
  return r.value;
}
