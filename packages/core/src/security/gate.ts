// packages/core/src/security/gate.ts — Task 5.7: the real-history enablement gate (spec §7.5). The gate file exists only
// in the trusted approvals store (approvals.ts): `history enable --approve` runs the checklist (a record) and the
// in-process human pre-check, then the installed helper through `sudo` (password/Touch ID) re-reads the inputs itself,
// shows them, takes a typed confirmation and writes the gate. A same-uid process cannot create it. Closing is the safe
// direction: a user-side close marker closes at once, the content is purged, and the helper retires the root file when
// sudo is available. Any `history-gate.json` under the hub home is ignored.
// Contract: m5-policy.md §7.
import { dirname, join } from 'node:path';
import { ulid } from '../ids.ts';
import type { AccessLevel, App } from '../types.ts';
import { isApp } from '../types.ts';
import type { Approve } from './approval.ts';
import { consumeHumanApproval } from './approval.ts';
import type { ApprovalsStore } from './approvals.ts';
import { readTrusted } from './approvals.ts';
import { appendAudit } from './audit.ts';
import type { AuditKind } from './audit.ts';
import type { Result } from './common.ts';
import { atomicWrite, err, exactKeys, isSafeInt, ok, readRegular, sha256, SHA256_RE } from './common.ts';
import type { ChecklistId, ChecklistItem, GateState, HistoryGateV1 } from './gate-types.ts';
import { CHECKLIST_IDS, historyGateOpen } from './gate-types.ts';
import { NEVER_INGEST_FILE, parseNeverIngest } from './never-ingest.ts';
import { COMPILED_POLICY_FILE, validateCompiledPolicy } from './policy.ts';

export * from './gate-types.ts';
export const GATE_FILE = 'history-gate.json';                 // in the approvals store only
export const CLOSE_MARKER = 'history-gate.closed.json';       // in the hub home's config dir (user-writable; only closes)
const GATE_KEYS = ['v', 'openedAt', 'openedBy', 'openedVia', 'checklist', 'policySha256', 'neverIngestSha256', 'projectsSha256',
  'settingsSha256', 'layersSha256', 'firstPass', 'apps'];
/** The optional inputs bound by the gate (review R-I1), with their hash field. */
export const BOUND_INPUTS: readonly [string, 'projectsSha256' | 'settingsSha256' | 'layersSha256', 'projects-hash-mismatch' | 'settings-hash-mismatch' | 'layers-hash-mismatch'][] = [
  ['projects.toml', 'projectsSha256', 'projects-hash-mismatch'], ['policy-settings.json', 'settingsSha256', 'settings-hash-mismatch'],
  ['layers.json', 'layersSha256', 'layers-hash-mismatch']];
const isInputHash = (x: unknown) => typeof x === 'string' && (x === 'absent' || SHA256_RE.test(x));

export interface GatePaths { configDir: string; store: ApprovalsStore }

function fileHash(path: string): string | null {
  try { const t = readRegular(path); return t === null ? null : sha256(t); } catch { return null; }
}
/** Same rule as the helper: the content hash, or `absent`; an unreadable file never matches. */
function inputHash(path: string): string {
  try { const t = readRegular(path); return t === null ? 'absent' : sha256(t); } catch { return 'unreadable'; }
}

/** Strict parse of the gate file text (also used by the root helper before it writes). */
export function parseGateFile(text: string): Result<HistoryGateV1, 'unparseable' | 'unknown-version' | 'unknown-field' | 'checklist-incomplete'> {
  let x: unknown;
  try { x = JSON.parse(text); } catch { return err('unparseable'); }
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return err('unparseable');
  const g = x as Record<string, unknown>;
  if (g.v !== 1) return err('unknown-version');
  if (!exactKeys(g, GATE_KEYS)) return err('unknown-field');
  if (!isSafeInt(g.openedAt) || !isSafeInt(g.openedBy) || g.openedBy < 0 || (g.openedVia !== 'sudo' && g.openedVia !== 'app')
    || typeof g.policySha256 !== 'string' || !SHA256_RE.test(g.policySha256)
    || typeof g.neverIngestSha256 !== 'string' || !SHA256_RE.test(g.neverIngestSha256)
    || !isInputHash(g.projectsSha256) || !isInputHash(g.settingsSha256) || !isInputHash(g.layersSha256)
    || g.firstPass !== 'metadata-only' || !Array.isArray(g.apps) || g.apps.length === 0 || !g.apps.every(isApp)) {
    return err('unknown-field');
  }
  if (!Array.isArray(g.checklist)) return err('checklist-incomplete');
  const seen = new Set<string>();
  for (const c of g.checklist) {
    if (!exactKeys(c, ['id', 'ok', 'evidence']) || c.ok !== true || typeof c.evidence !== 'string' || c.evidence.length > 200
      || !(CHECKLIST_IDS as readonly unknown[]).includes(c.id)) return err('checklist-incomplete');
    seen.add(c.id as string);
  }
  if (!CHECKLIST_IDS.every((id) => seen.has(id))) return err('checklist-incomplete');
  return ok(g as unknown as HistoryGateV1);
}

function closedAt(configDir: string): number | null {
  try {
    const t = readRegular(join(configDir, CLOSE_MARKER), 4096);
    if (t === null) return null;
    const x = JSON.parse(t);
    return exactKeys(x, ['v', 'closedAt']) && x.v === 1 && isSafeInt(x.closedAt) ? x.closedAt : Number.MAX_SAFE_INTEGER;
  } catch {
    return Number.MAX_SAFE_INTEGER;     // an unreadable or odd marker closes (safe direction)
  }
}

/** Never throws. No trusted gate → closed; a close marker at or after `openedAt` → closed; anything wrong → invalid. */
export function readGate(p: GatePaths): GateState {
  const r = readTrusted(p.store, GATE_FILE, 1 << 16);
  if (!r.ok) {
    if (r.error === 'missing') return { state: 'closed', why: 'no-gate' };
    return { state: 'invalid', reason: r.error === 'unreadable' ? 'unreadable' : 'untrusted-store' };
  }
  const g = parseGateFile(r.value);
  if (!g.ok) return { state: 'invalid', reason: g.error };
  const c = closedAt(p.configDir);
  if (c !== null && c >= g.value.openedAt) return { state: 'closed', why: 'closed-by-user' };
  if (fileHash(join(p.configDir, COMPILED_POLICY_FILE)) !== g.value.policySha256) return { state: 'invalid', reason: 'policy-hash-mismatch' };
  if (fileHash(join(p.configDir, NEVER_INGEST_FILE)) !== g.value.neverIngestSha256) return { state: 'invalid', reason: 'never-ingest-hash-mismatch' };
  for (const [file, field, reason] of BOUND_INPUTS) {
    if (inputHash(join(p.configDir, file)) !== g.value[field]) return { state: 'invalid', reason };
  }
  return { state: 'open', file: g.value };
}

/** Spec §7.5: after enabling, real content is stored only for projects explicitly marked internal or open, per app. */
export function firstPassStoresContent(g: GateState, app: App, access: AccessLevel): boolean {
  return historyGateOpen(g, app) && (access === 'internal' || access === 'open');
}

export interface ChecklistResult { id: ChecklistId; ok: boolean; evidence: string }
export interface PurgeReport { rows: number; sessions: number; durable: boolean }
/** Runs the installed helper through `sudo -k` (packages/cli/src/security-deps.ts). `helper-not-installed`: the helper is
 *  missing or not root-owned — nothing is elevated (installing it is a Nilay STOP). Never run by tests. */
export type ElevateResult = 'ok' | 'helper-not-installed' | 'declined';
export type Elevate = (op: 'open-gate' | 'retire-gate' | 'grant-release' | 'retire-release', args: string[]) => ElevateResult;
export interface GateDeps extends GatePaths {
  auditDir: string;
  now(): number;
  /** production: `processApprove` (the real process context); tests: an injected-context approver. */
  approve: Approve;
  runChecklist(): ChecklistResult[];
  purgeContent(): Result<PurgeReport, 'busy' | 'io-error'>;
  elevate: Elevate;
}

export type EnableError = 'already-open' | 'checklist-red' | 'never-ingest-missing' | 'policy-missing' | 'not-approved'
  | 'helper-not-installed' | 'not-elevated' | 'audit-failed' | 'invalid';

function audit(auditDir: string, kind: AuditKind, at: number, surface: 'cli' | 'app', note: string | null) {
  return appendAudit(auditDir, { v: 1, id: ulid(at), at, kind, caller: { surface, app: 'user', sessionId: null },
    operation: kind === 'gate-opened' ? 'history_enable' : 'history_disable', items: [], bytes: 0, note });
}

/**
 * `aihub history enable`. Dry run → the checklist (nothing written). Otherwise, in order: not already open; checklist
 * green; never-ingest list valid; compiled policy valid; in-process human pre-check; the installed helper through sudo
 * re-reads the inputs, shows them, takes a typed confirmation and writes the gate (the control); then the audit record.
 */
export function historyEnable(d: GateDeps, o: { apps: App[]; via: 'sudo' | 'app'; dryRun: boolean }):
  Result<{ gate: HistoryGateV1 | null; checklist: ChecklistResult[] }, EnableError> {
  if (o.apps.length === 0 || !o.apps.every(isApp)) return err('invalid', 'apps');
  if (readGate(d).state === 'open') return err('already-open');
  const results = d.runChecklist();
  const never = (() => { try { return readRegular(join(d.configDir, NEVER_INGEST_FILE)); } catch { return null; } })();
  const neverOk = never !== null && parseNeverIngest(never).ok;
  const policyText = (() => { try { return readRegular(join(d.configDir, COMPILED_POLICY_FILE)); } catch { return null; } })();
  const policyOk = policyText !== null && (() => { try { return validateCompiledPolicy(JSON.parse(policyText)).ok; } catch { return false; } })();
  const all: ChecklistResult[] = [
    ...results.filter((r) => r.id !== 'never-ingest-loaded' && r.id !== 'policy-file-present'),
    { id: 'never-ingest-loaded', ok: neverOk, evidence: neverOk ? 'config/never-ingest.json valid' : 'missing or invalid' },
    { id: 'policy-file-present', ok: policyOk, evidence: policyOk ? 'config/policy.compiled.json valid' : 'missing or invalid' },
  ];
  if (o.dryRun) return ok({ gate: null, checklist: all });
  const byId = new Map(all.map((r) => [r.id, r]));
  if (!CHECKLIST_IDS.every((id) => byId.get(id)?.ok === true)) {
    if (!neverOk) return err('never-ingest-missing');
    if (!policyOk) return err('policy-missing');
    return err('checklist-red', all.filter((r) => !r.ok).map((r) => r.id).join(','));
  }
  const appr = d.approve('enable history');
  if (!appr.ok) return err('not-approved', appr.error);
  if (!consumeHumanApproval(appr.value, 'enable history')) return err('not-approved', 'token');
  const at = d.now();
  // The helper reads and hashes the inputs itself and takes openedAt/openedBy from its own clock and SUDO_UID; the CLI
  // passes only the apps and the checklist record (a record, not a control: it comes from an agent-writable tree).
  const checklist = CHECKLIST_IDS.map((id): ChecklistItem => ({ id, ok: true, evidence: byId.get(id)!.evidence.slice(0, 200) }));
  const r = d.elevate('open-gate', ['--home', dirname(d.configDir), '--apps', [...new Set(o.apps)].join(','),
    '--checklist', Buffer.from(JSON.stringify(checklist)).toString('base64')]);
  if (r === 'helper-not-installed') return err('helper-not-installed');
  if (r !== 'ok') return err('not-elevated');
  const opened = readGate(d);
  if (opened.state !== 'open') return err('not-elevated', `gate after elevation: ${opened.state}`);
  const a = audit(d.auditDir, 'gate-opened', at, o.via === 'app' ? 'app' : 'cli', 'first-pass-metadata-only');
  if (!a.ok) return err('audit-failed', a.error);
  return ok({ gate: opened.file, checklist: all });
}

/**
 * `aihub history disable` (no approval: the safe direction). Close marker (immediate), purge content (must be durable),
 * audit, then retire the root gate through sudo. If sudo is declined the gate stays closed by the marker, and the result
 * says the root file remains (a same-uid process could reopen it by removing the marker — m5-policy.md §7.4).
 */
export function historyDisable(d: Omit<GateDeps, 'runChecklist' | 'approve'> & { surface: 'cli' | 'app' }):
  Result<PurgeReport & { rootRetired: boolean }, 'io-error' | 'audit-failed' | 'purge-busy'> {
  const at = d.now();
  try { atomicWrite(join(d.configDir, CLOSE_MARKER), JSON.stringify({ v: 1, closedAt: at }) + '\n'); } catch (e) {
    return err('io-error', (e as NodeJS.ErrnoException).code ?? 'write failed');
  }
  const c = audit(d.auditDir, 'gate-closing', at, d.surface, null);
  if (!c.ok) return err('audit-failed', c.error);
  const purge = d.purgeContent();
  if (!purge.ok) {
    audit(d.auditDir, 'gate-closed', d.now(), d.surface, 'purge-incomplete');
    return err(purge.error === 'busy' ? 'purge-busy' : 'io-error', purge.detail);
  }
  const a = audit(d.auditDir, 'gate-closed', d.now(), d.surface, 'purged');
  if (!a.ok) return err('audit-failed', a.error);
  const g = readTrusted(d.store, GATE_FILE, 1 << 16);
  const rootRetired = !g.ok && g.error === 'missing' ? true : d.elevate('retire-gate', []) === 'ok';
  return ok({ ...purge.value, rootRetired });
}
