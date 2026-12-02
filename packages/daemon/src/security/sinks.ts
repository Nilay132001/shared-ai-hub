// packages/daemon/src/security/sinks.ts — the one list of content sinks (m5-policy.md §9) that BOTH the daemon (reconciler,
// enforceGate) and the CLI (`aihub history disable`) use, so no purge path can skip derived content (review R-I4).
// M8 (Task 8.6) registers `m8-ledger` (ledger `item_text`: ledgerRetroTaint / ledgerPurgeText, m8-ledger §2a);
// M9 adds its packet sink.
import type { ContentSink } from './store.ts';
import { ledgerSink } from '../ledger/sink.ts';

export function contentSinks(): ContentSink[] {
  return [ledgerSink];
}
