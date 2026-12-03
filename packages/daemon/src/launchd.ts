// packages/daemon/src/launchd.ts — launchd agent for aihubd (master plan 3.7) and the approval-gated install/uninstall
// logic behind `aihub daemon install|uninstall`. Without `approve` nothing is written and nothing is run: the caller gets
// the plan (dry run). launchctl is run ONLY when the target directory is the user's real ~/Library/LaunchAgents AND
// `approve` is set; tests pass a fake user home and a recording `exec`, so they never reach launchd. The real install
// is a Nilay-only STOP (2026-11-13: "do not install the real background daemon or modify launchd yet").
// Installed-copy architecture (Nilay 2026-11-13): install copies packages/{core,daemon}/src (`.ts` files only, without
// the vendored Companion tree) from the source checkout into <hub home>/app/<content hash>/ and the plist runs that
// copy, so moving, editing or cleaning up the checkout never changes or breaks the running daemon. The same sources
// give the same directory (idempotent). Nothing is ever deleted: uninstall moves the plist into <hub>/backups/launchd/
// and leaves installed copies in place. "Real domain" is decided on canonical, case-folded paths (fails closed).
import { createHash } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ulid } from '../../core/src/ids.ts';
import { canonicalPath } from './canonical.ts';
import { DAEMON_NODE_FLAGS } from './peercred.ts';

export const LAUNCHD_LABEL = 'local.aihub.aihubd';

export interface PlistInput { nodePath: string; mainPath: string; hubHome: string; label?: string }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderPlist(p: PlistInput): string {
  const logs = join(p.hubHome, 'logs');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(p.label ?? LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(p.nodePath)}</string>
${DAEMON_NODE_FLAGS.map((f) => `    <string>${esc(f)}</string>\n`).join('')}    <string>${esc(p.mainPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AIHUB_HOME</key><string>${esc(p.hubHome)}</string>
    <key>AIHUB_LAUNCHD</key><string>1</string>
  </dict>
  <key>WorkingDirectory</key><string>${esc(p.hubHome)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${esc(join(logs, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(join(logs, 'launchd.err.log'))}</string>
</dict>
</plist>
`;
}

export type Exec = (cmd: string, args: string[]) => { status: number | null; stderr: string };

export interface AgentOptions {
  userHome: string;            // the real user's home in production; a fake one in tests
  extraUserHomes?: string[];   // further homes whose Library/LaunchAgents is also the real domain (e.g. the account home when $HOME is faked)
  hubHome: string;
  launchAgentsDir?: string;    // default <userHome>/Library/LaunchAgents
  approve: boolean;
  uid: number;
  exec: Exec;
  nodePath: string;
  sourceRoot: string;          // the checkout containing packages/core/src and packages/daemon/src
  /** Process home vs account home (default os.homedir() / userInfo().homedir). A real-domain --approve is refused when
   *  they differ (a faked $HOME), review m3. Injectable for tests only. */
  homes?: { process: string; account: string };
}
export interface AgentResult { done: boolean; plistPath: string; appDir: string; actions: string[]; message: string }

const COPIED = ['packages/core/src', 'packages/daemon/src'];
const SKIP_DIR = 'vendor-companion';
/** The vendored Companion tree is skipped, except exactly the files the daemon imports (worktree/git.ts uses SafeGit's
 *  env/flags and the config gate) and their transitive imports. The launchd test walks main.ts's import graph. */
export const VENDOR_FILES = [
  'packages/core/src/vendor-companion/src/git/configGate.ts',
  'packages/core/src/vendor-companion/src/git/safeGit.ts',
  'packages/core/src/vendor-companion/src/jail/denyList.ts',
  'packages/core/src/vendor-companion/src/jail/fold.ts',
];
const MODULE_PKG = '{ "private": true, "type": "module" }\n';

/** The files an installed copy contains (relative paths, sorted) and its content-addressed directory. */
export function installedCopy(sourceRoot: string, hubHome: string): { files: string[]; appDir: string; mainPath: string } {
  const files: string[] = [];
  for (const base of COPIED) {
    for (const rel of readdirSync(join(sourceRoot, base), { recursive: true }) as string[]) {
      if (!rel.endsWith('.ts') || rel.split('/').includes(SKIP_DIR)) continue;
      files.push(join(base, rel));
    }
  }
  files.push(...VENDOR_FILES);
  files.sort();
  const h = createHash('sha256');
  for (const f of files) h.update(f).update('\0').update(readFileSync(join(sourceRoot, f))).update('\0');
  const appDir = join(hubHome, 'app', h.digest('hex').slice(0, 16));
  return { files, appDir, mainPath: join(appDir, 'packages', 'daemon', 'src', 'main.ts') };
}

/** Copy into a fresh staging dir, then rename it into place (a crash never leaves a half-written app dir). */
function materialise(sourceRoot: string, files: string[], appDir: string): void {
  const staging = join(dirname(appDir), `.staging-${ulid()}`);
  for (const f of files) {
    mkdirSync(dirname(join(staging, f)), { recursive: true });
    cpSync(join(sourceRoot, f), join(staging, f));
  }
  writeFileSync(join(staging, 'package.json'), MODULE_PKG);
  for (const pkg of ['core', 'daemon']) writeFileSync(join(staging, 'packages', pkg, 'package.json'), MODULE_PKG);
  renameSync(staging, appDir);
}

/** `realDomain` is true when the target is `<home>/Library/LaunchAgents` of ANY user home. If any path cannot be
 *  canonicalised the domain is undetermined: callers refuse (no write, no exec) instead of guessing either way. */
/*  Review m3: `overlap` names a home's Library/LaunchAgents that the target is a parent or child of without being equal
 *  to it (e.g. ~/Library, ~/Library/LaunchAgents/x); an approved run is refused for it. `homeMismatch` is set when the
 *  process home and the account home differ (faked $HOME); an approved real-domain run is refused for it. */
const isUnder = (p: string, root: string) => p.startsWith(root.endsWith('/') ? root : `${root}/`);
const target = (o: { userHome: string; extraUserHomes?: string[]; launchAgentsDir?: string; homes?: { process: string; account: string } }) => {
  const homes = [o.userHome, ...(o.extraUserHomes ?? [])];
  const real = join(o.userHome, 'Library', 'LaunchAgents');
  const dir = o.launchAgentsDir ?? real;
  let realDomain = false;
  let determined = true;
  let overlap: string | null = null;
  let homeMismatch: string | null = null;
  try {
    const d = canonicalPath(dir).toLowerCase();
    for (const h of homes) {
      const la = canonicalPath(join(h, 'Library', 'LaunchAgents')).toLowerCase();
      if (la === d) realDomain = true;
      else if (isUnder(d, la) || isUnder(la, d)) overlap ??= join(h, 'Library', 'LaunchAgents');
    }
    const hs = o.homes ?? { process: homedir(), account: userInfo().homedir };
    if (canonicalPath(hs.process).toLowerCase() !== canonicalPath(hs.account).toLowerCase()) {
      homeMismatch = `home ${hs.process} differs from the account home ${hs.account}`;
    }
  } catch { determined = false; }
  return { dir, plistPath: join(dir, `${LAUNCHD_LABEL}.plist`), realDomain, determined, overlap, homeMismatch };
};
const undeterminedMessage = (dir: string) => `cannot determine whether ${dir} is ~/Library/LaunchAgents; refused`;
/** Why an approved run must be refused (review m3), or null. */
const approvedRefusal = (t: ReturnType<typeof target>): string | null => {
  if (t.overlap) return `${t.dir} overlaps ${t.overlap} without being equal to it; refused`;
  if (t.realDomain && t.homeMismatch) return `${t.homeMismatch}; refused for the real LaunchAgents domain`;
  return null;
};

export function installAgent(o: AgentOptions): AgentResult {
  const t = target(o);
  const { dir, plistPath, realDomain, determined } = t;
  const { files, appDir, mainPath } = installedCopy(o.sourceRoot, o.hubHome);
  const plist = renderPlist({ nodePath: o.nodePath, mainPath, hubHome: o.hubHome });
  const actions = [`copy ${files.length} files from ${o.sourceRoot} -> ${appDir}`, `write ${plistPath}`];
  if (realDomain) actions.push(`launchctl bootstrap gui/${o.uid} ${plistPath}`);
  if (!determined) actions.push(`undetermined: ${dir} could not be resolved; an approved run would be refused`);
  const res = (done: boolean, message: string): AgentResult => ({ done, plistPath, appDir, actions, message });
  if (!o.approve) return res(false, 'dry run: nothing written; re-run with --approve after review');
  if (!determined) return res(false, undeterminedMessage(dir));
  const refusal = approvedRefusal(t);
  if (refusal) return res(false, refusal);
  // Check for a conflicting plist BEFORE copying anything, so a refused install leaves no unused app dir behind.
  const existing = existsSync(plistPath);
  if (existing && readFileSync(plistPath, 'utf8') !== plist) {
    return res(false, `refused: ${plistPath} exists with different content; run uninstall first`);
  }
  mkdirSync(join(o.hubHome, 'logs'), { recursive: true, mode: 0o700 });   // the plist's StandardOut/ErrPath directory
  if (!existsSync(appDir)) {
    mkdirSync(dirname(appDir), { recursive: true, mode: 0o700 });
    materialise(o.sourceRoot, files, appDir);
  }
  if (existing) {
    if (realDomain && o.exec('launchctl', ['print', `gui/${o.uid}/${LAUNCHD_LABEL}`]).status === 0) {
      return res(true, 'already installed and loaded');
    }
  } else {
    mkdirSync(dir, { recursive: true });
    writeFileSync(plistPath, plist, { mode: 0o644 });
  }
  if (realDomain) {
    const r = o.exec('launchctl', ['bootstrap', `gui/${o.uid}`, plistPath]);
    if (r.status !== 0) return res(false, `launchctl bootstrap failed (${r.status}): ${r.stderr.trim()}`);
  }
  return res(true, realDomain ? 'installed and loaded' : 'plist written (not loaded: not the real LaunchAgents dir)');
}

export function uninstallAgent(o: Omit<AgentOptions, 'sourceRoot' | 'nodePath'>): Omit<AgentResult, 'appDir'> {
  const t = target(o);
  const { dir, plistPath, realDomain, determined } = t;
  const backupDir = join(o.hubHome, 'backups', 'launchd');
  const backup = join(backupDir, `${LAUNCHD_LABEL}.${ulid()}.plist`);
  const actions: string[] = [];
  if (realDomain) actions.push(`launchctl bootout gui/${o.uid}/${LAUNCHD_LABEL}`);
  actions.push(`move ${plistPath} -> ${backup}`);
  if (!determined) {
    return { done: false, plistPath, actions: [...actions, `undetermined: ${dir} could not be resolved; an approved run would be refused`], message: o.approve ? undeterminedMessage(dir) : 'dry run: nothing changed; domain undetermined, an approved run would be refused' };
  }
  const refusal = o.approve ? approvedRefusal(t) : null;
  if (refusal) return { done: false, plistPath, actions, message: refusal };
  if (!existsSync(plistPath)) return { done: true, plistPath, actions: [], message: 'not installed: nothing to do' };
  if (!o.approve) return { done: false, plistPath, actions, message: 'dry run: nothing changed; re-run with --approve after review' };
  if (realDomain) o.exec('launchctl', ['bootout', `gui/${o.uid}/${LAUNCHD_LABEL}`]);   // "not loaded" is fine: the move still happens
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  renameSync(plistPath, backup);
  return { done: true, plistPath, actions, message: `uninstalled; plist kept at ${backup}; installed copies under ${join(o.hubHome, 'app')} are left in place` };
}
