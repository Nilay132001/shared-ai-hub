// packages/daemon/src/snapshots/capture.ts — build one snapshot: list the worktree, classify every path (spec §5.1),
// stream new blobs and two parentless commits into the store with one `git fast-import`, verify what was written.
// The source repo and its index are never written (no `git add`, no `git status`).
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readlinkSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import {
  GIT_STILL_HAS_IT, LFS_POINTER_PREFIX, MAX_STORED_BYTES, STANDING_NOTES,
} from '../../../core/src/contracts/snapshot.ts';
import type { CoverageCounts, CoverageEntry, CoverageReason, CoverageReportV1 } from '../../../core/src/contracts/snapshot.ts';
import { STORE_ENV, fastImportPath, gitStream, splitZ } from './git.ts';
import { attrFlags, listWorktree } from './scan.ts';
import type { AttrFlags } from './scan.ts';
import type { SecretMatcher } from './secret-match.ts';
import { storeGit } from './store.ts';

export interface StatKey { ino: string; size: string; mtimeNs: string; ctimeNs: string; mode: number }
export interface CacheEntry extends StatKey { sha1: string; sha256: string | null; lfs: boolean; attrs: AttrFlags; takenAt: number }
export type StatCache = Map<string, CacheEntry>;
const RACY_MS = 2000;

export interface PrevTree { paths: Map<string, string> }   // path → "<mode> <sha>"

export interface ScanResult {
  stored: { path: string; mode: string; sha: string }[];
  entries: CoverageEntry[];
  counts: CoverageCounts;
  bytesRead: number;
}

export interface CaptureCtx {
  worktreePath: string;
  storeDir: string;
  secret: SecretMatcher;
  gitEnv: Record<string, string>;
  cache: StatCache;
  prev: PrevTree | null;
  clonedPaths: Set<string> | null;   // worktree-relative paths covered by pre-edit clones since `prev`
  now: () => number;
  maxStoredBytes: number;
  signal: AbortSignal;
  /** Wall-clock deadline (epoch ms, Date.now()) checked inside every loop and passed as a timeout to every child
   *  process, so a deadline is enforced during synchronous work, not only between phases (review I3). */
  deadlineAt: number | null;
  /** Deadline-bound captures (risky-sync) do not hash files over the size limit: size only, noted (review I3). */
  hashTooLarge: boolean;
  /** Stat-cache entries of this capture; the engine merges them into `cache` only after a verified write (review M12). */
  staged: StatCache;
  /** Called once after the first pass with the bytes this capture would read (uncached files ≤ the limit); false →
   *  QuotaExceededError (review I5). */
  quotaCheck?: (estimatedBytes: number) => boolean;
  afterRead?: (rel: string) => void;   // test hook (unstable-file tests)
}

export class DeadlineError extends Error {}
export class QuotaExceededError extends Error {}
const YIELD_EVERY = 100;
export const TOO_LARGE_NOT_HASHED = 'not hashed (deadline-bound capture): size only';

function checkDeadline(ctx: CaptureCtx): void {
  if (ctx.signal.aborted || (ctx.deadlineAt !== null && Date.now() > ctx.deadlineAt)) throw new DeadlineError('deadline');
}
const remaining = (ctx: CaptureCtx): number | undefined => (ctx.deadlineAt === null ? undefined : Math.max(1, ctx.deadlineAt - Date.now()));
const tick = () => new Promise<void>((r) => setImmediate(r));

const keyOf = (s: BigIntStats): StatKey => ({ ino: String(s.ino), size: String(s.size), mtimeNs: String(s.mtimeNs),
  ctimeNs: String(s.ctimeNs), mode: Number(s.mode) });
const sameKey = (a: StatKey, b: StatKey) => a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.mode === b.mode;
export const blobSha1 = (b: Buffer) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');

function readOnce(abs: string, during?: () => void): { content: Buffer; post: BigIntStats } {
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const pre = fstatSync(fd, { bigint: true });
    const size = Number(pre.size);
    const buf = Buffer.allocUnsafe(size);
    let off = 0;
    while (off < size) { const n = readSync(fd, buf, off, size - off, off); if (n === 0) break; off += n; }
    during?.();                              // test hook: a writer racing the read
    const extra = Buffer.allocUnsafe(1);
    const grew = readSync(fd, extra, 0, 1, off) > 0;
    const post = fstatSync(fd, { bigint: true });
    if (grew) post.size = post.size + 1n;   // force "changed" if the file grew past the size we read
    return { content: buf.subarray(0, off), post };
  } finally { closeSync(fd); }
}

function sha256File(abs: string): string {
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 20);
  try { for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n)); }
  finally { closeSync(fd); }
  return h.digest('hex');
}

const lower = (s: string) => s.toLowerCase();

function entry(path: string, cls: CoverageEntry['class'], reasons: CoverageReason[], stored: boolean, extra: Partial<CoverageEntry> = {}): CoverageEntry {
  return { path, class: cls, reasons: [...new Set(reasons)].sort(), stored, size: null, sha256: null, linkText: null, mode: null, note: null, ...extra };
}

/** Scan the worktree and stream new blobs into `fi` (fast-import). Returns stored entries and the coverage report. */
export async function scanInto(ctx: CaptureCtx, fi: { write(c: string | Buffer): Promise<void> }): Promise<ScanResult> {
  const root = ctx.worktreePath;
  checkDeadline(ctx);
  const listing = listWorktree(root, ctx.gitEnv, remaining(ctx));
  checkDeadline(ctx);
  const entries: CoverageEntry[] = [];
  const stored: ScanResult['stored'] = [];
  let bytesRead = 0;
  const prevLower = new Map<string, string>();
  if (ctx.prev) for (const p of ctx.prev.paths.keys()) prevLower.set(lower(p), p);

  for (const ig of listing.ignored) {
    let size: number | null = null;
    if (!ig.endsWith('/')) { try { const s = lstatSync(join(root, ig)); if (s.isFile()) size = s.size; } catch { /* vanished */ } }
    entries.push(entry(ig, 'excluded', ['gitignored'], false, { size }));
  }
  for (const d of listing.emptyDirs) entries.push(entry(d, 'partial', ['empty-dir'], false));

  type Cand = { rel: string; tracked: { mode: string; sha: string } | null };
  const cands: Cand[] = [];
  for (const [rel, t] of listing.tracked) cands.push({ rel, tracked: t });
  for (const rel of listing.untracked) cands.push({ rel, tracked: null });

  // First pass: lstat, decide, collect files whose attrs must be probed (not a trusted cache hit).
  type Plan = { rel: string; abs: string; st: BigIntStats; tracked: boolean; hit: CacheEntry | null };
  const files: Plan[] = [];
  let n = 0;
  for (const c of cands) {
    checkDeadline(ctx);
    if (++n % YIELD_EVERY === 0) await tick();          // keep aihubd's event loop responsive (review I3)
    const abs = join(root, c.rel);
    if (c.rel.endsWith('/')) {      // nested repo or in-tree linked worktree (git does not descend)
      let gitIsFile = false;
      try { gitIsFile = lstatSync(join(abs, '.git')).isFile(); } catch { /* none */ }
      entries.push(entry(c.rel, 'excluded', [gitIsFile ? 'other-worktree' : 'nested-repo'], false));
      continue;
    }
    if (c.tracked?.mode === '160000') {
      stored.push({ path: c.rel, mode: '160000', sha: c.tracked.sha });
      entries.push(entry(c.rel, 'partial', ['submodule'], true));
      continue;
    }
    let st: BigIntStats;
    try { st = lstatSync(abs, { bigint: true }); } catch { continue; }    // deleted in the worktree: not part of it
    if (ctx.secret(c.rel, abs)) {
      entries.push(c.tracked
        ? entry(c.rel, 'excluded-but-tracked', ['secret-pattern'], false, { size: st.isFile() ? Number(st.size) : null, note: GIT_STILL_HAS_IT })
        : entry(c.rel, 'excluded', ['secret-pattern'], false, { size: st.isFile() ? Number(st.size) : null }));
      continue;
    }
    if (st.isDirectory()) continue;                                        // type change; its files are listed separately
    if (st.isSymbolicLink()) {
      const link = readlinkSync(abs, { encoding: 'buffer' });
      const sha = blobSha1(link);
      await fi.write(`blob\ndata ${link.length}\n`); await fi.write(link); await fi.write('\n');
      stored.push({ path: c.rel, mode: '120000', sha });
      entries.push(entry(c.rel, 'partial', ['symlink'], true, { linkText: link.toString('utf8') }));
      continue;
    }
    if (!st.isFile()) { entries.push(entry(c.rel, 'excluded', ['special-file'], false)); continue; }
    const cached = ctx.cache.get(c.rel);
    const k = keyOf(st);
    const hit = cached && sameKey(cached, k) && Number(st.mtimeNs / 1_000_000n) < cached.takenAt - RACY_MS ? cached : null;
    files.push({ rel: c.rel, abs, st, tracked: c.tracked !== null, hit });
  }

  if (ctx.quotaCheck) {
    const est = files.filter((f) => !f.hit && Number(f.st.size) <= ctx.maxStoredBytes).reduce((a, f) => a + Number(f.st.size), 0);
    if (!ctx.quotaCheck(est)) throw new QuotaExceededError(`capture would add up to ${est} bytes past the quota`);
  }
  checkDeadline(ctx);
  const probe = attrFlags(files.filter((f) => !f.hit).map((f) => f.abs), remaining(ctx));
  checkDeadline(ctx);

  for (const f of files) {
    checkDeadline(ctx);
    if (++n % YIELD_EVERY === 0) await tick();
    const reasons: CoverageReason[] = [];
    const perms = Number(f.st.mode) & 0o7777;
    const exec = (perms & 0o100) !== 0;
    const extra: Partial<CoverageEntry> = {};
    if (perms !== 0o644 && perms !== 0o755) { reasons.push('mode-not-exec'); extra.mode = perms.toString(8); }
    let ce: CacheEntry | null = f.hit;
    const size = Number(f.st.size);
    if (size > ctx.maxStoredBytes) {
      const attrs = ce?.attrs ?? probe.get(f.abs) ?? { xattr: false, resourceFork: false, acl: false };
      const sha256 = ce?.sha256 ?? (ctx.hashTooLarge ? sha256File(f.abs) : null);
      if (sha256 !== null) ctx.staged.set(f.rel, { ...keyOf(f.st), sha1: '', sha256, lfs: false, attrs, takenAt: ctx.now() });
      if (attrs.xattr) reasons.push('xattr');            // keep every reason, not only too-large (review M3)
      if (attrs.resourceFork) reasons.push('resource-fork');
      if (attrs.acl) reasons.push('acl');
      entries.push(entry(f.rel, 'partial', ['too-large', ...reasons], false,
        { size, sha256, ...extra, note: sha256 === null ? TOO_LARGE_NOT_HASHED : null }));
      continue;
    }
    if (!ce) {
      let pre = f.st;
      const during = ctx.afterRead ? () => ctx.afterRead!(f.rel) : undefined;
      let got = readOnce(f.abs, during);
      let unstable = !sameKey(keyOf(pre), keyOf(got.post));
      if (unstable) {                       // re-capture once (spec §5.1 / master plan 6.1)
        pre = lstatSync(f.abs, { bigint: true });
        got = readOnce(f.abs, during);
        unstable = !sameKey(keyOf(pre), keyOf(got.post));
      }
      bytesRead += got.content.length;
      const sha1 = blobSha1(got.content);
      await fi.write(`blob\ndata ${got.content.length}\n`); await fi.write(got.content); await fi.write('\n');
      const lfs = got.content.subarray(0, LFS_POINTER_PREFIX.length).toString('latin1') === LFS_POINTER_PREFIX;
      ce = { ...keyOf(got.post), sha1, sha256: null, lfs, attrs: probe.get(f.abs) ?? { xattr: false, resourceFork: false, acl: false }, takenAt: ctx.now() };
      if (unstable) reasons.push('unstable'); else ctx.staged.set(f.rel, ce);
    }
    if (ce.lfs) reasons.push('lfs-pointer');
    if (ce.attrs.xattr) reasons.push('xattr');
    if (ce.attrs.resourceFork) reasons.push('resource-fork');
    if (ce.attrs.acl) reasons.push('acl');
    const mode = exec ? '100755' : '100644';
    if (ctx.prev) {
      const before = ctx.prev.paths.get(f.rel);
      const twin = prevLower.get(lower(f.rel));
      if (before === undefined && twin !== undefined && twin !== f.rel) reasons.push('case-only-rename');
      if (ctx.clonedPaths && before !== `${mode} ${ce.sha1}` && !ctx.clonedPaths.has(f.rel)) reasons.push('no-pre-edit-clone');
    }
    stored.push({ path: f.rel, mode, sha: ce.sha1 });
    if (reasons.length > 0) entries.push(entry(f.rel, 'partial', reasons, true, { size, ...extra }));
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  stored.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const partialStored = new Set(entries.filter((e) => e.stored).map((e) => e.path));
  const counts: CoverageCounts = {
    protected: stored.filter((s) => !partialStored.has(s.path)).length,
    excluded: entries.filter((e) => e.class === 'excluded').length,
    'excluded-but-tracked': entries.filter((e) => e.class === 'excluded-but-tracked').length,
    partial: entries.filter((e) => e.class === 'partial').length,
  };
  return { stored, entries, counts, bytesRead };
}

export function buildReport(id: string, worktree: string, at: number, scan: ScanResult): CoverageReportV1 {
  return { v: 1, snapshot: id, worktree, capturedAt: at, counts: scan.counts, entries: scan.entries, notes: [...STANDING_NOTES] };
}

export interface WriteResult { commit: string; tree: string; reportCommit: string }

/** Full capture write: one fast-import run creates refs/snap/<wt>/<id> and refs/snap-report/<wt>/<id>. */
export async function writeSnapshot(ctx: CaptureCtx, id: string, worktree: string, kind: string, at: number):
  Promise<{ write: WriteResult; scan: ScanResult; report: CoverageReportV1 }> {
  const fi = gitStream(['--git-dir', ctx.storeDir, 'fast-import', '--quiet', '--done'], { env: STORE_ENV, signal: ctx.signal });
  let scan: ScanResult;
  let report: CoverageReportV1;
  try {
    scan = await scanInto(ctx, fi);
    report = buildReport(id, worktree, at, scan);
    const sec = Math.floor(at / 1000);
    const msg = `aihub snapshot ${id}\n\ntrigger: ${kind}\nworktree: ${worktree}\n`;
    const ref = `refs/snap/${worktree}/${id}`;
    let cmd = `commit ${ref}\ncommitter aihub <aihub@localhost> ${sec} +0000\ndata ${Buffer.byteLength(msg)}\n${msg}deleteall\n`;
    await fi.write(cmd);
    for (const s of scan.stored) await fi.write(`M ${s.mode} ${s.sha} ${fastImportPath(s.path)}\n`);
    const rep = Buffer.from(JSON.stringify(report), 'utf8');
    const rmsg = `aihub snapshot report ${id}\n`;
    cmd = `\nblob\nmark :1\ndata ${rep.length}\n`;
    await fi.write(cmd); await fi.write(rep);
    await fi.write(`\ncommit refs/snap-report/${worktree}/${id}\ncommitter aihub <aihub@localhost> ${sec} +0000\ndata ${Buffer.byteLength(rmsg)}\n${rmsg}M 100644 :1 "report.json"\n\ndone\n`);
    await fi.end();
  } catch (e) { fi.kill(); throw e; }
  const [commit, tree, reportCommit] = storeGit(ctx.storeDir, ['rev-parse', `refs/snap/${worktree}/${id}`,
    `refs/snap/${worktree}/${id}^{tree}`, `refs/snap-report/${worktree}/${id}`]).toString('utf8').trim().split('\n');
  return { write: { commit, tree, reportCommit }, scan: scan!, report: report! };
}

/** Verify on write: the stored tree lists exactly the expected (mode, sha, path) triples. */
export function verifyTree(storeDir: string, commit: string, expected: ScanResult['stored']): boolean {
  const got = splitZ(storeGit(storeDir, ['ls-tree', '-r', '-z', '--full-tree', commit]));
  if (got.length !== expected.length) return false;
  const want = new Map(expected.map((s) => [s.path, `${s.mode} ${s.sha}`]));
  for (const line of got) {
    const tab = line.indexOf('\t');
    const [mode, , sha] = line.slice(0, tab).split(' ');
    if (want.get(line.slice(tab + 1)) !== `${mode} ${sha}`) return false;
  }
  return true;
}

/** path → "<mode> <sha>" of a stored snapshot commit. */
export function treeMap(storeDir: string, commit: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of splitZ(storeGit(storeDir, ['ls-tree', '-r', '-z', '--full-tree', commit]))) {
    const tab = line.indexOf('\t');
    const [mode, , sha] = line.slice(0, tab).split(' ');
    m.set(line.slice(tab + 1), `${mode} ${sha}`);
  }
  return m;
}
