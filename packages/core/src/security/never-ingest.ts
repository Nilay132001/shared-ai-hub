// packages/core/src/security/never-ingest.ts — Task 5.6: never-ingest / never-import list (spec §7.3, §7.5, §13 P1) and
// Codex Import vetting. File `config/never-ingest.json` (strict). The real P1 ids live only in the hub-home file: never in
// the repo, fixtures, logs or reports. Contract: m5-policy.md §6.
import type { App } from '../types.ts';
import { isApp } from '../types.ts';
import type { Result } from './common.ts';
import { err, exactKeys, isSafeId, isSafeInt, ok, readRegular, sha256 } from './common.ts';
import type { PolicyView } from './policy.ts';

export const NEVER_INGEST_FILE = 'never-ingest.json';
const REASONS = ['p1-imported-thread', 'user'] as const;

export interface NeverIngestEntry { app: App; sessionId: string; reason: (typeof REASONS)[number]; neverImport: boolean;
                                    addedAt: number }
export interface NeverIngestList {
  has(app: App, sessionId: string): boolean;
  hasImportSource(id: string): boolean;
  readonly size: number;
  readonly sha256: string;
}

const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());   // ASCII only

export function parseNeverIngest(text: string): Result<NeverIngestList, 'invalid'> {
  let x: unknown;
  try { x = JSON.parse(text); } catch { return err('invalid', 'not JSON'); }
  if (!exactKeys(x, ['v', 'entries']) || x.v !== 1 || !Array.isArray(x.entries)) return err('invalid', 'top level');
  const byApp = new Set<string>();
  const anyId = new Set<string>();
  for (const e of x.entries) {
    if (!exactKeys(e, ['app', 'sessionId', 'reason', 'neverImport', 'addedAt'])) return err('invalid', 'entry keys');
    if (!isApp(e.app) || !isSafeId(e.sessionId) || !(REASONS as readonly unknown[]).includes(e.reason)
      || typeof e.neverImport !== 'boolean' || !isSafeInt(e.addedAt) || e.addedAt < 0) return err('invalid', 'entry value');
    byApp.add(`${e.app}\0${fold(e.sessionId)}`);
    anyId.add(fold(e.sessionId));
  }
  const digest = sha256(text);
  return ok({
    has: (app, id) => byApp.has(`${app}\0${fold(id)}`),
    hasImportSource: (id) => anyId.has(fold(id)),
    size: x.entries.length,
    sha256: digest,
  });
}

/** `missing` and `invalid` both block the gate and every real store (callers pass `null` to decideAccess). */
export function loadNeverIngest(file: string): Result<NeverIngestList, 'missing' | 'invalid'> {
  let text: string | null;
  try { text = readRegular(file); } catch { return err('invalid', 'unreadable'); }
  if (text === null) return err('missing');
  return parseNeverIngest(text);
}

export interface ImportCandidate { app: App; sessionId: string; importSourceId: string | null; projectRoot: string | null;
                                   tainted: boolean }
export type VetResult = { app: App; sessionId: string; offer: true }
  | { app: App; sessionId: string; offer: false; why: 'never-ingest' | 'never-import-source' | 'tainted' | 'restricted-project' };

/** Spec §7.3 vetted import: only untainted sessions of internal/open projects that are on no list (by id or source). */
export function vetImportCandidates(cands: readonly ImportCandidate[], view: PolicyView, never: NeverIngestList): VetResult[] {
  return cands.map((c) => {
    const base = { app: c.app, sessionId: c.sessionId };
    if (never.has(c.app, c.sessionId) || never.hasImportSource(c.sessionId)) return { ...base, offer: false, why: 'never-ingest' };
    if (c.importSourceId !== null && never.hasImportSource(c.importSourceId)) return { ...base, offer: false, why: 'never-import-source' };
    if (c.tainted) return { ...base, offer: false, why: 'tainted' };
    if (view.project(c.projectRoot).access === 'restricted') return { ...base, offer: false, why: 'restricted-project' };
    return { ...base, offer: true };
  });
}
