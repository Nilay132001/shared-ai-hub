// packages/fixtures/src/marker.ts — writes the synthetic-store marker (format: packages/core/src/contracts/synthetic-store.ts).
import { formatSyntheticMarker, SYNTHETIC_MARKER_FILE } from '../../core/src/contracts/synthetic-store.ts';
import { writeInside } from './tree.ts';

export function writeSyntheticMarker(root: string, m: { generator: string; seed: number }): void {
  writeInside(root, SYNTHETIC_MARKER_FILE, formatSyntheticMarker(m));
}
