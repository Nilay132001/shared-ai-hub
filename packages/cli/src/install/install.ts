// packages/cli/src/install/install.ts — 12.1 inventory, 12.3 backup / apply / verify / uninstall / restore over a HOME
// given explicitly. The real home is refused unless `allowRealHome` is set (only the CLI's `--real-home`, a Nilay
// STOP). "Is this the real home?" compares IDENTITY (device + inode of the resolved directory, plus a case- and
// firmlink-folded realpath), never spellings, and fails closed when a path cannot be resolved (fix round 1, M12-C1).
// Symlinks anywhere from the home to a target are refused. Files are handled as bytes: non-UTF-8 files are refused and
// backups are the exact bytes read (M12-I3). Output lists names, counts and hashes, never values.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ulid } from '../../../core/src/ids.ts';
import { hubHome as m2HubHome } from '../../../core/src/paths.ts';
import { canonical, parseJson, type JNode } from './json-span.ts';
import { BLOCK_START, scanToml } from './toml-block.ts';
import { claudeMcpCommand, MCP_NAME, targetPath, TARGETS, type TargetId } from './entries.ts';
import { planInstall, planUninstall, WRITE_TARGETS, type EntryOutcome, type FilePlan, type ManifestEntry } from './merge.ts';

const sha256 = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');
const MAX_BYTES = 1 << 20;

/** Production context. There is no way to name the "real home" here: it is always the passwd home directory. */
export interface Ctx { home: string; hubHome: string; allowRealHome?: boolean }

export class InstallRefused extends Error { constructor(m: string) { super(m); this.name = 'InstallRefused'; } }

// ---- guards ----------------------------------------------------------------------------------------------------------

let realHomeForTests: string | null = null;
/** Test-only stand-in for the passwd home. Gated by `NODE_TEST_CONTEXT` only, which any process can set: it is NOT a
 *  security boundary (review R-M12-M2); the protection is that no CLI or production path calls it. */
export function setRealHomeForTests(p: string | null): void {
  if (process.env.NODE_TEST_CONTEXT === undefined) throw new Error('setRealHomeForTests is only available under node --test');
  realHomeForTests = p;
}

export interface Canon { path: string; dev: number; ino: number }

/** realpath.native + stat of an existing directory; any failure refuses (fail closed). */
export function canonDir(p: string, what: string): Canon {
  if (!isAbsolute(p)) throw new InstallRefused(`${what} must be an absolute path`);
  try {
    const path = realpathSync.native(p);
    const st = statSync(path);
    if (!st.isDirectory()) throw new Error('not a directory');
    return { path, dev: st.dev, ino: st.ino };
  } catch { throw new InstallRefused(`cannot resolve ${what} (${p}); refusing`); }
}

/** Case-folded, NFC, firmlink-stripped spelling: equal for every spelling of one APFS directory. */
export const foldPath = (p: string): string => p.normalize('NFC').replace(/^\/System\/Volumes\/Data(?=\/)/i, '').toLowerCase();

export const sameDir = (a: Canon, b: Canon): boolean => (a.dev === b.dev && a.ino === b.ino) || foldPath(a.path) === foldPath(b.path);

function realHome(): Canon { return canonDir(realHomeForTests ?? userInfo().homedir, 'the real home'); }
/** The passwd home, canonical (fail closed); used by the lab render guard too. */
export const realHomeDir = (): Canon => realHome();

export function assertHomeAllowed(ctx: Ctx): string {
  if (!isAbsolute(ctx.hubHome)) throw new InstallRefused('hub home must be an absolute path');
  const home = canonDir(ctx.home, 'home');
  const isReal = sameDir(home, realHome());
  if (isReal && ctx.allowRealHome !== true) throw new InstallRefused('refusing the real home without --real-home (Nilay STOP)');
  if (!isReal && ctx.allowRealHome === true) throw new InstallRefused('--real-home given for a home that is not the real home');
  assertHubHomeOutsideAppDirs(home, ctx.hubHome);
  return home.path;
}

/** M12-M2: the hub home (backups, manifest) must not live inside an app's config directory. */
function assertHubHomeOutsideAppDirs(home: Canon, hub: string): void {
  let probe = hub;
  const rest: string[] = [];
  for (;;) {                                    // nearest existing ancestor, resolved; the rest appended
    try { probe = join(realpathSync.native(probe), ...rest); break; } catch {
      if (dirname(probe) === probe) throw new InstallRefused('cannot resolve the hub home; refusing');
      rest.unshift(probe.slice(dirname(probe).length + 1)); probe = dirname(probe);
    }
  }
  for (const d of ['.claude', '.codex', '.cursor']) {
    const appDir = foldPath(join(home.path, d));
    const h = foldPath(probe);
    if (h === appDir || h.startsWith(appDir + '/')) throw new InstallRefused(`hub home inside ${d}: refusing`);
  }
}

/** Warning (not a refusal) when the hub home differs from what the M2 hook resolves at run time. */
export function hubHomeWarnings(hub: string, env: Record<string, string | undefined> = process.env): string[] {
  let m2: string;
  try { m2 = m2HubHome(env); } catch { return ['AIHUB_HOME is set but not absolute: the hook will run with state off']; }
  return foldPath(hub) === foldPath(m2) ? [] : [`--hub-home differs from the hub home the hook resolves (${m2})`];
}

/** Every component from `home` to `path` must be a real directory / regular file (no symlink escapes). */
function assertNoLinks(home: string, path: string): 'missing' | 'file' {
  const rel = relative(home, path);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new InstallRefused(`target outside home: ${path}`);
  let cur = home;
  const parts = rel.split(sep);
  for (let k = 0; k < parts.length; k++) {
    cur = join(cur, parts[k]);
    let st;
    try { st = lstatSync(cur); } catch { return 'missing'; }
    if (st.isSymbolicLink()) throw new InstallRefused(`symbolic link refused: ${cur}`);
    const last = k === parts.length - 1;
    if (last ? !st.isFile() : !st.isDirectory()) throw new InstallRefused(`not a ${last ? 'regular file' : 'directory'}: ${cur}`);
    if (last && st.nlink !== 1) throw new InstallRefused(`hard link refused (nlink ${st.nlink}): ${cur}`);   // M12R-I2
  }
  return 'file';
}

interface Read { path: string; bytes: Buffer | null; text: string | null; mode: number | null }

/** Reads a regular file as bytes (O_NOFOLLOW, fstat on the open fd); refuses > 1 MiB and non-UTF-8 content. */
function readBytes(path: string): { bytes: Buffer; text: string; mode: number } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new InstallRefused(`not a regular file: ${path}`);
    if (st.nlink !== 1) throw new InstallRefused(`hard link refused (nlink ${st.nlink}): ${path}`);   // M12R-I2
    if (st.size > MAX_BYTES) throw new InstallRefused(`${path} is larger than 1 MiB`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) { const n = readSync(fd, buf, off, st.size - off, off); if (n === 0) break; off += n; }
    const bytes = buf.subarray(0, off);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw new InstallRefused(`${path} is not valid UTF-8: left untouched`);
    return { bytes, text, mode: st.mode & 0o777 };
  } finally { closeSync(fd); }
}

function readTarget(home: string, t: TargetId): Read {
  const path = targetPath(home, t);
  if (assertNoLinks(home, path) === 'missing') return { path, bytes: null, text: null, mode: null };
  return { path, ...readBytes(path) };
}

/** Temp file in the same directory + rename. On failure the temp path is reported (never deleted: common rule 2). */
function atomicWrite(path: string, data: string | Buffer, mode: number): void {
  const tmp = `${path}.aihub-${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try { writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
  } catch (e) {
    if (e instanceof InstallRefused) throw e;
    throw new InstallRefused(`write of ${path} failed (${(e as NodeJS.ErrnoException).code ?? 'error'}); a temp file may remain at ${tmp}`);
  }
}

// ---- 12.1 inventory (read-only) --------------------------------------------------------------------------------------

export interface InventoryItem {
  target: TargetId; path: string; state: 'missing' | 'file'; bytes: number | null; sha256: string | null;
  parse: 'ok' | 'error' | null; error: string | null;
  hookEvents: Record<string, number>; mcpServers: string[]; tables: string[];
  /** AI Hub entries found by identity (aihub-hook path, MCP name aihub, TOML markers) — report only (M12-M6). */
  aihubEntries: number;
}

const names = (n: JNode | undefined): string[] => (n?.kind === 'object' ? n.members.map((m) => m.key) : []);

export function inventory(ctx: Ctx): InventoryItem[] {
  const home = assertHomeAllowed(ctx);
  return (Object.keys(TARGETS) as TargetId[]).map((target) => {
    const item: InventoryItem = { target, path: targetPath(home, target), state: 'missing', bytes: null, sha256: null,
      parse: null, error: null, hookEvents: {}, mcpServers: [], tables: [], aihubEntries: 0 };
    let r: Read;
    try { r = readTarget(home, target); } catch (e) {
      if (!(e instanceof InstallRefused) || !/UTF-8|larger/.test(e.message)) throw e;
      item.state = 'file'; item.parse = 'error'; item.error = e.message; return item;
    }
    if (r.text === null) return item;
    item.state = 'file'; item.bytes = r.bytes!.length; item.sha256 = sha256(r.bytes!);
    try {
      if (TARGETS[target].format === 'json') {
        const root = parseJson(r.text);
        const hooks = root.kind === 'object' ? root.members.find((m) => m.key === 'hooks')?.value : undefined;
        if (hooks?.kind === 'object') for (const m of hooks.members) {
          item.hookEvents[m.key] = m.value.kind === 'array' ? m.value.items.length : -1;
          if (m.value.kind === 'array') item.aihubEntries += m.value.items.filter((x) => canonical(r.text!, x).includes('/aihub-hook')).length;
        }
        item.mcpServers = names(root.kind === 'object' ? root.members.find((m) => m.key === 'mcpServers')?.value : undefined);
        item.aihubEntries += item.mcpServers.filter((n) => n === MCP_NAME).length;
      } else {
        const s = scanToml(r.text);
        item.tables = s.headers.map((h) => (h.array ? `[[${h.path.join('.')}]]` : h.path.join('.')));
        item.mcpServers = [...new Set([...s.headers.map((h) => h.path), ...s.keys.map((k) => k.path)]
          .filter((p) => p[0] === 'mcp_servers' && p.length >= 2).map((p) => p[1]))];
        item.aihubEntries = s.startMarkers.length + (item.mcpServers.includes(MCP_NAME) ? 1 : 0);
      }
      item.parse = 'ok';
    } catch (e) { item.parse = 'error'; item.error = (e as Error).message; }
    return item;
  });
}

// ---- manifest ------------------------------------------------------------------------------------------------------

export interface ManifestFile {
  target: TargetId; path: string; format: 'json' | 'toml'; existedBefore: boolean; mode: number;
  preSha256: string | null; postSha256: string; backup: string | null; entries: ManifestEntry[];
}
export interface ManifestV1 {
  v: 1; installId: string; state: 'applying' | 'installed' | 'partial' | 'uninstalled'; installedAt: number;
  home: string; hookBinary: string; mcpBinary: string; files: ManifestFile[];
  external: { kind: 'claude-mcp-user-scope'; command: string; status: 'pending-nilay' }[];
  codexTrust: 'pending-nilay-review';
}

export const installPaths = (hubHome: string) => ({
  manifest: join(hubHome, 'install', 'manifest.json'),
  history: join(hubHome, 'install', 'history'),
  backups: join(hubHome, 'backups', 'install'),
});

function writeManifest(hubHome: string, m: ManifestV1): void {
  const p = installPaths(hubHome).manifest;
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  atomicWrite(p, `${JSON.stringify(m, null, 2)}\n`, 0o600);
}

export function readManifest(hubHome: string): ManifestV1 | null {
  let text: string;
  try { text = readFileSync(installPaths(hubHome).manifest, 'utf8'); } catch { return null; }
  const m = JSON.parse(text) as ManifestV1;
  if (m.v !== 1) throw new InstallRefused(`unknown manifest version ${String(m.v)}`);
  return m;
}

/** M12-I2: the manifest must describe THIS home (same directory identity, same target paths). */
function manifestFor(ctx: Ctx, home: string): ManifestV1 {
  const m = readManifest(ctx.hubHome);
  if (m === null) throw new InstallRefused('nothing installed (no manifest)');
  if (!sameDir(canonDir(m.home, 'the manifest home'), canonDir(home, 'home'))) {
    throw new InstallRefused('the manifest in this hub home belongs to another home: refusing');
  }
  for (const f of m.files) {
    if (f.path !== targetPath(m.home, f.target)) throw new InstallRefused(`manifest path for ${f.target} is not that target: refusing`);
  }
  return m;
}

// ---- 12.2 dry run → 12.3 apply ---------------------------------------------------------------------------------------

export interface DryRun { ok: boolean; token: string | null; files: FilePlan[]; refusals: string[]; warnings: string[] }

export function dryRun(ctx: Ctx, hookBinary: string, mcpBinary: string): DryRun {
  const home = assertHomeAllowed(ctx);
  const warnings = hubHomeWarnings(ctx.hubHome);
  const refusals: string[] = [];
  if (readManifest(ctx.hubHome) !== null) refusals.push('already installed (a manifest exists): run uninstall first');
  const files: Partial<Record<TargetId, string | null>> = {};
  for (const t of WRITE_TARGETS) {
    try {
      const r = readTarget(home, t);
      try { lstatSync(dirname(r.path)); } catch { refusals.push(`${t}: config directory missing (app not set up?)`); }
      files[t] = r.text;
    } catch (e) { refusals.push(`${t}: ${(e as Error).message}`); }
  }
  if (refusals.length > 0) return { ok: false, token: null, files: [], refusals, warnings };
  const p = planInstall({ hookBinary, mcpBinary, files });
  if (!p.ok) return { ok: false, token: null, files: [], refusals: p.conflicts.map((c) => `${c.target}: ${c.reason}`), warnings };
  const token = sha256(p.files.map((f) => `${f.target}\0${f.before === null ? '-' : sha256(f.before)}\0${sha256(f.after)}`).join('\n')).slice(0, 16);
  return { ok: true, token, files: p.files, refusals: [], warnings };
}

export interface ApplyResult { installId: string; written: TargetId[]; nextSteps: string[]; warnings: string[] }

export function apply(ctx: Ctx, hookBinary: string, mcpBinary: string, token: string, now = Date.now()): ApplyResult {
  const d = dryRun(ctx, hookBinary, mcpBinary);
  if (!d.ok) throw new InstallRefused(d.refusals.join('; '));
  if (d.token !== token) throw new InstallRefused('plan token mismatch: the files changed since the dry run, or it was not shown');
  const home = assertHomeAllowed(ctx);
  const installId = ulid(now);
  const bdir = join(installPaths(ctx.hubHome).backups, installId);
  mkdirSync(bdir, { recursive: true, mode: 0o700 });
  const manifest: ManifestV1 = {
    v: 1, installId, state: 'applying', installedAt: now, home, hookBinary, mcpBinary, files: [],
    external: [{ kind: 'claude-mcp-user-scope', command: claudeMcpCommand(mcpBinary), status: 'pending-nilay' }],
    codexTrust: 'pending-nilay-review',
  };
  for (const f of d.files) {
    const cur = readTarget(home, f.target);
    let backup: string | null = null;
    if (cur.bytes !== null) { backup = join(bdir, f.target); atomicWrite(backup, cur.bytes, 0o600); }   // exact bytes
    manifest.files.push({ target: f.target, path: cur.path, format: f.format, existedBefore: f.before !== null,
      mode: cur.mode ?? 0o600, preSha256: f.before === null ? null : sha256(f.before), postSha256: sha256(f.after), backup, entries: f.entries });
  }
  writeManifest(ctx.hubHome, manifest);              // before any app file changes: uninstall can always find entries
  const written: TargetId[] = [];
  try {
    for (const f of d.files) {
      const cur = readTarget(home, f.target);         // TOCTOU: unchanged since the plan?
      if ((cur.bytes === null ? null : sha256(cur.bytes)) !== (f.before === null ? null : sha256(f.before))) {
        throw new InstallRefused(`${f.target} changed during apply`);
      }
      atomicWrite(cur.path, f.after, cur.mode ?? 0o600);
      written.push(f.target);
    }
    manifest.state = 'installed';
  } catch (e) {
    manifest.state = 'partial';
    writeManifest(ctx.hubHome, manifest);
    throw e;
  }
  writeManifest(ctx.hubHome, manifest);
  const v = verify(ctx);
  if (!v.ok) throw new InstallRefused(`post-install verify failed: ${v.problems.join('; ')}`);
  return { installId, written, warnings: d.warnings, nextSteps: [
    'Codex: open Codex and review/trust the AI Hub hooks with /hooks (Nilay only; the installer never writes trust).',
    `Claude MCP (Nilay step; ~/.claude.json is never written by the hub): ${claudeMcpCommand(mcpBinary)}`,
  ] };
}

export function verify(ctx: Ctx): { ok: boolean; problems: string[] } {
  const home = assertHomeAllowed(ctx);
  const m = manifestFor(ctx, home);
  const problems: string[] = [];
  for (const f of m.files) {
    const cur = readTarget(home, f.target);
    if (cur.text === null) { problems.push(`${f.target}: missing`); continue; }
    try { if (f.format === 'json') parseJson(cur.text); else scanToml(cur.text); } catch (e) { problems.push(`${f.target}: ${(e as Error).message}`); }
    if (f.format === 'toml' && !cur.text.split('\n').some((l) => l.trim() === BLOCK_START)) problems.push(`${f.target}: AI Hub block markers not found`);
    if (sha256(cur.bytes!) !== f.postSha256) problems.push(`${f.target}: changed since install (informational)`);
  }
  return { ok: problems.every((p) => p.endsWith('(informational)')), problems };
}

// ---- 12.3 uninstall and restore --------------------------------------------------------------------------------------

export interface UninstallReport { files: { target: TargetId; changed: boolean; outcomes: EntryOutcome[] }[] }
const DONE = new Set(['removed', 'removed-displaced', 'absent']);

export function uninstall(ctx: Ctx, now = Date.now()): UninstallReport {
  const home = assertHomeAllowed(ctx);
  const m = manifestFor(ctx, home);
  const bdir = join(ctx.hubHome, 'backups', 'uninstall', ulid(now));
  const report: UninstallReport = { files: [] };
  for (const f of m.files) {
    const cur = readTarget(home, f.target);
    if (cur.text === null) { report.files.push({ target: f.target, changed: false, outcomes: f.entries.map((entry) => ({ entry, status: 'absent', detail: 'file missing' })) }); continue; }
    const r = planUninstall(f.format, cur.text, f.entries);
    let changed = r.after !== cur.text;
    if (changed) {
      mkdirSync(bdir, { recursive: true, mode: 0o700 });
      atomicWrite(join(bdir, f.target), cur.bytes!, 0o600);
      const again = readTarget(home, f.target);       // M12-M3: unchanged since we read it?
      if (again.bytes === null || !again.bytes.equals(cur.bytes!)) {
        report.files.push({ target: f.target, changed: false, outcomes: f.entries.map((entry) => ({ entry, status: 'modified', detail: 'file changed during uninstall; left as is' })) });
        continue;
      }
      atomicWrite(cur.path, r.after, cur.mode ?? 0o600);
    }
    report.files.push({ target: f.target, changed, outcomes: r.outcomes });
  }
  const left = report.files.some((f) => f.outcomes.some((o) => !DONE.has(o.status)));
  if (!left) {
    const p = installPaths(ctx.hubHome);
    mkdirSync(p.history, { recursive: true, mode: 0o700 });
    writeManifest(ctx.hubHome, { ...m, state: 'uninstalled' });
    renameSync(p.manifest, join(p.history, `${m.installId}.json`));   // moved, never deleted
  }
  return report;
}

export interface RestoreItem {
  target: TargetId; backup: string | null; currentSha256: string | null; backupSha256: string | null;
  /** 'restore' = would write the backup; 'not-restored' = the install created this file (no backup): left with AI Hub entries */
  action: 'restore' | 'not-restored'; laterChanges: string[];
}
export interface RestorePreview { token: string; items: RestoreItem[] }

/** What restoring the install backups would discard, bound to a token like `plan` → `apply` (M12-M4). */
export function restorePreview(ctx: Ctx): RestorePreview {
  const home = assertHomeAllowed(ctx);
  const m = manifestFor(ctx, home);
  const items = m.files.map((f): RestoreItem => {
    const curR = readTarget(home, f.target);
    if (f.backup === null) {
      return { target: f.target, backup: null, currentSha256: curR.bytes === null ? null : sha256(curR.bytes), backupSha256: null,
        action: 'not-restored', laterChanges: ['created by install: not restored; AI Hub entries stay until uninstall'] };
    }
    const bak = readBytes(f.backup);
    if (sha256(bak.bytes) !== f.preSha256) throw new InstallRefused(`backup for ${f.target} does not match the recorded pre-install hash: refusing`);
    const cur = curR.text;
    const keysOf = (t: string | null): Map<string, string> => {
      const out = new Map<string, string>();
      if (t === null) return out;
      if (f.format === 'toml') { for (const line of t.split('\n')) out.set(`line:${sha256(line).slice(0, 8)}`, line); return out; }
      const root = parseJson(t);
      if (root.kind !== 'object') return out;
      for (const mm of root.members) {
        if (mm.key === 'hooks' && mm.value.kind === 'object') for (const e of mm.value.members) out.set(`/hooks/${e.key}`, t.slice(e.value.start, e.value.end));
        else out.set(`/${mm.key}`, t.slice(mm.value.start, mm.value.end));
      }
      return out;
    };
    let a: Map<string, string>;
    let currentUnparseable = false;
    try { a = keysOf(cur); } catch { a = new Map(); currentUnparseable = true; }   // a corrupt current file must not block restore
    const b = keysOf(bak.text);
    const laterChanges = currentUnparseable
      ? ['current file is unparseable: its entire content is discarded by the restore']
      : f.format === 'toml'
      ? [`${[...a.keys()].filter((k) => !b.has(k)).length} line(s) present now and not in the backup`]
      : [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).sort();
    return { target: f.target, backup: f.backup, currentSha256: curR.bytes === null ? null : sha256(curR.bytes),
      backupSha256: sha256(bak.bytes), action: 'restore', laterChanges };
  });
  const token = sha256(items.map((i) => `${i.target}\0${i.currentSha256 ?? '-'}\0${i.backupSha256 ?? '-'}`).join('\n')).slice(0, 16);
  return { token, items };
}

export function restoreFromBackup(ctx: Ctx, opts: { discardLaterChanges: boolean; token: string }): RestorePreview {
  if (!opts.discardLaterChanges) throw new InstallRefused('restore-from-backup needs --discard-later-changes; see the preview of what it discards');
  const preview = restorePreview(ctx);
  if (preview.token !== opts.token) throw new InstallRefused('restore token mismatch: show the preview first (files changed since?)');
  const home = assertHomeAllowed(ctx);
  const m = manifestFor(ctx, home);
  const keep = join(ctx.hubHome, 'backups', 'restore', ulid());
  for (const f of m.files) {
    if (f.backup === null) continue;                    // created by install: reported as not-restored
    const bak = readBytes(f.backup);
    if (sha256(bak.bytes) !== f.preSha256) throw new InstallRefused(`backup for ${f.target} changed: refusing`);
    const cur = readTarget(home, f.target);
    if (cur.bytes !== null) { mkdirSync(keep, { recursive: true, mode: 0o700 }); atomicWrite(join(keep, f.target), cur.bytes, 0o600); }
    atomicWrite(cur.path, bak.bytes, cur.mode ?? f.mode);
  }
  return preview;
}
