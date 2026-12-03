// packages/cli/src/install/lab-render.ts — lab-only render mode (M14/M15 request M14-I8): per-run Claude `--settings` and
// `--mcp-config` FILES for a lab repo, the isolated pattern M0 used. It never reads or writes any user-level config: the
// output directory must resolve inside ~/Developer/aihub-lab (passwd home), outside any `.git`, with no symlink on the
// way. Hook groups and the MCP entry are exactly the user-level ones (entries.ts): byte-stable lines, only `--app` and
// `--event` on argv, no secret, canary, time or run id. Per-run values (log paths, AIHUB_HOME) belong in the launch
// environment or in the file location, never in a hook command. Rendering is deterministic: same inputs, same bytes.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, writeSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { HOOK_EVENTS, hookGroup, MCP_NAME, mcpServer, shQuote } from './entries.ts';
import { foldPath, InstallRefused, realHomeDir } from './install.ts';

export const LAB_ROOT = join(userInfo().homedir, 'Developer', 'aihub-lab');
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

let labRootForTests: string | null = null;
/** Test-only lab root. Gated by `NODE_TEST_CONTEXT` only — not a security boundary (review R-M12-M2); no CLI path calls it. */
export function setLabRootForTests(p: string | null): void {
  if (process.env.NODE_TEST_CONTEXT === undefined) throw new Error('setLabRootForTests is only available under node --test');
  labRootForTests = p;
}

/** The settings object: caller-supplied lab policy keys first (e.g. M0/M14 `permissions`, `sandbox`), then `hooks`. */
export function labClaudeSettings(hookBinary: string, labPolicy: Record<string, unknown> = {}): Record<string, unknown> {
  if ('hooks' in labPolicy) throw new InstallRefused('lab policy must not carry hooks: AI Hub renders them');
  const hooks = Object.fromEntries(HOOK_EVENTS.claude.map((e) => [e, [hookGroup(hookBinary, 'claude', e)]]));
  return { ...labPolicy, hooks };
}

export const labMcpConfig = (mcpBinary: string): Record<string, unknown> => ({ mcpServers: { [MCP_NAME]: mcpServer(mcpBinary, 'claude') } });

/** Resolves `out` (nearest existing ancestor via realpath.native, the rest created level by level with no links) and
 *  refuses anything outside the lab root, inside a `.git` or an app config dir, or not resolvable (fail closed).
 *  The lab root itself (fix round 2, R-M12-M1) must be a real directory (not a symlink) and — in production — must
 *  resolve to exactly `<passwd home>/Developer/aihub-lab`. */
function labOutDir(out: string): string {
  const rootPath = labRootForTests ?? LAB_ROOT;
  const rst = lstatSync(rootPath, { throwIfNoEntry: false });
  if (!rst) throw new InstallRefused('lab render: the lab root does not exist');
  if (rst.isSymbolicLink() || !rst.isDirectory()) throw new InstallRefused('lab render: the lab root must be a real directory, not a link');
  let lab: string;
  try { lab = realpathSync.native(rootPath); } catch { throw new InstallRefused('lab render: cannot resolve the lab root'); }
  const home = realHomeDir();                         // throws InstallRefused when the passwd home cannot be resolved
  if (labRootForTests === null && foldPath(lab) !== foldPath(join(home.path, 'Developer', 'aihub-lab'))) {
    throw new InstallRefused('lab render: the lab root resolves outside ~/Developer/aihub-lab');
  }
  const appDirs = ['.claude', '.codex', '.cursor'].map((d) => foldPath(join(home.path, d)));
  const inAppDir = (p: string): boolean => appDirs.some((a) => foldPath(p) === a || foldPath(p).startsWith(`${a}/`));
  if (inAppDir(lab)) throw new InstallRefused('lab render: the lab root is inside an app config directory');
  if (!isAbsolute(out)) throw new InstallRefused('--out must be an absolute path');
  if (out.split('/').some((p) => p === '.' || p === '..')) throw new InstallRefused('lab render: refusing . or .. in --out');
  let base = out;
  const rest: string[] = [];
  for (;;) {
    try { base = realpathSync.native(base); break; } catch {
      if (dirname(base) === base) throw new InstallRefused('lab render: cannot resolve --out');
      rest.unshift(basename(base)); base = dirname(base);
    }
  }
  const resolved = join(base, ...rest);
  if (inAppDir(resolved)) throw new InstallRefused('lab render: refusing an output inside ~/.claude, ~/.codex or ~/.cursor');
  const rel = relative(lab, resolved);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new InstallRefused(`lab render: ${out} is outside the lab root ${lab}`);
  const parts = rel.split(sep);
  if (parts.some((p) => p.toLowerCase() === '.git')) throw new InstallRefused('lab render: refusing a path inside .git');
  let cur = lab;
  for (const p of parts) {
    cur = join(cur, p);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new InstallRefused(`lab render: not a real directory: ${cur}`);
    if (!st) mkdirSync(cur, { mode: 0o700 });
  }
  return cur;
}

function writeLabFile(dir: string, name: string, text: string): string {
  const path = join(dir, name);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new InstallRefused(`lab render: not a regular file: ${path}`);
  const tmp = join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  return path;
}

export interface LabRender { settings: string; mcpConfig: string; settingsSha256: string; mcpConfigSha256: string; claudeArgs: string[]; shown: string }

/** Writes `<out>/claude-settings.json` and `<out>/claude-mcp.json`; returns the paths and the flags to pass (never runs claude). */
export function renderLabClaude(o: { out: string; hookBinary: string; mcpBinary: string; labPolicy?: Record<string, unknown> }): LabRender {
  if (!o.hookBinary.startsWith('/') || !o.mcpBinary.startsWith('/')) throw new InstallRefused('binary paths must be absolute');
  const dir = labOutDir(o.out);
  const s = `${JSON.stringify(labClaudeSettings(o.hookBinary, o.labPolicy ?? {}), null, 2)}\n`;
  const m = `${JSON.stringify(labMcpConfig(o.mcpBinary), null, 2)}\n`;
  const settings = writeLabFile(dir, 'claude-settings.json', s);
  const mcpConfig = writeLabFile(dir, 'claude-mcp.json', m);
  const claudeArgs = ['--settings', settings, '--setting-sources', 'project,local', '--strict-mcp-config', '--mcp-config', mcpConfig];
  return { settings, mcpConfig, settingsSha256: sha256(s), mcpConfigSha256: sha256(m), claudeArgs, shown: claudeArgs.map(shQuote).join(' ') };
}
