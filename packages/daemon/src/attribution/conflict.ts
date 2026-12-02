// packages/daemon/src/attribution/conflict.ts — conflict reports (contract m7-attribution.md §2.3). Pure.
import type { AttributionSource } from '../../../core/src/contracts/attribution.ts';
import { sourceKey } from '../../../core/src/contracts/attribution.ts';

export const DEFAULT_CONFLICT_WINDOW_MS = 60_000;

/** Other distinct sources that changed the same path within `windowMs` before `at` (inclusive). Two unknowns are one. */
export function detectConflict(current: { at: number; source: AttributionSource },
                               recent: readonly { at: number; source: AttributionSource }[],
                               windowMs: number = DEFAULT_CONFLICT_WINDOW_MS): { otherSources: AttributionSource[]; windowMs: number } | null {
  const mine = sourceKey(current.source);
  const seen = new Set<string>([mine]);
  const others: AttributionSource[] = [];
  for (const r of [...recent].sort((a, b) => b.at - a.at)) {
    if (r.at > current.at || current.at - r.at > windowMs) continue;
    const k = sourceKey(r.source);
    if (seen.has(k)) continue;
    seen.add(k); others.push(r.source);
  }
  return others.length > 0 ? { otherSources: others, windowMs } : null;
}
