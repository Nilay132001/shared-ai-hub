// packages/core/src/security/approval.ts — the in-process human check (m5-policy.md §7.3), the positive-evidence rule of
// M10's `user` identity (m10-functions.md v3 §1 rule 3), with processes identified by canonical executable path and root
// ownership, never by name (review R-I3). It is a PRE-CHECK only: the gate and releases also need the installed helper
// through `sudo`, because a same-uid process can still drive a real terminal (open -a Terminal + synthetic keystrokes
// where Accessibility is granted) or scrub its environment. Best effort (spec §11); the env markers and the terminal
// paths are assumptions until M14 measures them.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { App } from '../types.ts';
import type { AppAttestation } from './app-attestation.ts';
import { takeAppAttestation } from './app-attestation.ts';
import type { Result } from './common.ts';
import { err, ok } from './common.ts';

export interface ApprovalContext {
  surface: 'cli' | 'app' | 'mcp';
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  env: Record<string, string | undefined>;
  /** Canonical executable paths from the parent upwards, as `processAncestors()` returns them (ending with /sbin/launchd). */
  ancestors: string[];
  prompt(question: string): string | null;          // one line typed on the controlling terminal (/dev/tty), or null
  /** surface 'app' only: the verifier-minted attestation (app-attestation.ts), never a caller-supplied flag (R3-I2). */
  appAttestation?: AppAttestation;
}

/** Environment variables that agent shells set (names assumed; M14 measures them). */
export const AGENT_ENV: Readonly<Record<string, App>> = Object.freeze({
  CLAUDECODE: 'claude', CLAUDE_CODE_ENTRYPOINT: 'claude', CURSOR_AGENT: 'cursor', CURSOR_TRACE_ID: 'cursor',
});
const AGENT_ENV_PREFIXES: ReadonlyArray<[string, App]> = [['CODEX_', 'codex']];
const AGENT_PROCS: ReadonlyArray<[RegExp, App]> = [
  [/^claude$/i, 'claude'], [/^codex$/i, 'codex'], [/^cursor-agent$/i, 'cursor'], [/^cursor$/i, 'cursor'],
  [/^Cursor Helper/i, 'cursor'], [/(^|\/)claude-code\b/i, 'claude'], [/(^|\/)codex-[a-z0-9-]+$/i, 'codex'],
];
/** Shells that may stand between the CLI and the terminal emulator, by CANONICAL executable path (review R-I3: a name
 *  can be faked with a symlink; a path under a user-writable directory can be replaced). tmux is not here: its server
 *  is re-parented to launchd. Homebrew shells live in a user-writable prefix and are refused. */
export const SHELL_PATHS: readonly string[] = Object.freeze(['/bin/zsh', '/bin/bash', '/bin/sh', '/bin/dash', '/bin/ksh',
  '/bin/tcsh', '/bin/csh', '/usr/bin/login']);
/** Terminal emulators by canonical executable path (assumed; M14 measures). Only accepted when the binary and every
 *  directory above it are root-owned and not group/other-writable — so a drag-installed third-party terminal owned by
 *  the user is refused (use Terminal.app, or install the terminal root-owned). */
export const TERMINAL_PATHS: readonly string[] = Object.freeze([
  '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', '/Applications/iTerm.app/Contents/MacOS/iTerm2',
  '/Applications/Ghostty.app/Contents/MacOS/ghostty', '/Applications/WezTerm.app/Contents/MacOS/wezterm-gui',
  '/Applications/kitty.app/Contents/MacOS/kitty', '/Applications/Alacritty.app/Contents/MacOS/alacritty']);

const base = (p: string) => p.slice(p.lastIndexOf('/') + 1).replace(/^-/, '');   // login shells show as `-zsh`

/** Names an agent app from env names or ancestor names; `null` when none is recognised (that is NOT proof of a human). */
export function detectAgentContext(env: Record<string, string | undefined>, ancestors: readonly string[]):
  { agent: App | null; why: string | null } {
  for (const [name, app] of Object.entries(AGENT_ENV)) if (env[name] !== undefined && env[name] !== '') return { agent: app, why: `env ${name}` };
  for (const k of Object.keys(env)) {
    for (const [prefix, app] of AGENT_ENV_PREFIXES) if (k.startsWith(prefix) && env[k] !== undefined) return { agent: app, why: `env ${prefix}*` };
  }
  for (const p of ancestors) {
    const b = base(p);
    for (const [re, app] of AGENT_PROCS) if (re.test(b) || re.test(p)) return { agent: app, why: `ancestor ${b}` };
  }
  return { agent: null, why: null };
}

export type AncestryVerdict = { ok: true; terminal: string }
  | { ok: false; why: 'no-terminal' | 'non-shell-ancestor' | 'untrusted-terminal'; at: string | null };

/** Root-owned, not group/other-writable, regular file, in a root-owned chain. */
export function rootOwnedBinary(path: string): boolean {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
    for (let d = dirname(path); ; d = dirname(d)) {
      const ds = lstatSync(d);
      if (!ds.isDirectory() || ds.uid !== 0 || (ds.mode & 0o022) !== 0) return false;
      if (d === '/') return true;
    }
  } catch {
    return false;
  }
}

const canonicalExe = (p: string): string | null => {
  if (!p.startsWith('/')) return null;
  try { return realpathSync.native(p); } catch { return null; }
};

/** Positive evidence by canonical path: every ancestor up to an allow-listed terminal emulator is an allow-listed shell,
 *  and the terminal binary is root-owned. A name-only entry (`-zsh`), launchd, `<unknown>`, a symlink to something else,
 *  a copy of a shell in a user directory, or any other process (expect, script, tmux, node …) is refused. */
export function terminalAncestry(ancestors: readonly string[], isRootOwned: (p: string) => boolean = rootOwnedBinary): AncestryVerdict {
  for (const p of ancestors) {
    const c = canonicalExe(p);
    if (c === null) return { ok: false, why: 'no-terminal', at: base(p) };
    if (c === '/sbin/launchd') return { ok: false, why: 'no-terminal', at: 'launchd' };
    if (TERMINAL_PATHS.includes(c)) return isRootOwned(c) ? { ok: true, terminal: base(c) } : { ok: false, why: 'untrusted-terminal', at: c };
    if (!SHELL_PATHS.includes(c)) return { ok: false, why: 'non-shell-ancestor', at: base(c) };
  }
  return { ok: false, why: 'no-terminal', at: null };
}

export type ApprovalError = 'mcp-surface' | 'agent-context' | 'no-terminal' | 'non-shell-ancestor' | 'untrusted-terminal' | 'no-tty'
  | 'phrase-mismatch' | 'app-unattested';

/** All checks must pass. CLI: no agent markers, a TTY, a shell-only chain to a terminal emulator, then the typed line
 *  `<action> <nonce>` (nonce shown only in the prompt). App: code-signature attestation (M10 §5b) and no agent markers. */
declare const humanApprovalBrand: unique symbol;
/**
 * The proof that `requireHumanApproval` passed (M7/M8 finding R4; m5-policy §7.3). Branded at compile time and checked at
 * run time: only this module can mint one (a module-private WeakSet records every token it made), so a plain object, a
 * JSON copy or a spread copy is never accepted. Bound to its `action` and single-use: `consumeHumanApproval` accepts a
 * token once, for the action it was minted for. Best effort like the pre-check itself (§7.4): it proves the check ran in
 * this process, on the real process context (R3-I2), not that the person at the terminal is not an agent driving it.
 */
export type HumanApproval = { readonly method: 'tty-phrase' | 'app'; readonly action: string; readonly subject?: string; readonly at: number }
  & { readonly [humanApprovalBrand]: true };
export const HUMAN_APPROVAL_CONTRACT = { name: 'human-approval', version: 2 } as const;

const minted = new WeakSet<object>();
function mint(method: 'tty-phrase' | 'app', action: string, subject: string | undefined): HumanApproval {
  const t = Object.freeze(subject === undefined ? { method, action, at: Date.now() } : { method, action, subject, at: Date.now() });
  minted.add(t);
  return t as unknown as HumanApproval;
}
/** True only for an unused token minted by `requireHumanApproval` in this process. */
export const isHumanApproval = (x: unknown): x is HumanApproval => typeof x === 'object' && x !== null && minted.has(x);
/** Accepts a token once, and only for the action (and optional subject, M12R-I1) it was minted for; afterwards it is
 *  spent. A token minted with a subject is never accepted without that exact subject, and vice versa. */
export function consumeHumanApproval(x: unknown, action: string, subject?: string): boolean {
  if (!isHumanApproval(x) || x.action !== action || x.subject !== subject) return false;
  minted.delete(x);
  return true;
}

/** The check itself, on a given context. Module-private: production code can only reach it through
 *  `requireHumanApproval(action)`, which builds the context from THIS process (review R3-I2). */
/** Short tag of a subject for the typed phrase (the full subject is shown in the prompt). */
export const subjectTag = (subject: string): string => createHash('sha256').update(subject, 'utf8').digest('hex').slice(0, 8);

function check(ctx: ApprovalContext, action: string, nonce: string, subject?: string): Result<HumanApproval, ApprovalError> {
  if (ctx.surface === 'mcp') return err('mcp-surface');
  const a = detectAgentContext(ctx.env, ctx.ancestors);
  if (a.agent !== null) return err('agent-context', a.why ?? '');
  if (ctx.surface === 'app') return takeAppAttestation(ctx.appAttestation) ? ok(mint('app', action, subject)) : err('app-unattested');
  if (!ctx.stdinIsTTY || !ctx.stdoutIsTTY) return err('no-tty');
  const chain = terminalAncestry(ctx.ancestors);
  if (!chain.ok) return err(chain.why, chain.at ?? '');
  // M12R-I1: with a subject the prompt names it and the phrase carries its tag, so the typed line binds to it.
  const expected = subject === undefined ? `${action} ${nonce}` : `${action} ${subjectTag(subject)} ${nonce}`;
  const typed = ctx.prompt(subject === undefined ? `Type "${expected}" to confirm: `
    : `Type "${expected}" to confirm ${action} for [${subject.replace(/[\x00-\x1f\x7f]/g, '?')}]: `);
  if (typed === null || typed.trim() !== expected) return err('phrase-mismatch');
  return ok(mint('tty-phrase', action, subject));
}

/** One line from the controlling terminal (not stdin), so piped input cannot answer the prompt. */
function ttyPrompt(question: string): string | null {
  let fd: number;
  try { fd = openSync('/dev/tty', 'r+'); } catch { return null; }
  try {
    writeSync(fd, question);
    const buf = Buffer.alloc(256);
    let s = '';
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) return s === '' ? null : s;
      s += buf.subarray(0, n).toString('utf8');
      const nl = s.indexOf('\n');
      if (nl >= 0) return s.slice(0, nl);
      if (s.length > 1024) return null;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * The ONLY production entry point (review R3-I2): the context is built from this process — its TTYs, its environment,
 * its real ancestry (`lsof`), the controlling terminal for the phrase, a fresh nonce — never from caller-supplied fields.
 * The app surface requires a verifier-minted `AppAttestation` (single-use). Returns a single-use `HumanApproval`.
 */
export function requireHumanApproval(action: string, opts: { appAttestation?: AppAttestation; subject?: string } = {}): Result<HumanApproval, ApprovalError> {
  const ctx: ApprovalContext = {
    surface: opts.appAttestation !== undefined ? 'app' : 'cli', stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true, env: process.env, ancestors: processAncestors(), prompt: ttyPrompt,
    appAttestation: opts.appAttestation,
  };
  return check(ctx, action, newNonce(randomBytes(6)), opts.subject);
}

/** TEST-ONLY (structural test: imported by no production file): the same check on an injected context. */
export function requireHumanApprovalForTest(ctx: ApprovalContext, action: string, nonce: string, subject?: string): Result<HumanApproval, ApprovalError> {
  return check(ctx, action, nonce, subject);
}

/** How callers receive approval (gate, releases, policy weakening, M6/M8 human-only actions): production binds it to
 *  `requireHumanApproval`, tests to `requireHumanApprovalForTest`. The caller then CONSUMES the token for its action. */
export type Approve = (action: string, subject?: string) => Result<HumanApproval, ApprovalError>;
export const processApprove: Approve = (action, subject) => requireHumanApproval(action, subject === undefined ? {} : { subject });

const BASE32 = 'ABCDEFGHJKMNPQRSTVWXYZ0123456789';
export function newNonce(bytes: Uint8Array): string {
  return [...bytes.slice(0, 6)].map((b) => BASE32[b % BASE32.length]).join('');
}

/** An ancestor lsof could not read: only a root-run `login` (`ps` comm `login` or `/usr/bin/login`, uid 0) maps to
 *  `/usr/bin/login`; anything else stays unreadable (null), so the chain ends in `<unknown>`. A normal user cannot start
 *  a uid-0 process, and the terminal above it is still checked by path and root ownership. */
export function unreadableAncestor(uid: string, comm: string): string | null {
  return uid === '0' && (comm === 'login' || comm === '/usr/bin/login') ? '/usr/bin/login' : null;
}

/** Canonical executable paths from the parent of `pid` upwards, through pid 1 (`/sbin/launchd`), read-only: `ps` for the
 *  parent pid and `lsof` for the executable (the real file, not the name it was started under). Any failure → the paths
 *  so far plus `<unknown>`, which `terminalAncestry` refuses. */
export function processAncestors(pid: number = process.ppid, max = 64): string[] {
  const out: string[] = [];
  let cur = pid;
  try {
    for (let i = 0; i < max && cur >= 1; i++) {
      let lsofOut = '';
      try { lsofOut = execFileSync('/usr/sbin/lsof', ['-a', '-p', String(cur), '-d', 'txt', '-Fn'], { encoding: 'utf8', timeout: 5000 }); } catch { /* unreadable (exit 1) */ }
      let exe: string | null | undefined = /^n(\/.*)$/m.exec(lsofOut)?.[1];
      if (exe === undefined) {
        // lsof cannot read a root process as a normal user; Terminal.app starts every shell through root `login`.
        const [uid = '', comm = ''] = execFileSync('/bin/ps', ['-o', 'uid=,comm=', '-p', String(cur)], { encoding: 'utf8', timeout: 2000 }).trim().split(/\s+/);
        exe = unreadableAncestor(uid, comm);
      }
      if (exe === null || exe === undefined) break;
      out.push(exe);
      if (cur === 1) return out;
      const ppid = Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(cur)], { encoding: 'utf8', timeout: 2000 }).trim());
      if (!Number.isSafeInteger(ppid) || ppid < 0) break;
      cur = ppid;
    }
  } catch { /* fall through */ }
  out.push('<unknown>');
  return out;
}
