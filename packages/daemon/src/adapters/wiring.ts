// packages/daemon/src/adapters/wiring.ts — master plan 4.7: the daemon's components with the real M4 adapters behind
// the M3 reconciler, plus the durable drift monitor. Store roots are always explicit (never a default): M4 wires NO real
// app store into aihubd — main.ts is unchanged. Hub-home path added by M4: `drift/drift.v1.ndjson` (append-only drift
// registry). The daemon never copies a Codex state DB: no cacheDir is passed, so every store is read with immutable=1
// (coordinator ruling on review N-I1; copies exist only in synthetic-store tests). Pointing aihubd at ~/.claude, ~/.codex or ~/.cursor (lab-only mode while
// the gate is closed) is an approval-gated step of its own (plan "Approval gates").
import { join } from 'node:path';
import type { DaemonComponent, DaemonContext } from '../daemon.ts';
import { hubComponents } from '../services.ts';
import type { HubServiceOptions } from '../services.ts';
import type { AccessOptions } from './access.ts';
import type { BaseAdapter } from './base.ts';
import { ClaudeAdapter } from './claude.ts';
import { CodexAdapter } from './codex.ts';
import { CursorAdapter } from './cursor.ts';
import { createDriftMonitor } from './drift.ts';
import type { DriftMonitor } from './drift.ts';
import type { DriftSignal } from './record.ts';
import type { SecurityState } from '../security/reconcile.ts';

export interface StoreRoots { claude?: string; codex?: string; cursor?: string }

export const driftFile = (home: string): string => join(home, 'drift', 'drift.v1.ndjson');

/** With `security` (M5 Task 5.12), each adapter's `gateOpen` is the per-app gate and `neverIngest` the M5 list, from the
 *  same per-tick snapshot the reconciler uses; explicit `access` hooks win. */
export function buildAdapters(roots: StoreRoots, access: AccessOptions = {}, onDrift?: (s: DriftSignal) => void, security?: SecurityState): BaseAdapter[] {
  const o = { ...access, onDrift };
  const hooks = (app: 'claude' | 'codex' | 'cursor'): AccessOptions => (security ? {
    gateOpen: access.gateOpen ?? (() => security.gateOpen(app)),
    neverIngest: access.neverIngest ?? ((a, id) => security.neverIngest(a, id)) } : {});
  const out: BaseAdapter[] = [];
  if (roots.claude) out.push(new ClaudeAdapter({ ...o, ...hooks('claude'), storeRoot: roots.claude }));
  if (roots.codex) out.push(new CodexAdapter({ ...o, ...hooks('codex'), storeRoot: roots.codex }));
  if (roots.cursor) out.push(new CursorAdapter({ ...o, ...hooks('cursor'), storeRoot: roots.cursor }));
  return out;
}

/** hubComponents (db → disk → ingest → reconciler) with the M4 adapters, then the drift monitor. */
export function adapterComponents(roots: StoreRoots, o: HubServiceOptions & { access?: AccessOptions; onMonitor?: (m: DriftMonitor) => void } = {}):
  (ctx: DaemonContext) => DaemonComponent[] {
  return (ctx) => {
    const drift = createDriftMonitor(ctx.log, driftFile(ctx.paths.home));
    o.onMonitor?.(drift);
    const adapters = buildAdapters(roots, o.access, drift.sink, o.security);
    return hubComponents({ ...o, adapters, extra: () => [drift.component] })(ctx);
  };
}
