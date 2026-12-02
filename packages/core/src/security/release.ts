// packages/core/src/security/release.ts — Task 5.4: per-session content release with provider routing (spec §7.1:
// restricted and tainted content leaves the hub only for sessions released one by one, logged). GRANTS and DURABLE
// RETIREMENTS live only in the trusted approvals store (`releases.ndjson`, appended by the installed helper through sudo
// — a same-uid process cannot add one). Fast REVOCATIONS live in the hub home (`config/release-revocations.ndjson`):
// forging one only narrows; the file is created before the first grant, so a missing file while grants exist releases
// nothing (review R-I2). Any corrupt line in either file → nothing is released (fail closed). Contract: m5-policy.md §5.
import { dirname, join } from 'node:path';
import { decodeFrame } from '../frame.ts';
import { ulid } from '../ids.ts';
import { isApp } from '../types.ts';
import type { App } from '../types.ts';
import type { Approve } from './approval.ts';
import { consumeHumanApproval } from './approval.ts';
import type { ApprovalsStore } from './approvals.ts';
import { readTrusted } from './approvals.ts';
import { appendAudit } from './audit.ts';
import type { Result } from './common.ts';
import { appendFramed, atomicWrite, err, exactKeys, isSafeId, isSafeInt, isUlid, ok, readRegular } from './common.ts';
import type { Elevate } from './gate.ts';
import type { NeverIngestList } from './never-ingest.ts';

export const RELEASES_FILE = 'releases.ndjson';                       // approvals store
export const REVOCATIONS_FILE = 'release-revocations.ndjson';         // hub home config dir

export interface ReleaseV1 {
  v: 1; id: string; session: { app: App; sessionId: string }; toApps: (App | 'user')[];
  grantedAt: number; grantedBy: number; grantedVia: 'sudo' | 'app';
}
export interface ReleaseLookup { active(app: App, sessionId: string, toApp: App | 'user'): ReleaseV1 | null }
export interface ReleaseLog extends ReleaseLookup { all(): ReleaseV1[]; revoked(id: string): boolean }

export const NO_RELEASES: ReleaseLog = Object.freeze({ active: () => null, all: () => [], revoked: () => false });

export function validRelease(x: unknown): x is ReleaseV1 {
  if (!exactKeys(x, ['v', 'id', 'session', 'toApps', 'grantedAt', 'grantedBy', 'grantedVia'])) return false;
  if (x.v !== 1 || !isUlid(x.id) || !isSafeInt(x.grantedAt) || !isSafeInt(x.grantedBy) || x.grantedBy < 0) return false;
  if (!exactKeys(x.session, ['app', 'sessionId']) || !isApp(x.session.app) || !isSafeId(x.session.sessionId)) return false;
  if (!Array.isArray(x.toApps) || x.toApps.length === 0 || !x.toApps.every((a) => isApp(a) || a === 'user')) return false;
  return x.grantedVia === 'sudo' || x.grantedVia === 'app';
}


function frames(text: string): Result<Record<string, unknown>[], 'invalid'> {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const d = decodeFrame<Record<string, unknown>>(line);
    if (!d.ok) return err('invalid', d.reason);
    out.push(d.value);
  }
  return ok(out);
}

export function parseReleaseLogs(grantsText: string, revocationsText: string): Result<ReleaseLog, 'invalid'> {
  const g = frames(grantsText);
  const r = frames(revocationsText);
  if (!g.ok || !r.ok) return err('invalid', 'frame');
  const grants = new Map<string, ReleaseV1>();
  const revoked = new Set<string>();
  for (const e of g.value) {
    if (exactKeys(e, ['v', 'op', 'release']) && e.v === 1 && e.op === 'grant' && validRelease(e.release)) {
      if (grants.has(e.release.id)) return err('invalid', 'duplicate grant');
      grants.set(e.release.id, e.release);
    } else if (exactKeys(e, ['v', 'op', 'id', 'at']) && e.v === 1 && e.op === 'retire' && isUlid(e.id) && isSafeInt(e.at)) {
      revoked.add(e.id);                   // durable revocation, written through sudo
    } else return err('invalid', 'trusted record');
  }
  for (const e of r.value) {
    if (!(exactKeys(e, ['v', 'op', 'id', 'at', 'auditId']) && e.v === 1 && e.op === 'revoke' && isUlid(e.id) && isSafeInt(e.at)
      && isUlid(e.auditId))) return err('invalid', 'revoke');
    revoked.add(e.id);                     // a revoke of an unknown id is harmless
  }
  return ok({
    active(app, sessionId, toApp) {
      let found: ReleaseV1 | null = null;
      for (const x of grants.values()) {
        if (revoked.has(x.id) || x.session.app !== app || x.session.sessionId !== sessionId || !x.toApps.includes(toApp)) continue;
        if (found === null || x.grantedAt > found.grantedAt) found = x;
      }
      return found;
    },
    all: () => [...grants.values()],
    revoked: (id) => revoked.has(id),
  });
}

/** Grants from the trusted store only; a missing store or file = no grants; an untrusted one = invalid (nothing released).
 *  Grants present but the hub-home revocations file missing → invalid (deleting it must not bring a release back). */
export function loadReleases(store: ApprovalsStore, configDir: string): Result<ReleaseLog, 'invalid'> {
  const g = readTrusted(store, RELEASES_FILE, 1 << 26);
  if (!g.ok && g.error !== 'missing') return err('invalid', g.error);
  let rev: string | null;
  try { rev = readRegular(join(configDir, REVOCATIONS_FILE), 1 << 26); } catch { return err('invalid', 'revocations unreadable'); }
  const parsed = parseReleaseLogs(g.ok ? g.value : '', rev ?? '');
  if (parsed.ok && rev === null && parsed.value.all().length > 0) return err('invalid', 'revocations file missing');
  return parsed;
}

/** Created (empty) before the first grant is elevated, so its later absence is detectable. */
export function ensureRevocationsFile(configDir: string): void {
  const p = join(configDir, REVOCATIONS_FILE);
  if (readRegular(p, 1 << 26) === null) atomicWrite(p, '');
}

export interface ReleaseDeps { configDir: string; auditDir: string; store: ApprovalsStore; now(): number; approve: Approve;
                               never: NeverIngestList | null; elevate: Elevate }
export interface GrantRequest { app: App; sessionId: string; toApps: (App | 'user')[]; via: 'sudo' | 'app' }
export type GrantError = 'invalid' | 'not-approved' | 'helper-not-installed' | 'not-elevated' | 'never-ingest' | 'audit-failed' | 'io-error';

/** Pre-check → the installed helper (sudo) re-reads the never-ingest list, shows the release, takes a typed confirmation
 *  and appends the grant (it picks the id and time) → audit. An audit failure revokes the new grant at once. */
export function grantRelease(d: ReleaseDeps, q: GrantRequest): Result<ReleaseV1, GrantError> {
  if (!isApp(q.app) || !isSafeId(q.sessionId) || q.toApps.length === 0 || !q.toApps.every((a) => isApp(a) || a === 'user')) {
    return err('invalid');
  }
  if (d.never === null || d.never.has(q.app, q.sessionId)) return err('never-ingest');
  if (!loadReleases(d.store, d.configDir).ok) return err('io-error', 'release logs invalid; repair them before granting');
  const appr = d.approve('release');
  if (!appr.ok) return err('not-approved', appr.error);
  const via = appr.value.method === 'app' ? 'app' : 'cli';
  if (!consumeHumanApproval(appr.value, 'release')) return err('not-approved', 'token');
  const before = new Set((loadReleases(d.store, d.configDir) as { value: ReleaseLog }).value.all().map((r) => r.id));
  try { ensureRevocationsFile(d.configDir); } catch (e) { return err('io-error', (e as NodeJS.ErrnoException).code ?? 'revocations file'); }
  const e = d.elevate('grant-release', ['--home', dirname(d.configDir), '--app', q.app, '--session', q.sessionId, '--to', [...new Set(q.toApps)].join(',')]);
  if (e === 'helper-not-installed') return err('helper-not-installed');
  if (e !== 'ok') return err('not-elevated');
  const after = loadReleases(d.store, d.configDir);
  const rel = after.ok ? after.value.all().find((r) => !before.has(r.id) && r.session.app === q.app && r.session.sessionId === q.sessionId) : undefined;
  if (rel === undefined) return err('not-elevated', 'no new grant in the trusted store');
  const at = d.now();
  const a = appendAudit(d.auditDir, { v: 1, id: ulid(at), at, kind: 'release-granted', caller: { surface: via, app: 'user', sessionId: null },
    operation: 'release_grant', items: [{ app: q.app, sessionId: q.sessionId, recordId: null, kind: 'metadata', decision: 'content', releaseId: rel.id, redactions: 0 }],
    bytes: 0, note: null });
  if (!a.ok) {
    // fail closed: a grant that could not be audited is revoked at once
    try { appendFramed(join(d.configDir, REVOCATIONS_FILE), { v: 1, op: 'revoke', id: rel.id, at, auditId: ulid(at) }); } catch { /* reported below */ }
    return err('audit-failed', a.error);
  }
  return ok(rel);
}

/** Revoking needs no approval (it only narrows): the hub-home line takes effect at once; the helper then retires the grant
 *  in the trusted store through sudo (`durable`). Without sudo, a same-uid process could undo the revocation by editing
 *  the hub-home file (m5-policy §7.4) — the CLI says so. */
export function revokeRelease(d: Pick<ReleaseDeps, 'configDir' | 'auditDir' | 'store' | 'now' | 'elevate'>, id: string, surface: 'cli' | 'app'):
  Result<{ durable: boolean }, 'unknown-release' | 'audit-failed' | 'io-error'> {
  const log = loadReleases(d.store, d.configDir);
  if (!log.ok) return err('io-error', 'release logs invalid');
  const rel = log.value.all().find((r) => r.id === id);
  if (rel === undefined || log.value.revoked(id)) return err('unknown-release');
  const at = d.now();
  const auditId = ulid(at);
  try { appendFramed(join(d.configDir, REVOCATIONS_FILE), { v: 1, op: 'revoke', id, at, auditId }); } catch (e) {
    return err('io-error', (e as NodeJS.ErrnoException).code ?? 'append failed');
  }
  const a = appendAudit(d.auditDir, { v: 1, id: auditId, at, kind: 'release-revoked', caller: { surface, app: 'user', sessionId: null },
    operation: 'release_revoke', items: [{ app: rel.session.app, sessionId: rel.session.sessionId, recordId: null, kind: 'metadata', decision: 'none', releaseId: id, redactions: 0 }],
    bytes: 0, note: null });
  if (!a.ok) return err('audit-failed', a.error);     // the revocation itself stands (safe direction)
  return ok({ durable: d.elevate('retire-release', ['--id', id]) === 'ok' });
}
