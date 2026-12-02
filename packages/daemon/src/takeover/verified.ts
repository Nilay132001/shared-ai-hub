// packages/daemon/src/takeover/verified.ts — Task 9.6: the verified record the M2 edit gate reads
// (`state/verified/<sessionKey>.json`, m2-formats.md §7). Written only by takeover_task / verify_context, only for a real
// session id, only when no uncertain item is left unresolved (spec §6 step 4).
import type { App } from '../../../core/src/types.ts';
import type { Result } from '../../../core/src/contracts/takeover.ts';
import { atomicWriteFile, readRegularFile } from './atomic.ts';

export interface VerifiedV1 { v: 1; app: App; sessionId: string; at: number; via: 'takeover_task' | 'verify_context' }

export function serializeVerified(r: Omit<VerifiedV1, 'v'>): string {
  return JSON.stringify({ v: 1, app: r.app, sessionId: r.sessionId, at: r.at, via: r.via });   // M2 §7 key order
}

export function writeVerified(file: string, r: Omit<VerifiedV1, 'v'>): Result<{ path: string }, 'io-error' | 'invalid-input'> {
  if (r.sessionId === '' || r.sessionId.includes('\0')) return { ok: false, error: 'invalid-input', detail: 'session id required' };
  try { atomicWriteFile(file, serializeVerified(r)); return { ok: true, value: { path: file } }; } catch (e) {
    return { ok: false, error: 'io-error', detail: `verified write failed (${(e as NodeJS.ErrnoException).code ?? 'error'})` };
  }
}

/** TS mirror of the M2 EditGate check (for tests and health evidence; the hook is the enforcer). */
export function readVerified(file: string, app: App, sessionId: string): 'verified' | 'unverified' | 'io-error' {
  const r = readRegularFile(file, 64 * 1024);
  if (r.kind === 'missing') return 'unverified';
  if (r.kind === 'error') return 'io-error';
  try {
    const o = JSON.parse(r.text) as Record<string, unknown>;
    return o.v === 1 && o.app === app && o.sessionId === sessionId && (o.via === 'takeover_task' || o.via === 'verify_context')
      ? 'verified' : 'unverified';
  } catch { return 'unverified'; }
}
