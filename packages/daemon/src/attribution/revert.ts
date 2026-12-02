// packages/daemon/src/attribution/revert.ts — revert/undo detection (contract m7-attribution.md §2.2). Pure.
// A change is a revert when its content (git blob id) equals an older snapshot version V of the path, a later version
// W has a different blob, W was written by an AGENT (so a user undoing their own edit raises no alert), and W's
// source differs from the current change's source.
import type { AttributionSource } from '../../../core/src/contracts/attribution.ts';
import { sourceKey } from '../../../core/src/contracts/attribution.ts';

/** One known version of a path: from an M6 snapshot (`snapshot` set) or a previous attribution (`snapshot` null). */
export interface PathVersion { at: number; blob: string | null; snapshot: string | null; snapshotAt: number | null; source: AttributionSource | null }
const AGENT = new Set(['agent-edit-tool', 'agent-shell-window', 'agent-mcp']);
export interface RevertFinding { snapshot: string; snapshotAt: number; overwrote: AttributionSource }

export function detectRevert(current: { at: number; blob: string | null; source: AttributionSource },
                             history: readonly PathVersion[]): RevertFinding | null {
  if (current.blob === null) return null;
  const past = [...history].filter((v) => v.at < current.at).sort((a, b) => a.at - b.at);
  // newest older version V (from a snapshot) with the same content, followed by a different version W
  for (let i = past.length - 1; i >= 0; i--) {
    const v = past[i];
    if (v.blob !== current.blob || v.snapshot === null || v.snapshotAt === null) continue;
    const later = past.slice(i + 1).filter((w) => w.blob !== current.blob && w.source !== null);
    const w = later[later.length - 1];
    if (!w || w.source === null || !AGENT.has(w.source.kind)) continue;
    if (sourceKey(w.source) !== sourceKey(current.source)) return { snapshot: v.snapshot, snapshotAt: v.snapshotAt, overwrote: w.source };
  }
  return null;
}
