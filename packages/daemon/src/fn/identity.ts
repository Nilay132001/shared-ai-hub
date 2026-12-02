// packages/daemon/src/fn/identity.ts — caller identity for every function call (contract m10-functions.md §1;
// interfaces review C1, M10 review C1/C2, re-review R1/R4/R5). The daemon never trusts claimed surface/client/cwd/
// session: identity, the caller's working directory and the agent process (pid + start time, used to bind the session)
// come from the peer process tree. Agent detection is M5's `detectAgentContext` (m5-policy v1 §7.3), injected.
// - More than one DISTINCT agent app in the env markers or the ancestry (an agent driving another agent) → the
//   most restrictive identity, `unknown-agent`, flagged `nested` (re-review R1: never pick one of them).
// - `user` needs POSITIVE evidence and is DISABLED until M14 measures real process names.
// BEST EFFORT (spec §11, M5 §7.4): a same-uid process can re-parent itself, rename a binary, scrub its environment or
// fake a terminal ancestry.
import type { App } from '../../../core/src/types.ts';
import { isApp } from '../../../core/src/types.ts';

export type CallerApp = App | 'user' | 'unknown-agent';
export type ClaimedSurface = 'mcp' | 'cli' | 'app';
export interface PeerProcess { pid: number; comm: string; cwd: string | null; startMs: number | null }
export interface PeerInfo {
  pid: number;
  command: string;                    // argv of the peer process, joined by spaces
  exe: string | null;                 // executable path of the peer (PeerInfo reader; m3 v7 PeerCred has no exe)
  ancestors: PeerProcess[];           // nearest first, excluding the peer itself
  hasTty: boolean;
  env: string[] | null;               // environment variable NAMES of the peer (values never read); null = unknown
  cwd: string | null;                 // cwd of the peer process
}
export interface Claimed { surface: ClaimedSurface; client: App | 'user' | null; sessionId: string | null; cwd: string | null;
  /** true when the caller sent `surface` explicitly (parseClaimed); only an explicit claim can disagree (review I3) */
  surfaceClaimed?: boolean }
export interface CallerIdentity {
  surface: ClaimedSurface; app: CallerApp; proven: boolean;
  sessionId: string | null;           // set by invoke from the BOUND session only (never the claim)
  cwd: string | null;                 // DERIVED (agent process cwd; R5 fallback: nearest non-shell ancestor / peer)
  mismatch: boolean;
  nested: boolean;                    // more than one distinct agent app was found (R1)
  agent: { pid: number; startMs: number | null } | null;   // the agent process the session is bound to (R4)
}
/** M5 `detectAgentContext` (core/src/security/approval.ts): process names or paths nearest first; env as name → value
 *  (M10 passes names with value '1'). */
export type DetectAgent = (env: Record<string, string | undefined>, ancestors: readonly string[]) =>
  { agent: App | null; why: string | null };
export interface IdentityOptions { detect: DetectAgent; userEnabled: boolean }

// Positive evidence for `user` (names ASSUMED; measured in M14 before userEnabled is turned on).
export const TERMINAL_EMULATORS: readonly string[] = Object.freeze(['Terminal', 'iTerm2', 'Ghostty', 'WezTerm', 'kitty', 'Alacritty']);
export const SHELLS: readonly string[] = Object.freeze(['zsh', '-zsh', 'bash', '-bash', 'sh', 'fish', '-fish', 'login', 'tmux']);
const AIHUB_CLI = /(^|\s|\/)(aihub|packages\/cli\/src\/main\.ts)(\s|$)/;
export const AIHUB_MCP = /(^|\s|\/)(aihub-mcp|packages\/mcp\/src\/main\.ts)(\s|$)/;
const base = (p: string) => p.split('/').pop() ?? p;

export const DEFAULT_CLAIM: Claimed = Object.freeze({ surface: 'cli', client: null, sessionId: null, cwd: null }) as Claimed;

/** Validates the `caller` object of RPC params. Unknown keys or wrong types → null (the call is `invalid-input`). */
export function parseClaimed(x: unknown): Claimed | null {
  if (x === undefined) return { ...DEFAULT_CLAIM };
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['surface', 'client', 'sessionId', 'cwd'].includes(k)) return null;
  const surface = o.surface ?? 'cli';
  if (surface !== 'mcp' && surface !== 'cli' && surface !== 'app') return null;
  const client = o.client ?? null;
  if (client !== null && client !== 'user' && !isApp(client)) return null;
  const sessionId = o.sessionId ?? null;
  if (sessionId !== null && (typeof sessionId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionId))) return null;
  const cwd = o.cwd ?? null;
  if (cwd !== null && (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.length > 1024)) return null;
  return { surface, client: client as Claimed['client'], sessionId: sessionId as string | null, cwd: cwd as string | null,
    surfaceClaimed: o.surface !== undefined };
}

/** true only for the aihub CLI started from a shell chain that ends in an allow-listed terminal emulator. */
export function terminalUserEvidence(peer: PeerInfo): boolean {
  if (!peer.hasTty || !AIHUB_CLI.test(peer.command)) return false;
  for (const a of peer.ancestors) {
    const n = base(a.comm);
    if (TERMINAL_EMULATORS.includes(n)) return true;
    if (!SHELLS.includes(n)) return false;          // node, python, Electron helpers, unknown → no evidence
  }
  return false;
}

/** Every distinct agent app the env markers and the ancestry show (R1). */
export function agentsIn(peer: PeerInfo, detect: DetectAgent): Set<App> {
  const found = new Set<App>();
  // one env marker at a time: M5's detector returns a single match, so two markers in one call would hide nesting (N1)
  for (const k of peer.env ?? []) { const e = detect({ [k]: '1' }, []).agent; if (e !== null) found.add(e); }
  for (const a of peer.ancestors) { const d = detect({}, [base(a.comm)]).agent; if (d !== null) found.add(d); }
  return found;
}

export function deriveIdentity(claimed: Claimed, peer: PeerInfo | null, opts: IdentityOptions): CallerIdentity {
  // review I3: with a peer the surface is DERIVED from its command (aihub-mcp → mcp, anything else → cli); `app` needs
  // M5's app attestation, which M10 does not have yet, so it is never derived. An explicit claim that disagrees →
  // unknown-agent, mismatch (a claim only narrows). Without a peer the caller is unknown-agent anyway.
  const surface: ClaimedSurface = peer ? (AIHUB_MCP.test(peer.command) ? 'mcp' : 'cli') : claimed.surface;
  const out = (app: CallerApp, proven: boolean, cwd: string | null, x: Partial<CallerIdentity> = {}): CallerIdentity =>
    ({ surface, sessionId: null, app, proven, cwd, mismatch: false, nested: false, agent: null, ...x });
  if (!peer) return out('unknown-agent', false, null);
  if (claimed.surfaceClaimed && claimed.surface !== surface) return out('unknown-agent', false, null, { mismatch: true });
  const agents = agentsIn(peer, opts.detect);
  if (agents.size > 1) return out('unknown-agent', false, null, { nested: true });
  let app: CallerApp = 'unknown-agent';
  let proven = false;
  let cwd: string | null = null;
  let agent: CallerIdentity['agent'] = null;
  if (agents.size === 1) {
    app = [...agents][0] as App; proven = true;
    const idx = peer.ancestors.findIndex((a) => opts.detect({}, [base(a.comm)]).agent === app);
    if (idx >= 0) { const p = peer.ancestors[idx]; cwd = p.cwd; agent = { pid: p.pid, startMs: p.startMs }; }
    else {
      // env-only detection (e.g. Claude Code running as `node`, R5): the nearest non-shell ancestor is the agent process
      const p = peer.ancestors.find((a) => !SHELLS.includes(base(a.comm))) ?? null;
      cwd = p?.cwd ?? peer.cwd; agent = p ? { pid: p.pid, startMs: p.startMs } : null;
    }
  } else if (peer.env !== null && opts.userEnabled && terminalUserEvidence(peer)) {
    app = 'user'; proven = true; cwd = peer.cwd;
  }
  if (claimed.client !== null && claimed.client !== app) return out('unknown-agent', false, null, { mismatch: true });
  return out(app, proven, cwd, { agent });
}
