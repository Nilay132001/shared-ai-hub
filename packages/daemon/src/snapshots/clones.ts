// packages/daemon/src/snapshots/clones.ts — restore from an M2 pre-edit clone (Nilay Q8) and `clones/` retention
// (contract gap I8). Clone restores are human-only (human.ts) and use the same token-bound, TTL-limited preview as
// snapshot restores; apply re-checks under the store lock and takes a pinned pre-restore snapshot first. Secret entries
// are never read. Retention deletes a clone dir only after a verified later snapshot of every worktree it touches is
// at least 7 days old; it never follows a symlink and never deletes outside `<hubHome>/clones`.
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { err, ok } from '../../../core/src/contracts/snapshot.ts';
import type { Result, SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { ulidTime } from '../../../core/src/ids.ts';
import { verifySnapshot } from './integrity.ts';
import { repoInfo } from './store.ts';
import { PREVIEW_TTL_MS, backedUp, currentCoverage } from './restore.ts';
import { treeMap } from './capture.ts';
import type { SnapshotEngine } from './engine.ts';

export interface CloneManifestFile { path: string; clone?: string; size?: number; secret: boolean; absent?: boolean; skipped?: string }
export interface CloneManifest { v: 1; files: CloneManifestFile[] }
export type CloneAction = 'restore' | 'report-only' | 'not-restorable' | 'blocked';
export interface ClonePreviewFile { path: string; action: CloneAction; reason: string | null }
export interface ClonePreview { token: string; cloneRef: string; worktreePath: string; expiresAt: number; files: ClonePreviewFile[] }
export interface CloneRestoreResult { preRestoreSnapshot: string; restored: string[]; blocked: string[]; reported: ClonePreviewFile[] }
export type ClonePreviewError = 'clone-ref-invalid' | 'manifest-invalid' | 'worktree-missing' | 'not-a-repo';
export type CloneApplyError = 'preview-stale' | 'io-error';

export const CLONE_KEEP_AFTER_SNAPSHOT_MS = 7 * 86_400_000;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SECRET_RE = /^secret:[0-9a-f]{64}$/;
const FILE_KEYS = new Set(['path', 'clone', 'size', 'secret', 'absent', 'skipped']);

function inside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

/** Strict M2 manifest (m2-formats §8): unknown keys or wrong types → null. */
export function parseCloneManifest(raw: unknown): CloneManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== 'files,v' || o.v !== 1 || !Array.isArray(o.files)) return null;
  const files: CloneManifestFile[] = [];
  for (const f of o.files as unknown[]) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
    const e = f as Record<string, unknown>;
    if (!Object.keys(e).every((k) => FILE_KEYS.has(k))) return null;
    if (typeof e.path !== 'string' || typeof e.secret !== 'boolean') return null;
    if (e.secret ? !SECRET_RE.test(e.path) : !isAbsolute(e.path) || e.path.startsWith('secret:')) return null;
    if (e.clone !== undefined && (typeof e.clone !== 'string' || !SEGMENT_RE.test(e.clone) || e.clone === '.' || e.clone === '..' || e.clone === 'manifest.json')) return null;
    if (e.size !== undefined && (typeof e.size !== 'number' || !Number.isSafeInteger(e.size) || e.size < 0)) return null;
    if (e.absent !== undefined && typeof e.absent !== 'boolean') return null;
    if (e.skipped !== undefined && typeof e.skipped !== 'string') return null;
    files.push(e as unknown as CloneManifestFile);
  }
  return { v: 1, files };
}

/** `clones/<sessionKey>/<ULID>` → its absolute directory, or null: no `..`, no absolute path, no symlinked component,
 *  every component a real directory, and the realpath inside `<hubHome>/clones`. */
export function resolveCloneRef(hubHome: string, ref: string): string | null {
  if (typeof ref !== 'string' || isAbsolute(ref)) return null;
  const parts = ref.split('/');
  if (parts.length !== 3 || parts[0] !== 'clones' || !SEGMENT_RE.test(parts[1]) || parts[1] === '.' || parts[1] === '..' || !ULID_RE.test(parts[2])) return null;
  let cur = hubHome;
  for (const p of parts) {
    cur = join(cur, p);
    try { const st = lstatSync(cur); if (st.isSymbolicLink() || !st.isDirectory()) return null; } catch { return null; }
  }
  try { if (!inside(realpathSync.native(cur), realpathSync.native(join(hubHome, 'clones')))) return null; } catch { return null; }
  return cur;
}

function readManifest(dir: string): CloneManifest | null {
  try {
    const f = join(dir, 'manifest.json');
    if (!lstatSync(f).isFile()) return null;
    return parseCloneManifest(JSON.parse(readFileSync(f, 'utf8')));
  } catch { return null; }
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A regular file's fingerprint (size, mtime, sha256), or a tag for anything else. */
function fingerprint(abs: string): string {
  try {
    const st = lstatSync(abs);
    if (!st.isFile()) return st.isSymbolicLink() ? 'symlink' : 'other';
    return `${st.size}:${st.mtimeMs}:${(st.mode & 0o111) ? 'x' : '-'}:${sha(readFileSync(abs))}`;
  } catch { return 'missing'; }
}

/** Every existing ancestor of `rel` below `root` must be a real directory (never a symlink); missing ones are fine. */
function parentsOk(root: string, rel: string): boolean {
  let cur = root;
  for (const part of rel.split('/').slice(0, -1)) {
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { return true; }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

interface Planned { files: ClonePreviewFile[]; state: unknown[]; writes: { abs: string; rel: string; src: string }[] }

function plan(dir: string, manifest: CloneManifest, root: string, filter: Set<string> | null): Planned {
  const files: ClonePreviewFile[] = [];
  const state: unknown[] = [];
  const writes: Planned['writes'] = [];
  for (const e of manifest.files) {
    const rel = e.secret ? null : relative(root, e.path);
    if (filter && (rel === null || !(filter.has(rel) || filter.has(e.path)))) continue;
    const row = (action: CloneAction, reason: string | null) => files.push({ path: e.path, action, reason });
    if (e.secret) { row('not-restorable', 'secret file: never cloned in clear, never restorable'); continue; }   // never read
    if (e.skipped !== undefined) { row('not-restorable', `not cloned (${e.skipped})`); continue; }
    if (e.absent) { row('report-only', 'did not exist before the edit: never deleted, remove it yourself if wanted'); continue; }
    if (rel === null || rel === '' || !inside(e.path, root) || rel.split('/').includes('.git')) { row('blocked', 'outside the worktree'); continue; }
    if (!parentsOk(root, rel)) { row('blocked', 'a parent directory is a symlink or not a directory'); continue; }
    try { if (!lstatSync(dirname(e.path)).isDirectory()) throw new Error(); } catch { row('blocked', 'parent directory missing'); continue; }
    const cur = fingerprint(e.path);
    if (cur === 'symlink' || cur === 'other') { row('blocked', 'current path is not a regular file'); continue; }
    if (e.clone === undefined) { row('not-restorable', 'no clone file'); continue; }
    const src = join(dir, e.clone);
    const cf = fingerprint(src);
    if (cf === 'missing' || cf === 'symlink' || cf === 'other') { row('not-restorable', 'clone file missing or not a regular file'); continue; }
    state.push([e.path, cur, cf]);
    writes.push({ abs: e.path, rel, src });
    row('restore', null);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, state, writes };
}

async function build(engine: SnapshotEngine, req: { cloneRef: string; worktreePath: string; paths?: string[] }):
  Promise<Result<{ preview: ClonePreview; writes: Planned['writes'] }, ClonePreviewError>> {
  const dir = resolveCloneRef(engine.o.hubHome, req.cloneRef);
  if (!dir) return err('clone-ref-invalid', 'clone reference must be clones/<sessionKey>/<ULID> inside the hub home, without symlinks');
  const manifest = readManifest(dir);
  if (!manifest) return err('manifest-invalid', 'clone manifest missing or invalid');
  let root: string;
  try { root = repoInfo(req.worktreePath, engine.o.gitEnv).worktreePath; }
  catch { try { realpathSync.native(req.worktreePath); } catch { return err('worktree-missing', 'worktree path does not exist'); } return err('not-a-repo', 'not a git worktree'); }
  const p = plan(dir, manifest, root, req.paths ? new Set(req.paths) : null);
  // show the class the current content would get when it is not plainly protected (review I1)
  for (const w of p.writes) {
    const now = currentCoverage(engine, root, w.rel);
    const f = p.files.find((x) => x.path === w.abs);
    if (f && now && now.class !== 'protected') f.reason = `current: ${now.class} (${now.reasons.join(', ')})`;
  }
  const token = createHash('sha256').update(JSON.stringify({ c: req.cloneRef, r: root, paths: req.paths ?? null, files: p.files, state: p.state })).digest('hex');
  return ok({ preview: { token, cloneRef: req.cloneRef, worktreePath: root, expiresAt: engine.time + PREVIEW_TTL_MS, files: p.files }, writes: p.writes });
}

export async function previewClone(engine: SnapshotEngine, req: { cloneRef: string; worktreePath: string; paths?: string[] }):
  Promise<Result<ClonePreview, ClonePreviewError>> {
  const b = await build(engine, req);
  if (!b.ok) return b;
  engine.clonePreviews.set(b.value.preview.token, { preview: b.value.preview, paths: req.paths });
  return ok(b.value.preview);
}

function writeAtomic(abs: string, data: Buffer, exec: boolean): void {
  const tmp = join(dirname(abs), `.aihub-restore-${process.pid}-${Date.now()}`);
  writeFileSync(tmp, data, { flag: 'wx' });
  chmodSync(tmp, exec ? 0o755 : 0o644);
  renameSync(tmp, abs);
}

export async function applyCloneRestore(engine: SnapshotEngine, req: { previewToken: string }): Promise<Result<CloneRestoreResult, CloneApplyError>> {
  const held = engine.clonePreviews.get(req.previewToken);
  engine.clonePreviews.delete(req.previewToken);
  if (!held || held.preview.expiresAt <= engine.time) return err('preview-stale', 'unknown or expired preview token');
  const { cloneRef, worktreePath } = held.preview;
  const again = async () => {
    const b = await build(engine, { cloneRef, worktreePath, paths: held.paths });
    return b.ok && b.value.preview.token === req.previewToken ? b.value : null;
  };
  if (!(await again())) return err('preview-stale', 'the clone or the target changed since the preview');
  const info = repoInfo(worktreePath, engine.o.gitEnv);
  const pre = await engine.capture({ trigger: { kind: 'pre-restore', at: engine.time, worktree: createHash('sha256').update(info.worktreePath, 'utf8').digest('hex'),
    worktreePath: info.worktreePath, session: null, spoolEventId: null, paths: [], cloneRef: null }, pin: { reason: 'pre-restore', task: null }, deadlineMs: null });
  if (!pre.ok) return err('io-error', `pre-restore snapshot failed (${pre.error}); nothing written`);
  const preId = pre.value.row.id;
  const preCommit = pre.value.row.commit;
  return engine.withStore(info.repoId, async () => {
    const cur = await again();
    if (!cur) return err('preview-stale', 'the clone or the target changed since the preview');
    const restored: string[] = [];
    const notBackedUp: string[] = [];
    const backup = treeMap(engine.storeDir(info.repoId), preCommit);
    for (const w of cur.writes) {
      if (!backedUp(backup, info.worktreePath, w.rel)) { notBackedUp.push(w.abs); continue; }   // review I1: never written
      try {
        if (!inside(realpathSync.native(dirname(w.abs)), info.worktreePath)) throw new Error('restore target escapes the worktree');
        let exec = false;
        try { exec = (lstatSync(w.abs).mode & 0o100) !== 0; } catch { /* missing: plain file */ }
        writeAtomic(w.abs, readFileSync(w.src), exec);
        restored.push(w.abs);
      } catch (e) {
        return err('io-error', `failed at ${w.rel}: ${(e as Error).message.slice(0, 120)}; already written: ${JSON.stringify(restored)}; pre-restore snapshot ${preId}`);
      }
    }
    const files = cur.preview.files;
    return ok({ preRestoreSnapshot: preId, restored, blocked: [...files.filter((f) => f.action === 'blocked').map((f) => f.path), ...notBackedUp].sort(),
      reported: files.filter((f) => f.action === 'report-only' || f.action === 'not-restorable') });
  });
}

/** Clone retention (gap I8). Returns hub-home-relative refs. */
export async function pruneClones(engine: SnapshotEngine, o: { now: number }): Promise<{ removed: string[]; kept: { ref: string; reason: string }[] }> {
  const removed: string[] = [];
  const kept: { ref: string; reason: string }[] = [];
  const base = join(engine.o.hubHome, 'clones');
  let realBase: string;
  try { const st = lstatSync(base); if (st.isSymbolicLink() || !st.isDirectory()) return { removed, kept }; realBase = realpathSync.native(base); }
  catch { return { removed, kept }; }
  const keep = (ref: string, reason: string) => {
    kept.push({ ref, reason });
    if (!engine.cloneKeepLogged.has(`${ref} ${reason}`)) { engine.cloneKeepLogged.add(`${ref} ${reason}`); engine.log('info', 'clone kept', { ref, reason }); }
  };
  const rows = engine.catalog.list({ limit: 1_000_000 });
  const worktrees = [...new Set(rows.map((r) => r.worktreePath))];
  const verified = new Map<string, 'ok' | 'failed'>();
  const verify = async (r: SnapshotRow) => {
    let v = verified.get(r.id);
    if (!v) { v = await engine.withStore(r.repoId, async () => verifySnapshot(engine.storeDir(r.repoId), r)); verified.set(r.id, v); }
    return v;
  };
  for (const session of readdirSync(base).sort()) {
    const sdir = join(base, session);
    try { const st = lstatSync(sdir); if (st.isSymbolicLink() || !st.isDirectory()) { keep(`clones/${session}`, 'not a real directory'); continue; } } catch { continue; }
    for (const id of readdirSync(sdir).sort()) {
      const ref = `clones/${session}/${id}`;
      const dir = join(sdir, id);
      try { const st = lstatSync(dir); if (st.isSymbolicLink() || !st.isDirectory()) { keep(ref, 'not a real directory'); continue; } } catch { continue; }
      if (!ULID_RE.test(id)) { keep(ref, 'not a ULID'); continue; }
      try { if (!inside(realpathSync.native(dir), realBase)) { keep(ref, 'outside clones/'); continue; } } catch { continue; }
      const m = readManifest(dir);
      if (!m) { keep(ref, 'manifest invalid'); continue; }
      const cloneAt = ulidTime(id);
      const paths = m.files.filter((f) => !f.secret).map((f) => f.path);
      if (paths.length === 0) { keep(ref, 'no worktree paths'); continue; }
      let due = -Infinity;
      let why: string | null = null;
      const wts = new Set<string>();
      for (const p of paths) {
        const wt = worktrees.filter((w) => inside(p, w)).sort((a, b) => b.length - a.length)[0];
        if (!wt) { why = 'unknown worktree'; break; }
        wts.add(wt);
      }
      if (!why) {
        for (const wt of wts) {
          let found: SnapshotRow | null = null;
          for (const r of rows.filter((x) => x.worktreePath === wt && x.capturedAt > cloneAt).sort((a, b) => a.capturedAt - b.capturedAt)) {
            if (await verify(r) === 'ok') { found = r; break; }
          }
          if (!found) { why = 'no verified later snapshot'; break; }
          due = Math.max(due, found.capturedAt + CLONE_KEEP_AFTER_SNAPSHOT_MS);
        }
      }
      if (!why && o.now < due) why = 'later snapshot younger than 7 days';
      if (why) { keep(ref, why); continue; }
      const entries = readdirSync(dir);
      if (!entries.every((n) => { try { return lstatSync(join(dir, n)).isFile(); } catch { return false; } })) { keep(ref, 'non-regular entry inside'); continue; }
      try {
        for (const n of entries) unlinkSync(join(dir, n));
        rmdirSync(dir);
        removed.push(ref);
      } catch (e) { keep(ref, `delete failed: ${(e as Error).message.slice(0, 80)}`); }
    }
  }
  return { removed, kept };
}
