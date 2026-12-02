// packages/daemon/src/security/sinks.ts — the one list of content sinks (m5-policy.md §9) that BOTH the daemon (reconciler,
// enforceGate) and the CLI (`aihub history disable`) use, so no purge path can skip derived content (review R-I4).
// M8 Task 8.6 adds `{ name: 'm8-ledger', retroTaint: …ledgerRetroTaint…, purge: …ledgerPurgeText… }` (m8-ledger v5 §2a);
// M9 adds its packet sink. M5 ships it empty.
import type { ContentSink } from './store.ts';

export function contentSinks(): ContentSink[] {
  return [];
}
