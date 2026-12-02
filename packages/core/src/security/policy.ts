// packages/core/src/security/policy.ts — Task 5.1: project policy engine (spec §7.1 step 1, §7.2) and the only writer of
// `config/policy.compiled.json`, whose format M2 owns (m2-formats.md §3). Contract: m5-policy.md §1–§2.
import { join } from 'node:path';
import type { ProjectsConfig } from '../config.ts';
import { DEFAULT_RESTRICTED_PATHS, DEFAULT_SECRET_PATTERNS, normalizePath } from '../pathclass.ts';
import type { AccessLevel, App } from '../types.ts';
import { APPS, isAccessLevel, isApp } from '../types.ts';
import type { Result } from './common.ts';
import { atomicWrite, err, exactKeys, isObj, isSafeInt, isStrArray, ok, sha256 } from './common.ts';
import type { GateState } from './gate-types.ts';
import { historyGateOpen } from './gate-types.ts';
import type { NeverIngestList } from './never-ingest.ts';
import type { ReleaseLookup } from './release.ts';

// ---------------------------------------------------------------- access decisions (§1)

export type ContentKind = 'metadata' | 'prompt' | 'reply' | 'plan' | 'command' | 'tool-output' | 'thinking' | 'diff'
  | 'file-content';
export const CONTENT_KINDS: readonly ContentKind[] = Object.freeze(['metadata', 'prompt', 'reply', 'plan', 'command',
  'tool-output', 'thinking', 'diff', 'file-content']);
export type Surface = 'mcp' | 'cli' | 'app' | 'packet' | 'briefing';
/** `lab` = a lab-cwd session of a real store (M4 `storeKind: 'real'` + access reason `lab-session`), readable before the gate. */
export type StoreKind = 'synthetic' | 'lab' | 'real';
/** M10 `CallerIdentity.app` (m10-functions v3 §1). `user` counts only when `proven` and on the cli/app surface. */
export type CallerApp = App | 'user' | 'unknown-agent';

export interface AccessRequest {
  caller: { app: CallerApp; proven: boolean; surface: Surface; projectRoot: string | null; sessionId: string | null };
  subject: { app: App; sessionId: string; projectRoot: string | null; kind: ContentKind; store: StoreKind;
             tainted: boolean; drift: boolean; importedFrom: { app: App; externalSessionId: string | null } | null };
}

export type AccessDecision =
  | { allow: 'content'; mustRedact: true; releaseId: string | null; reason: 'open-project' | 'internal-project' | 'released' }
  | { allow: 'metadata-only'; reason: 'metadata' | 'restricted-project' | 'unknown-project' | 'tainted-session' | 'drift'
        | 'provider-not-allowed' | 'tool-output-on-demand' | 'cross-project-metadata-only' }
  | { allow: 'none'; reason: 'thinking-never' | 'never-ingest' | 'gate-closed' | 'cross-project-read-off' };

export interface ProjectView { root: string | null; known: boolean; access: AccessLevel; providers: App[];
                               crossProjectReads: boolean }
export interface PolicyView { project(root: string | null): ProjectView }

const UNKNOWN: ProjectView = Object.freeze({ root: null, known: false, access: 'restricted', providers: [],
  crossProjectReads: false }) as ProjectView;

/** Longest raw-prefix project lookup (same rule as the M2 hook's reader); lexical only — recorded paths are never stat'ed.
 *  A config with errors → every project restricted. */
export function policyView(cfg: ProjectsConfig): PolicyView {
  const entries = cfg.errors.length > 0 ? [] : [...cfg.projects.entries()].sort((a, b) => b[0].length - a[0].length);
  return {
    project(root: string | null): ProjectView {
      if (root === null || root === '' || !root.startsWith('/')) return { ...UNKNOWN, providers: [] };
      const c = normalizePath(root, '/');
      for (const [r, p] of entries) {
        if (c === r || c.startsWith(r.endsWith('/') ? r : r + '/')) {
          return { root: r, known: true, access: p.access, providers: [...p.providers], crossProjectReads: p.crossProjectReads };
        }
      }
      return { ...UNKNOWN, providers: [] };
    },
  };
}

const RANK: Record<AccessDecision['allow'], number> = { none: 0, 'metadata-only': 1, content: 2 };

export function decideAccess(req: AccessRequest, view: PolicyView, never: NeverIngestList | null, gate: GateState,
  releases: ReleaseLookup): AccessDecision {
  const { caller } = req;
  const userOk = caller.app === 'user' && caller.proven && (caller.surface === 'cli' || caller.surface === 'app');
  if (caller.app === 'unknown-agent' || (caller.app === 'user' && !userOk)) {
    // M10 §1: an unproven caller gets what EVERY app may see, with no releases — the most restrictive decision wins.
    let worst: AccessDecision | null = null;
    for (const app of APPS) {
      const d = decideOne({ ...req, caller: { ...caller, app, proven: true } }, view, never, gate, NO_RELEASE);
      if (worst === null || RANK[d.allow] < RANK[worst.allow]) worst = d;
    }
    return worst!;
  }
  return decideOne(req, view, never, gate, releases);
}

const NO_RELEASE: ReleaseLookup = { active: () => null };

function decideOne(req: AccessRequest, view: PolicyView, never: NeverIngestList | null, gate: GateState,
  releases: ReleaseLookup): AccessDecision {
  const { caller, subject } = req;
  if (subject.kind === 'thinking') return { allow: 'none', reason: 'thinking-never' };
  // A missing or invalid list (null) blocks every non-synthetic subject; an imported thread whose source is listed is
  // blocked like the source itself (m5-policy.md §6, review I5).
  const ext = subject.importedFrom?.externalSessionId ?? null;
  if (never === null ? subject.store !== 'synthetic'
    : never.has(subject.app, subject.sessionId) || (ext !== null && never.hasImportSource(ext))) {
    return { allow: 'none', reason: 'never-ingest' };
  }
  if (subject.store === 'real' && !historyGateOpen(gate, subject.app)) return { allow: 'none', reason: 'gate-closed' };
  const proj = view.project(subject.projectRoot);
  const callerProj = view.project(caller.projectRoot);
  const sameProject = proj.known && callerProj.known && proj.root === callerProj.root;
  if (!sameProject && !(callerProj.known && callerProj.crossProjectReads)) {
    // Spec §7.2: metadata goes to same-project agents only. A proven user (cli/app) sees metadata across projects, never content.
    if (caller.app !== 'user') return { allow: 'none', reason: 'cross-project-read-off' };
    return { allow: 'metadata-only', reason: subject.kind === 'metadata' ? 'metadata' : 'cross-project-metadata-only' };
  }
  if (subject.kind === 'metadata') return { allow: 'metadata-only', reason: 'metadata' };
  if (subject.drift) return { allow: 'metadata-only', reason: 'drift' };
  if (subject.kind === 'tool-output' && (caller.surface === 'packet' || caller.surface === 'briefing')) {
    return { allow: 'metadata-only', reason: 'tool-output-on-demand' };
  }
  const rel = releases.active(subject.app, subject.sessionId, caller.app as App | 'user');
  if (rel !== null) return { allow: 'content', mustRedact: true, releaseId: rel.id, reason: 'released' };
  if (!proj.known) return { allow: 'metadata-only', reason: 'unknown-project' };
  if (proj.access === 'restricted') return { allow: 'metadata-only', reason: 'restricted-project' };
  if (subject.tainted) return { allow: 'metadata-only', reason: 'tainted-session' };
  if (caller.app !== 'user' && !proj.providers.includes(caller.app as App)) return { allow: 'metadata-only', reason: 'provider-not-allowed' };
  return { allow: 'content', mustRedact: true, releaseId: null, reason: proj.access === 'open' ? 'open-project' : 'internal-project' };
}

// ---------------------------------------------------------------- compiled policy writer (§2)

/** Guard classes of the M2 reader (m2-formats.md §1 reason codes), without `production-tool` (a flag, never a reason). */
export const GUARD_CLASSES: readonly string[] = Object.freeze(['git-push-protected', 'git-force-push', 'restricted-path',
  'git-reset-hard', 'git-clean-force', 'git-checkout-discard', 'git-stash-drop', 'git-branch-force-delete',
  'git-worktree-force-remove', 'git-history-rewrite', 'mass-delete', 'migration']);
export const FLOOR_DENY_CLASSES: readonly string[] = Object.freeze(['git-push-protected', 'git-force-push', 'restricted-path']);
export const DEFAULT_RISKY_CLASSES: readonly string[] = Object.freeze(GUARD_CLASSES.filter((c) => !FLOOR_DENY_CLASSES.includes(c)));
export const FLOOR_PROTECTED_BRANCHES: readonly string[] = Object.freeze(['main', 'master']);
/** Spec §7.1 and the M2 default. */
export const DEFAULT_PRODUCTION_TOOLS: readonly string[] = Object.freeze(['rds-connect', 'cw-logs', 'cp-read', 'psql', 'aws', 'chamber']);
/** Plan open question Q1 (Nilay): flag + taint only, added to the default only after Nilay confirms which are used. */
export const CANDIDATE_PRODUCTION_TOOLS: readonly string[] = Object.freeze(['kubectl', 'heroku', 'fly', 'railway']);

export interface CompiledProject { root: string; access: AccessLevel; providers: App[] }
export interface CompiledPolicyV1 {
  version: 1; editGate: boolean; staleCheck: boolean; riskyAction: 'deny' | 'allow';
  denyClasses: string[]; riskyClasses: string[]; protectedBranches: string[]; productionTools: string[];
  restrictedPaths: string[]; secretPatterns: string[]; leaseIdleMs: number; staleMaxBytes: number; packetMaxBytes: number;
  projects: CompiledProject[];
}
export const COMPILED_KEYS: readonly string[] = Object.freeze(['version', 'editGate', 'staleCheck', 'riskyAction',
  'denyClasses', 'riskyClasses', 'protectedBranches', 'productionTools', 'restrictedPaths', 'secretPatterns',
  'leaseIdleMs', 'staleMaxBytes', 'packetMaxBytes', 'projects']);

export interface PolicySettingsV1 {
  v: 1; editGate: boolean; staleCheck: boolean; riskyAction: 'deny' | 'allow';
  extraProductionTools: string[]; extraRestrictedPaths: string[]; extraSecretPatterns: string[];
  extraProtectedBranches: string[]; leaseIdleMs: number; staleMaxBytes: number; packetMaxBytes: number;
  /** MCP servers whose tool calls count as production access (flag + taint, never deny). Not in policy.compiled.json
   *  (an M2 format): the daemon reads it from the settings for taint (review I4, open question Q7). */
  productionMcpServers: string[];
}
const SETTINGS_KEYS = ['v', 'editGate', 'staleCheck', 'riskyAction', 'extraProductionTools', 'extraRestrictedPaths',
  'extraSecretPatterns', 'extraProtectedBranches', 'leaseIdleMs', 'staleMaxBytes', 'packetMaxBytes', 'productionMcpServers'];
export const DEFAULT_SETTINGS: Readonly<PolicySettingsV1> = Object.freeze({
  v: 1, editGate: false, staleCheck: true, riskyAction: 'deny', extraProductionTools: [], extraRestrictedPaths: [],
  extraSecretPatterns: [], extraProtectedBranches: [], leaseIdleMs: 900000, staleMaxBytes: 5242880, packetMaxBytes: 16384,
  productionMcpServers: [],
}) as PolicySettingsV1;

const TOOL_NAME = /^[A-Za-z0-9._+-]{1,64}$/;
const nonEmptyStrings = (x: unknown): x is string[] => isStrArray(x) && x.every((s) => s.length > 0 && s.length <= 1024);

/** `config/policy-settings.json` (strict). The CLI/app that writes it is M10/M13; weakening values are audited (§5). */
export function parsePolicySettings(text: string): Result<PolicySettingsV1, 'invalid'> {
  let x: unknown;
  try { x = JSON.parse(text); } catch { return err('invalid', 'not JSON'); }
  if (!exactKeys(x, SETTINGS_KEYS)) return err('invalid', 'keys');
  const s = x as Record<string, unknown>;
  if (s.v !== 1 || typeof s.editGate !== 'boolean' || typeof s.staleCheck !== 'boolean') return err('invalid', 'v/bool');
  if (s.riskyAction !== 'deny' && s.riskyAction !== 'allow') return err('invalid', 'riskyAction');
  if (!isStrArray(s.extraProductionTools) || !s.extraProductionTools.every((t) => TOOL_NAME.test(t))) return err('invalid', 'tools');
  if (!isStrArray(s.productionMcpServers) || !s.productionMcpServers.every((t) => TOOL_NAME.test(t))) return err('invalid', 'mcp servers');
  for (const k of ['extraRestrictedPaths', 'extraSecretPatterns', 'extraProtectedBranches']) {
    if (!nonEmptyStrings(s[k])) return err('invalid', k);
  }
  if (!isSafeInt(s.leaseIdleMs) || s.leaseIdleMs <= 0) return err('invalid', 'leaseIdleMs');
  if (!isSafeInt(s.staleMaxBytes) || s.staleMaxBytes < 0) return err('invalid', 'staleMaxBytes');
  if (!isSafeInt(s.packetMaxBytes) || s.packetMaxBytes < 1024 || s.packetMaxBytes > 65536) return err('invalid', 'packetMaxBytes');
  return ok(s as unknown as PolicySettingsV1);
}

/** Settings that weaken a decision default; each one is named in the `policy-written` audit note. */
export function weakenings(s: PolicySettingsV1): string[] {
  const out: string[] = [];
  if (!s.staleCheck) out.push('staleCheck=false');
  if (s.riskyAction === 'allow') out.push('riskyAction=allow');
  return out;
}

const uniq = (xs: readonly string[]): string[] => [...new Set(xs)];

/** Pure and total: any input gives a valid file (floors always present; config errors → every project restricted). */
export function compilePolicy(src: { projects: ProjectsConfig; settings: PolicySettingsV1 }): CompiledPolicyV1 {
  const s = src.settings;
  const projects: CompiledProject[] = src.projects.errors.length > 0 ? [] : [...src.projects.projects.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([root, p]) => ({ root, access: p.access, providers: [...p.providers] }));
  return {
    version: 1,
    editGate: s.editGate,
    staleCheck: s.staleCheck,
    riskyAction: s.riskyAction,
    denyClasses: [...FLOOR_DENY_CLASSES],
    riskyClasses: [...DEFAULT_RISKY_CLASSES],
    protectedBranches: uniq([...FLOOR_PROTECTED_BRANCHES, ...s.extraProtectedBranches]),
    productionTools: uniq([...DEFAULT_PRODUCTION_TOOLS, ...s.extraProductionTools]),
    restrictedPaths: uniq([...DEFAULT_RESTRICTED_PATHS, ...s.extraRestrictedPaths]),
    secretPatterns: uniq([...DEFAULT_SECRET_PATTERNS, ...s.extraSecretPatterns]),
    leaseIdleMs: s.leaseIdleMs,
    staleMaxBytes: s.staleMaxBytes,
    packetMaxBytes: s.packetMaxBytes,
    projects,
  };
}

/** TypeScript mirror of the M2 strict reader, plus the floors (the writer never emits a file below them). */
export function validateCompiledPolicy(x: unknown): Result<CompiledPolicyV1, 'invalid'> {
  if (!exactKeys(x, COMPILED_KEYS)) return err('invalid', 'keys');
  const p = x as Record<string, unknown>;
  const bad = (why: string) => err('invalid' as const, why);
  if (p.version !== 1) return bad('version');
  if (typeof p.editGate !== 'boolean' || typeof p.staleCheck !== 'boolean') return bad('bool');
  if (p.riskyAction !== 'deny' && p.riskyAction !== 'allow') return bad('riskyAction');
  for (const k of ['denyClasses', 'riskyClasses']) {
    const v = p[k];
    if (!isStrArray(v) || !v.every((c) => GUARD_CLASSES.includes(c))) return bad(k);
  }
  const deny = p.denyClasses as string[];
  const risky = p.riskyClasses as string[];
  if (risky.some((c) => deny.includes(c))) return bad('deny/risky overlap');
  if (!FLOOR_DENY_CLASSES.every((c) => deny.includes(c))) return bad('deny floor');
  for (const k of ['protectedBranches', 'productionTools', 'restrictedPaths', 'secretPatterns']) {
    if (!nonEmptyStrings(p[k])) return bad(k);
  }
  if (!(p.productionTools as string[]).every((t) => TOOL_NAME.test(t))) return bad('productionTools');
  if (!FLOOR_PROTECTED_BRANCHES.every((b) => (p.protectedBranches as string[]).includes(b))) return bad('branch floor');
  if (!DEFAULT_RESTRICTED_PATHS.every((r) => (p.restrictedPaths as string[]).includes(r))) return bad('restricted floor');
  if (!DEFAULT_SECRET_PATTERNS.every((r) => (p.secretPatterns as string[]).includes(r))) return bad('secret floor');
  if (!isSafeInt(p.leaseIdleMs) || p.leaseIdleMs <= 0) return bad('leaseIdleMs');
  if (!isSafeInt(p.staleMaxBytes) || p.staleMaxBytes < 0) return bad('staleMaxBytes');
  if (!isSafeInt(p.packetMaxBytes) || p.packetMaxBytes < 1024 || p.packetMaxBytes > 65536) return bad('packetMaxBytes');
  if (!Array.isArray(p.projects)) return bad('projects');
  for (const e of p.projects) {
    if (!exactKeys(e, ['root', 'access', 'providers'])) return bad('project keys');
    if (typeof e.root !== 'string' || !e.root.startsWith('/')) return bad('project root');
    if (!isAccessLevel(e.access)) return bad('project access');
    if (!Array.isArray(e.providers) || !e.providers.every(isApp)) return bad('project providers');
  }
  return ok(p as unknown as CompiledPolicyV1);
}

/** M2 §3 key order, 2-space JSON, trailing newline. */
export function serializeCompiledPolicy(p: CompiledPolicyV1): string {
  const ordered: Record<string, unknown> = {};
  for (const k of COMPILED_KEYS) ordered[k] = (p as unknown as Record<string, unknown>)[k];
  ordered.projects = p.projects.map((e) => ({ root: e.root, access: e.access, providers: [...e.providers] }));
  return JSON.stringify(ordered, null, 2) + '\n';
}

export const COMPILED_POLICY_FILE = 'policy.compiled.json';

export function writeCompiledPolicy(configDir: string, p: CompiledPolicyV1):
  Result<{ path: string; sha256: string }, 'invalid' | 'io-error'> {
  const v = validateCompiledPolicy(p);
  if (!v.ok) return err('invalid', v.detail);
  const text = serializeCompiledPolicy(p);
  const path = join(configDir, COMPILED_POLICY_FILE);
  try { atomicWrite(path, text); } catch (e) { return err('io-error', (e as NodeJS.ErrnoException).code ?? 'write failed'); }
  return ok({ path, sha256: sha256(text) });
}

export const isCompiledPolicy = (x: unknown): boolean => isObj(x) && validateCompiledPolicy(x).ok;
