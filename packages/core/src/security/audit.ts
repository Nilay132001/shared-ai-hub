// packages/core/src/security/audit.ts — Task 5.5: append-only, CRC-framed audit log of every content release and every
// security transition (spec §7.2). One file per UTC month under `audit/`. A record holds ids, kinds, counts and fixed
// codes only — never content — and is fsynced before the content it describes leaves the hub. Contract: m5-policy.md §5.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodeFrames } from '../frame.ts';
import { isApp } from '../types.ts';
import type { App } from '../types.ts';
import type { Result } from './common.ts';
import { appendFramed, err, exactKeys, isObj, isSafeId, isSafeInt, isUlid, ok, readRegular } from './common.ts';
import type { ContentKind, Surface } from './policy.ts';
import { CONTENT_KINDS } from './policy.ts';

export type AuditKind = 'content-response' | 'packet-built' | 'packet-emitted' | 'release-granted' | 'release-revoked'
  | 'gate-opened' | 'gate-closing' | 'gate-closed' | 'gate-invalid' | 'policy-written' | 'denied';
export const AUDIT_KINDS: readonly AuditKind[] = Object.freeze(['content-response', 'packet-built', 'packet-emitted',
  'release-granted', 'release-revoked', 'gate-opened', 'gate-closing', 'gate-closed', 'gate-invalid', 'policy-written', 'denied']);
/** Fixed note codes (never free text). `policy-written` notes name weakened settings. */
export const AUDIT_NOTES: readonly string[] = Object.freeze(['staleCheck=false', 'riskyAction=allow',
  'staleCheck=false,riskyAction=allow', 'purged', 'purge-incomplete', 'first-pass-metadata-only', 'retroactive-taint',
  'gate-invalidated', 'exfil-suspected',
  // M10 (m10-functions v6 §2): identity and output notes of function-call records
  'identity-unproven', 'identity-mismatch', 'identity-nested', 'output-invalid', 'truncated',
  'session-mismatch',   // M10 impl review M3: a write naming another session than the bound one
  'lease-force-release']);   // M11: user-only `request_lease --force` (granted: release-granted; refused: denied)

export interface AuditItem {
  app: App; sessionId: string; recordId: string | null; kind: ContentKind;
  decision: 'content' | 'metadata-only' | 'none'; releaseId: string | null; redactions: number;
}
export interface AuditRecordV1 {
  v: 1; id: string; at: number; kind: AuditKind;
  caller: { surface: Surface | 'daemon'; app: App | 'user' | 'unknown-agent' | 'hub'; sessionId: string | null };
  operation: string; items: AuditItem[]; bytes: number; note: string | null;
}

const SURFACES = ['mcp', 'cli', 'app', 'packet', 'briefing', 'daemon'];
const OPERATION = /^[a-z][a-z0-9_]{0,63}$/;
export const MAX_AUDIT_ITEMS = 1000;

export function validateAuditRecord(x: unknown): Result<AuditRecordV1, 'invalid'> {
  const bad = (w: string) => err('invalid' as const, w);
  if (!exactKeys(x, ['v', 'id', 'at', 'kind', 'caller', 'operation', 'items', 'bytes', 'note'])) return bad('keys');
  if (x.v !== 1 || !isUlid(x.id) || !isSafeInt(x.at) || x.at < 0) return bad('v/id/at');
  if (!(AUDIT_KINDS as readonly unknown[]).includes(x.kind)) return bad('kind');
  const c = x.caller;
  if (!exactKeys(c, ['surface', 'app', 'sessionId']) || !SURFACES.includes(c.surface as string)) return bad('caller');
  if (!(isApp(c.app) || c.app === 'user' || c.app === 'unknown-agent' || c.app === 'hub')) return bad('caller app');
  if (!(c.sessionId === null || isSafeId(c.sessionId))) return bad('caller session');
  if (typeof x.operation !== 'string' || !OPERATION.test(x.operation)) return bad('operation');
  if (!Array.isArray(x.items) || x.items.length > MAX_AUDIT_ITEMS) return bad('items');
  for (const it of x.items) {
    if (!exactKeys(it, ['app', 'sessionId', 'recordId', 'kind', 'decision', 'releaseId', 'redactions'])) return bad('item keys');
    if (!isApp(it.app) || !isSafeId(it.sessionId) || !(it.recordId === null || isSafeId(it.recordId))) return bad('item ids');
    if (!(CONTENT_KINDS as readonly unknown[]).includes(it.kind)) return bad('item kind');
    if (!['content', 'metadata-only', 'none'].includes(it.decision as string)) return bad('item decision');
    if (!(it.releaseId === null || isUlid(it.releaseId)) || !isSafeInt(it.redactions) || it.redactions < 0) return bad('item counts');
  }
  if (!isSafeInt(x.bytes) || x.bytes < 0) return bad('bytes');
  if (!(x.note === null || AUDIT_NOTES.includes(x.note as string))) return bad('note');
  return ok(x as unknown as AuditRecordV1);
}

const month = (at: number) => new Date(at).toISOString().slice(0, 7);
export const auditFile = (auditDir: string, at: number) => join(auditDir, `audit-${month(at)}.ndjson`);

export function appendAudit(auditDir: string, r: AuditRecordV1): Result<{ file: string }, 'invalid' | 'io-error'> {
  const v = validateAuditRecord(r);
  if (!v.ok) return err('invalid', v.detail);
  const file = auditFile(auditDir, r.at);
  try { appendFramed(file, r); } catch (e) { return err('io-error', (e as NodeJS.ErrnoException).code ?? 'append failed'); }
  return ok({ file });
}

/** Every valid record across all month files, oldest file first; corrupt or invalid lines are counted, never parsed. */
export function readAudit(auditDir: string): { records: AuditRecordV1[]; corrupt: number } {
  let names: string[];
  try { names = readdirSync(auditDir).filter((n) => /^audit-\d{4}-\d{2}\.ndjson$/.test(n)).sort(); } catch { return { records: [], corrupt: 0 }; }
  const records: AuditRecordV1[] = [];
  let corrupt = 0;
  for (const n of names) {
    let text: string | null;
    try { text = readRegular(join(auditDir, n), 1 << 30); } catch { corrupt++; continue; }
    if (text === null) continue;
    const d = decodeFrames(text);
    corrupt += d.corrupt;
    for (const v of d.values) {
      const r = validateAuditRecord(v);
      if (r.ok) records.push(r.value); else corrupt++;
    }
  }
  return { records, corrupt };
}

export function hasAuditRecord(auditDir: string, id: string, kind: AuditKind): boolean {
  return readAudit(auditDir).records.some((r) => r.id === id && r.kind === kind);
}

/** One content part of a response: the text that leaves and the audit item it is accounted to. */
export interface ContentPart { item: AuditItem; text: string }

/**
 * The only way content leaves the hub (M9/M10 contract test, m5-policy.md §5): the record's `items` and `bytes` are
 * computed HERE from the parts actually returned, so they cannot disagree with the content (review I9). Every part must
 * be a `content` decision; an empty response has nothing to audit and is refused. Audit first (fsync); failure → no content.
 */
export function respondWithContent(auditDir: string, base: Omit<AuditRecordV1, 'items' | 'bytes'>, parts: readonly ContentPart[]):
  Result<string[], 'audit-failed' | 'invalid'> {
  if (parts.length === 0) return err('invalid', 'no content parts');
  if (parts.some((p) => p.item.decision !== 'content')) return err('invalid', 'a part is not a content decision');
  const r: AuditRecordV1 = { ...base, items: parts.map((p) => ({ ...p.item })), bytes: parts.reduce((n, p) => n + Buffer.byteLength(p.text), 0) };
  const a = appendAudit(auditDir, r);
  if (!a.ok) return err('audit-failed', a.error);
  return ok(parts.map((p) => p.text));
}

/** Contract check for M9/M10 tests: does this audit record account for exactly these returned texts? */
export function auditMatches(r: AuditRecordV1, texts: readonly string[]): boolean {
  return r.items.length === texts.length && r.items.every((i) => i.decision === 'content')
    && r.bytes === texts.reduce((n, t) => n + Buffer.byteLength(t), 0);
}

export const isAuditRecord = (x: unknown): boolean => isObj(x) && validateAuditRecord(x).ok;
