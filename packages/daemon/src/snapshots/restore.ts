// packages/daemon/src/snapshots/restore.ts — preview and restore (master plan 6.6). Every affected file is shown with its
// coverage class before anything is written; restore runs only from a fresh preview token, re-checked under the store
// lock. A pre-restore snapshot is taken only when the restore writes the source worktree (`files`); a restore into a new
// directory needs nothing from the source repo, so it works when that repo is gone (independence, review C1).
// Targets: files into the source worktree, a new directory, or a new branch. Called only from human.ts (CLI process).
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { MAX_STORED_BYTES, err, ok } from '../../../core/src/contracts/snapshot.ts';
import type { CoverageClass, CoverageEntry, CoverageReason, Result, SnapshotRow } from '../../../core/src/contracts/snapshot.ts';
import { blobSha1, treeMap } from './capture.ts';
import { SOURCE_FLAGS, STORE_ENV, gitSync, gitText } from './git.ts';
import { secretMatcher } from './secret-match.ts';
import { storeGit } from './store.ts';
import type { SnapshotEngine } from './engine.ts';

export type RestoreTarget = { kind: 'files'; paths: string[] } | { kind: 'new-worktree'; path: string } | { kind: 'new-branch'; name: string };
/** `blocked`: the current path (or one of its parent directories) is not something a file can be written to — a
 *  directory, a symlinked parent, a special file. Never written; listed (review I10). */
export type RestoreAction = 'restore' | 'create' | 'unchanged' | 'not-restorable' | 'report-only' | 'blocked';
/** `current`: the class the path's CURRENT content would get, set only when it differs from `class` (review I1). */
export interface PreviewFile { path: string; class: CoverageClass; reasons: CoverageReason[]; action: RestoreAction; diff: { added: number; removed: number } | null;
  current?: { class: CoverageClass; reasons: CoverageReason[] } }
export interface RestorePreview { token: string; snapshot: string; target: RestoreTarget; expiresAt: number; files: PreviewFile[] }
/** `reported`: every non-protected path the restore touched or listed (stored partials included, review I12).
 *  `preRestoreSnapshot`: null when the target does not write the source worktree; `note` says why. */
export interface RestoreResult { preRestoreSnapshot: string | null; note: string | null; restored: string[]; blocked: string[];
  reported: CoverageEntry[]; branch: string | null }
type PreviewError = 'not-found' | 'integrity-failed' | 'target-exists' | 'target-outside-allowed' | 'git-failed';

export const PREVIEW_TTL_MS = 10 * 60_000;
export const RESTORE_MARK_MS = 15_000;   // ≥ M7's FS batch latency (debounce 2 s, ≤ 10 s)
export const NO_PRE_RESTORE_NOTE = 'target does not write the source worktree: no pre-restore snapshot taken';
const DIFF_MAX = 1 << 20;

function inside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

function lineDelta(a: Buffer, b: Buffer): { added: number; removed: number } | null {
  if (a.length > DIFF_MAX || b.length > DIFF_MAX || a.includes(0) || b.includes(0)) return null;
  const count = (buf: Buffer) => { const m = new Map<string, number>(); for (const l of buf.toString('utf8').split('\n')) m.set(l, (m.get(l) ?? 0) + 1); return m; };
  const ca = count(a); const cb = count(b);
  let added = 0; let removed = 0;
  for (const [l, n] of cb) added += Math.max(0, n - (ca.get(l) ?? 0));
  for (const [l, n] of ca) removed += Math.max(0, n - (cb.get(l) ?? 0));
  return { added, removed };
}

/** Every existing ancestor of `rel` below `root` must be a real directory (never a symlink); missing ones are fine. */
function parentsOk(root: string, rel: string): boolean {
  const parts = rel.split('/').slice(0, -1);
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { return true; }          // missing from here on: created one by one at write time
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

/** The coverage class a capture would give the path's current content now (secret pattern, gitignored, too large);
 *  null when the path is not a regular file. Shown in previews so the human sees what will not be backed up (review I1). */
export function currentCoverage(engine: SnapshotEngine, root: string, rel: string): { class: CoverageClass; reasons: CoverageReason[] } | null {
  const abs = join(root, rel);
  let st;
  try { st = lstatSync(abs); } catch { return null; }
  if (!st.isFile()) return null;
  let patterns: readonly string[] = [];
  try { patterns = engine.o.secretPatterns?.() ?? []; } catch { /* unreadable policy: the floor list still applies */ }
  if (secretMatcher(patterns)(rel, abs)) return { class: 'excluded', reasons: ['secret-pattern'] };
  try { gitSync([...SOURCE_FLAGS, 'check-ignore', '-q', '--', rel], { cwd: root, env: engine.o.gitEnv ?? {} }); return { class: 'excluded', reasons: ['gitignored'] }; }
  catch { /* not ignored */ }
  if (st.size > (engine.o.maxStoredBytes ?? MAX_STORED_BYTES)) return { class: 'partial', reasons: ['too-large'] };
  return { class: 'protected', reasons: [] };
}

/** True when the path is absent now, or the snapshot tree `backup` stores exactly its current (mode, content). */
export function backedUp(backup: Map<string, string>, root: string, rel: string): boolean {
  const cur = currentState(root, rel);
  return cur.sha === null || backup.get(rel) === cur.sha;
}

function currentState(root: string, rel: string): { sha: string | null; content: Buffer | null } {
  if (!parentsOk(root, rel)) return { sha: 'other', content: null };
  const abs = join(root, rel);
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) { const l = readlinkSync(abs, { encoding: 'buffer' }); return { sha: `120000 ${blobSha1(l)}`, content: l }; }
    if (st.isFile()) { const c = readFileSync(abs); return { sha: `${(st.mode & 0o100) ? '100755' : '100644'} ${blobSha1(c)}`, content: c }; }
    return { sha: 'other', content: null };
  } catch { return { sha: null, content: null }; }
}

/** Worktree-relative; a trailing '/' names a directory entry of the report (empty dir, ignored or nested tree). */
function validRel(p0: string): boolean {
  const p = p0.endsWith('/') ? p0.slice(0, -1) : p0;
  return p !== '' && !isAbsolute(p) && !p.split('/').some((s) => s === '..' || s === '' || s === '.' || s === '.git');
}

export async function previewRestore(engine: SnapshotEngine, req: { snapshot: string; target: RestoreTarget }):
  Promise<Result<RestorePreview, PreviewError>> {
  const row = engine.catalog.get(req.snapshot);
  if (!row) return err('not-found', 'no such snapshot');
  if (row.integrity === 'failed') return err('integrity-failed', 'snapshot failed its integrity check');
  const report = await engine.report(row.id);
  if (!report) return err('integrity-failed', 'coverage report unreadable');
  const store = engine.storeDir(row.repoId);
  let tree: Map<string, string>;
  try { tree = treeMap(store, row.commit); } catch { return err('integrity-failed', 'snapshot tree unreadable'); }
  const byPath = new Map(report.entries.map((e) => [e.path, e]));
  const files: PreviewFile[] = [];
  const state: unknown[] = [];
  const classOf = (p: string): { class: CoverageClass; reasons: CoverageReason[] } => {
    const e = byPath.get(p); return e ? { class: e.class, reasons: e.reasons } : { class: 'protected', reasons: [] };
  };
  const unstored = report.entries.filter((e) => !e.stored);
  const reportOnly = (e: CoverageEntry): PreviewFile => ({ path: e.path, class: e.class, reasons: e.reasons,
    action: e.reasons.includes('too-large') ? 'not-restorable' : 'report-only', diff: null });
  const gitEnv = engine.o.gitEnv ?? {};

  const t = req.target;
  if (t.kind === 'files') {
    if (t.paths.length === 0 || !t.paths.every(validRel)) return err('target-outside-allowed', 'paths must be worktree-relative');
    for (const p of [...new Set(t.paths)].sort()) {
      const stored = tree.get(p);
      if (stored === undefined) {
        const e = byPath.get(p);
        if (!e) return err('not-found', `path not in snapshot: ${p}`);
        files.push(reportOnly(e));
        continue;
      }
      const cur = currentState(row.worktreePath, p);
      state.push([p, cur.sha]);
      const c = classOf(p);
      if (stored.startsWith('160000')) { files.push({ path: p, ...c, action: 'report-only', diff: null }); continue; }
      const action: RestoreAction = cur.sha === 'other' ? 'blocked' : cur.sha === null ? 'create' : cur.sha === stored ? 'unchanged' : 'restore';
      let diff = null;
      if ((action === 'restore' || action === 'create') && !stored.startsWith('120000')) {
        const blob = storeGit(store, ['cat-file', 'blob', stored.split(' ')[1]]);
        diff = lineDelta(cur.content ?? Buffer.alloc(0), blob);
      }
      const now = action === 'restore' ? currentCoverage(engine, row.worktreePath, p) : null;
      const differs = now !== null && (now.class !== c.class || now.reasons.join() !== c.reasons.join());
      files.push({ path: p, ...c, action, diff, ...(differs ? { current: now } : {}) });
    }
  } else if (t.kind === 'new-worktree') {
    if (!isAbsolute(t.path)) return err('target-outside-allowed', 'path must be absolute');
    if (existsSync(t.path)) return err('target-exists', 'target path exists');
    let parent: string;
    try { parent = realpathSync.native(dirname(t.path)); } catch { return err('target-outside-allowed', 'parent directory does not exist'); }
    const hub = existsSync(engine.o.hubHome) ? realpathSync.native(engine.o.hubHome) : engine.o.hubHome;
    if (inside(parent, row.worktreePath) || inside(parent, hub)) return err('target-outside-allowed', 'target is inside the worktree or the hub home');
    state.push(['target', t.path, false]);
    for (const [p, v] of tree) files.push({ path: p, ...classOf(p), action: v.startsWith('160000') ? 'report-only' : 'create', diff: null });
    for (const e of unstored) files.push(reportOnly(e));
  } else {
    if (!existsSync(row.worktreePath)) return err('not-found', 'source worktree is gone: restore to a new directory instead');
    try { gitSync([...SOURCE_FLAGS, 'check-ref-format', '--branch', t.name], { cwd: row.worktreePath, env: gitEnv }); }
    catch { return err('target-outside-allowed', 'invalid branch name'); }
    let exists = true;
    try { gitSync([...SOURCE_FLAGS, 'rev-parse', '--verify', '-q', `refs/heads/${t.name}`], { cwd: row.worktreePath, env: gitEnv }); } catch { exists = false; }
    if (exists) return err('target-exists', 'branch exists');
    state.push(['branch', t.name, false]);
    for (const [p] of tree) files.push({ path: p, ...classOf(p), action: 'restore', diff: null });
    for (const e of unstored) files.push(reportOnly(e));
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const token = createHash('sha256').update(JSON.stringify({ s: row.id, t, files, state })).digest('hex');
  const preview: RestorePreview = { token, snapshot: row.id, target: t, expiresAt: engine.time + PREVIEW_TTL_MS, files };
  engine.previews.set(token, { preview, worktreePath: row.worktreePath });
  return ok(preview);
}

/** Create the missing directories of `rel` one component at a time, never through a symlink, never outside `root`
 *  (review I10: no directory is ever created before its parent was checked). */
function mkdirInside(root: string, rel: string): void {
  let cur = root;
  for (const part of rel.split('/').slice(0, -1)) {
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { mkdirSync(cur); continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`not a directory: ${relative(root, cur)}`);
  }
}

function writeAtomic(root: string, rel: string, mode: string, data: Buffer): void {
  mkdirInside(root, rel);
  const abs = join(root, rel);
  if (!inside(realpathSync.native(dirname(abs)), realpathSync.native(root))) throw new Error('restore target escapes the worktree');
  try { if (lstatSync(abs).isDirectory()) throw new Error('a directory is in the way'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const tmp = join(dirname(abs), `.aihub-restore-${process.pid}-${Date.now()}`);
  if (mode === '120000') symlinkSync(data, tmp);
  else { writeFileSync(tmp, data, { flag: 'wx' }); chmodSync(tmp, mode === '100755' ? 0o755 : 0o644); }
  renameSync(tmp, abs);
}

type ApplyError = 'preview-stale' | 'not-found' | 'io-error' | 'target-exists' | 'git-failed';

async function recheck(engine: SnapshotEngine, token: string, snapshot: string, target: RestoreTarget):
  Promise<Result<RestorePreview, ApplyError>> {
  const again = await previewRestore(engine, { snapshot, target });
  if (!again.ok) return again.error === 'target-exists' || again.error === 'not-found' ? err(again.error, again.detail) : err('preview-stale', again.detail);
  engine.previews.delete(again.value.token);
  if (again.value.token !== token) return err('preview-stale', 'the target changed since the preview');
  return again;
}

export async function applyRestore(engine: SnapshotEngine, req: { previewToken: string }): Promise<Result<RestoreResult, ApplyError>> {
  const held = engine.previews.get(req.previewToken);
  if (!held || held.preview.expiresAt <= engine.time) return err('preview-stale', 'unknown or expired preview token');
  const t = held.preview.target;
  const first = await recheck(engine, req.previewToken, held.preview.snapshot, t);
  if (!first.ok) { engine.previews.delete(req.previewToken); return first; }
  engine.previews.delete(req.previewToken);
  const row = engine.catalog.get(held.preview.snapshot) as SnapshotRow;
  const writesWorktree = t.kind === 'files' && first.value.files.some((f) => f.action === 'restore' || f.action === 'create');
  let preRestore: string | null = null;
  let preCommit: string | null = null;
  if (writesWorktree) {
    const pre = await engine.capture({ trigger: { kind: 'pre-restore', at: engine.time, worktree: row.worktree, worktreePath: row.worktreePath,
      session: null, spoolEventId: null, paths: [], cloneRef: null }, pin: { reason: 'pre-restore', task: null }, deadlineMs: null });
    if (!pre.ok) return err('io-error', `pre-restore snapshot failed (${pre.error}); nothing written`);
    preRestore = pre.value.row.id;
    preCommit = pre.value.row.commit;
  }
  const store = engine.storeDir(row.repoId);
  const report = (await engine.report(row.id))!;
  const note = writesWorktree ? null : NO_PRE_RESTORE_NOTE;
  // under the store lock: no capture or gc of this store interleaves, and the target is re-checked against the preview
  // right before writing (review M10)
  return engine.withStore(row.repoId, async () => {
    const cur = await recheck(engine, req.previewToken, row.id, t);
    if (!cur.ok) return cur;
    const tree = treeMap(store, row.commit);
    const restored: string[] = [];
    const blocked = cur.value.files.filter((f) => f.action === 'blocked').map((f) => f.path);
    const gitEnv = engine.o.gitEnv ?? {};
    if (t.kind === 'files') {
      const affected = new Set(t.paths);
      const reported = report.entries.filter((e) => affected.has(e.path));
      // never overwrite current content the pre-restore snapshot did not store (too large, secret, ignored): review I1
      const backup = preCommit ? treeMap(store, preCommit) : new Map<string, string>();
      const writing: PreviewFile[] = [];
      for (const f of cur.value.files) {
        if (f.action !== 'restore' && f.action !== 'create') continue;
        if (backedUp(backup, row.worktreePath, f.path)) writing.push(f); else blocked.push(f.path);
      }
      const mark = () => engine.catalog.markRestore(row.worktree, writing.map((f) => f.path), row.id, engine.time + RESTORE_MARK_MS);
      mark();
      try {
        for (const f of writing) {
          try {
            const [mode, sha] = tree.get(f.path)!.split(' ');
            writeAtomic(row.worktreePath, f.path, mode, storeGit(store, ['cat-file', 'blob', sha]));
            restored.push(f.path);
          } catch (e) {
            return err('io-error', `failed at ${f.path}: ${(e as Error).message.slice(0, 120)}; already written: ${JSON.stringify(restored)}; ` +
              `pre-restore snapshot ${preRestore}`);
          }
        }
      } finally { mark(); }   // refreshed on partial failure too (review M2)
      blocked.sort();
      return ok({ preRestoreSnapshot: preRestore, note, restored, blocked, reported, branch: null });
    }
    const reported = report.entries;
    try {
      if (t.kind === 'new-worktree') {
        mkdirSync(t.path, { mode: 0o755 });
        const env = { ...STORE_ENV, GIT_INDEX_FILE: join(store, 'aihub-restore.index') };   // one reused file, under the lock (review I9)
        gitSync(['--git-dir', store, 'read-tree', row.commit], { env });
        gitSync(['--git-dir', store, '--work-tree', t.path, 'checkout-index', '-a', '-f'], { env });
        for (const [p, v] of tree) if (!v.startsWith('160000')) restored.push(p);
        return ok({ preRestoreSnapshot: preRestore, note, restored, blocked, reported, branch: null });
      }
      // new-branch: objects + one new branch in the source repo; head's version kept for excluded-but-tracked and
      // too-large paths. No auto-gc / maintenance in the user's repo (review M5).
      const wt = row.worktreePath;
      const noMaint = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
      gitSync([...SOURCE_FLAGS, ...noMaint, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', store, row.ref], { cwd: wt, env: gitEnv });
      const env = { ...gitEnv, GIT_INDEX_FILE: join(store, 'aihub-branch.index') };      // never the repo's own index
      gitSync([...SOURCE_FLAGS, 'read-tree', row.tree], { cwd: wt, env });
      let head = row.head ?? '';                // parent = the HEAD the snapshot was taken on (fallback: current HEAD)
      try { if (head) gitSync([...SOURCE_FLAGS, 'cat-file', '-e', `${head}^{commit}`], { cwd: wt, env: gitEnv }); } catch { head = ''; }
      if (!head) { try { head = gitText([...SOURCE_FLAGS, 'rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: wt, env: gitEnv }).trim(); } catch { head = ''; } }
      for (const e of report.entries) {
        if (!head || !(e.class === 'excluded-but-tracked' || e.reasons.includes('too-large'))) continue;
        const ls = gitText([...SOURCE_FLAGS, 'ls-tree', '-z', head, '--', e.path], { cwd: wt, env: gitEnv });
        if (!ls) continue;
        const [meta] = ls.split('\t');
        const [m, , s] = meta.split(' ');
        gitSync([...SOURCE_FLAGS, 'update-index', '--add', '--cacheinfo', `${m},${s},${e.path}`], { cwd: wt, env });
      }
      const newTree = gitText([...SOURCE_FLAGS, 'write-tree'], { cwd: wt, env }).trim();
      const ident = { ...gitEnv, GIT_AUTHOR_NAME: 'aihub restore', GIT_AUTHOR_EMAIL: 'aihub@localhost', GIT_COMMITTER_NAME: 'aihub restore', GIT_COMMITTER_EMAIL: 'aihub@localhost' };
      const commit = gitText([...SOURCE_FLAGS, '-c', 'commit.gpgSign=false', 'commit-tree', newTree, ...(head ? ['-p', head] : []), '-m', `aihub: restore snapshot ${row.id}`], { cwd: wt, env: ident }).trim();
      gitSync([...SOURCE_FLAGS, 'update-ref', `refs/heads/${t.name}`, commit, ''], { cwd: wt, env: gitEnv });
      for (const [p, v] of tree) if (!v.startsWith('160000')) restored.push(p);
      return ok({ preRestoreSnapshot: preRestore, note, restored, blocked, reported, branch: t.name });
    } catch (e) {
      return err(t.kind === 'new-branch' ? 'git-failed' : 'io-error', (e as Error).message.slice(0, 200));
    }
  });
}
