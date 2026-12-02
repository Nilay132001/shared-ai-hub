// packages/daemon/src/snapshots/human.ts — human-only snapshot actions (m10-functions §5, coordinator ruling after the
// M10 review, Critical 3): restore, pin and unpin are never RPC methods and never MCP tools. They run inside the `aihub`
// CLI process (`aihub restore …`, `aihub snapshot pin|unpin …`), which builds its own engine on the hub database and
// store, and only after an approval the CLI obtains from M5's `requireHumanApproval` (TTY, no agent ancestry, typed
// action + nonce). This module takes that approval as a callback so it stays testable; it never decides approval.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { err, ok } from '../../../core/src/contracts/snapshot.ts';
import type { PinInput, PinReason, Result, SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { openDb } from '../db.ts';
import { MIGRATIONS } from '../schema.ts';
import type { Migration } from '../schema.ts';
import { SnapshotEngine } from './engine.ts';
import type { DiskMode, EngineOptions } from './engine.ts';
import { loadSnapshotConfig } from './config.ts';
import { policySecretPatterns } from './policy.ts';
import type { CompiledPolicyValidator } from './policy.ts';
import type { RestorePreview, RestoreResult, RestoreTarget } from './restore.ts';
import type { ClonePreview, CloneRestoreResult } from './clones.ts';

/** What the CLI passes in: M5 `requireHumanApproval(ctx, action, nonce)` wrapped as `(action, summary) → ok | error`. */
export type HumanApproval = (action: string, summary: string) => Result<{ method: string }, string> | Promise<Result<{ method: string }, string>>;

export const HUMAN_ONLY_ACTIONS = Object.freeze(['restore', 'snapshot-pin', 'snapshot-unpin'] as const);

export class CliDatabaseError extends Error {}

/** The CLI's own engine on the same database and stores; the store lock file serialises it with aihubd.
 *  The CLI never creates or migrates the database (M3 owner, version skew with an installed older aihubd): it checks
 *  `user_version` read-only first and refuses unless it equals this build's schema version; only aihubd migrates.
 *  It then opens through M3's `openDb`, so the connection has M3's pragmas (foreign keys, recursive triggers, busy
 *  timeout); with an equal version `openDb`'s migrate step is a no-op. */
export interface CliEngineOptions extends Partial<EngineOptions> {
  migrations?: readonly Migration[];
  /** M5 `validateCompiledPolicy` (required: the CLI's pre-restore capture must exclude the policy's secret patterns). */
  validatePolicy: CompiledPolicyValidator;
  /** From `cliDiskMode(...)`; default `read-only` would be unsafe to guess, so the caller decides. */
  diskMode: () => DiskMode;
}

/** The CLI's own engine on the same database and stores; the store lock file serialises it with aihubd.
 *  The CLI never creates or migrates the database (M3 owner, version skew with an installed older aihubd): it checks
 *  `user_version` read-only first and refuses unless it equals this build's schema version; only aihubd migrates.
 *  It then opens through M3's `openDb`, so the connection has M3's pragmas (foreign keys, recursive triggers, busy
 *  timeout); with an equal version `openDb`'s migrate step is a no-op. Policy secret patterns (review C2) and the
 *  quotas of `config/snapshots.json` (review M11) are loaded exactly as aihubd loads them. */
export function engineForCli(hubHome: string, o: CliEngineOptions): { engine: SnapshotEngine; db: DatabaseSync } {
  const migrations = o.migrations ?? MIGRATIONS;
  const want = migrations[migrations.length - 1].version;
  const file = join(hubHome, 'db', 'aihub.sqlite');
  if (!existsSync(file)) throw new CliDatabaseError('no hub database yet: start aihubd first');
  const probe = new DatabaseSync(file, { readOnly: true });
  let have: number;
  try { have = (probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; } finally { probe.close(); }
  if (have !== want) {
    throw new CliDatabaseError(`hub database schema v${have}, this aihub expects v${want}: ` +
      (have < want ? 'restart or reinstall aihubd so it migrates first' : 'this aihub is older than aihubd; update it'));
  }
  const cfg = loadSnapshotConfig(join(hubHome, 'config', 'snapshots.json'));
  const db = openDb(file, migrations);
  const { migrations: _m, validatePolicy, ...rest } = o;
  return { db, engine: new SnapshotEngine({ db, snapshotsDir: join(hubHome, 'snapshots'), hubHome,
    quotaRepoBytes: cfg.quotaRepoBytes, quotaTotalBytes: cfg.quotaTotalBytes, ...rest,
    secretPatterns: policySecretPatterns(join(hubHome, 'config'), validatePolicy) }) };
}

/** Disk mode for the CLI engine (review M11): the daemon's own mode when its `status` answers; otherwise `read-only`
 *  below `minFreeBytes` free (M3 default 256 MiB), else `normal`. */
export function cliDiskMode(daemonMode: DiskMode | null, freeBytes: number, minFreeBytes = 256 * 1024 * 1024): DiskMode {
  if (daemonMode !== null) return daemonMode;
  return freeBytes < minFreeBytes ? 'read-only' : 'normal';
}

export function summarisePreview(p: RestorePreview): string {
  const by = (a: string) => p.files.filter((f) => f.action === a).length;
  return `restore snapshot ${p.snapshot} → ${p.target.kind}: ${by('restore')} overwrite, ${by('create')} create, ` +
    `${by('unchanged')} unchanged, ${by('not-restorable')} not restorable, ${by('report-only')} report-only, ${by('blocked')} blocked`;
}

/** Preview (shown through `show`) → human approval → restore. Nothing is written unless approval succeeds. */
export async function humanRestore(engine: SnapshotEngine, req: { snapshot: string; target: RestoreTarget },
  o: { approve: HumanApproval; show: (p: RestorePreview) => void }):
  Promise<Result<RestoreResult, 'not-approved' | 'not-found' | 'integrity-failed' | 'target-exists' | 'target-outside-allowed' | 'git-failed' | 'preview-stale' | 'io-error'>> {
  const pv = await engine.preview(req);
  if (!pv.ok) return pv;
  o.show(pv.value);
  const a = await o.approve('restore', summarisePreview(pv.value));
  if (!a.ok) { engine.previews.delete(pv.value.token); return err('not-approved', a.error); }
  return engine.restore({ previewToken: pv.value.token });
}

export function summariseClonePreview(p: ClonePreview): string {
  const by = (a: string) => p.files.filter((f) => f.action === a).length;
  const rows = p.files.map((f) => `  ${f.action}: ${f.path}${f.reason ? ` (${f.reason})` : ''}`).join('\n');
  return `restore pre-edit clone ${p.cloneRef} → ${p.worktreePath}: ${by('restore')} restore, ${by('report-only')} report-only, ` +
    `${by('not-restorable')} not restorable, ${by('blocked')} blocked\n${rows}`;
}

/** Restore from an M2 pre-edit clone (Nilay Q8): preview → the same human approval as `humanRestore` → restore. */
export async function humanRestoreClone(engine: SnapshotEngine, req: { cloneRef: string; worktreePath: string; paths?: string[] },
  o: { approve: HumanApproval; show: (p: ClonePreview) => void }):
  Promise<Result<CloneRestoreResult, 'not-approved' | 'clone-ref-invalid' | 'manifest-invalid' | 'worktree-missing' | 'not-a-repo' | 'preview-stale' | 'io-error'>> {
  const pv = await engine.previewClone(req);
  if (!pv.ok) return pv;
  o.show(pv.value);
  const a = await o.approve('restore', summariseClonePreview(pv.value));
  if (!a.ok) { engine.clonePreviews.delete(pv.value.token); return err('not-approved', a.error); }
  return engine.restoreClone({ previewToken: pv.value.token });
}

export async function humanPin(engine: SnapshotEngine, id: string, p: PinInput, approve: HumanApproval): Promise<Result<SnapshotRow, 'not-approved' | 'not-found'>> {
  const row = engine.catalog.get(id);
  if (!row) return err('not-found', 'no such snapshot');
  const a = await approve('snapshot-pin', `pin snapshot ${id} (${p.reason}${p.task ? `, task ${p.task}` : ''})`);
  if (!a.ok) return err('not-approved', a.error);
  // under the store lock, so aihubd's thinning cannot plan around this pin and then delete the row (review I1)
  return engine.withStore(row.repoId, async () => engine.pin(id, p));
}

export async function humanUnpin(engine: SnapshotEngine, id: string, reason: PinReason, task: string | null, approve: HumanApproval): Promise<Result<SnapshotRow, 'not-approved' | 'not-found'>> {
  const row = engine.catalog.get(id);
  if (!row) return err('not-found', 'no such snapshot');
  const a = await approve('snapshot-unpin', `unpin snapshot ${id} (${reason}${task ? `, task ${task}` : ''})`);
  if (!a.ok) return err('not-approved', a.error);
  return engine.withStore(row.repoId, async () => engine.unpin(id, reason, task));
}

export { ok };
