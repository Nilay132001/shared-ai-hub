// packages/core/src/security/layers.ts — Task 5.8: defense in depth for restricted projects (spec §7.4). Each layer is
// reported separately; a restricted project whose required app-control (L2) or OS-isolation (L3) layer is not verified
// active is `hooks-only (not isolated)`, never labelled protected. Required layers are declared in `config/layers.json`
// (strict); observed status comes from checks (M9 9.9, M12), never from the declaration. Contract: m5-policy.md §8.
import type { AccessLevel, App } from '../types.ts';
import { APPS, isApp } from '../types.ts';
import type { Result } from './common.ts';
import { err, exactKeys, isSafeInt, ok } from './common.ts';

export type Layer = 'L1-hooks' | 'L2-app-controls' | 'L3-os-isolation' | 'L4-hub-controls';
export const LAYERS: readonly Layer[] = Object.freeze(['L1-hooks', 'L2-app-controls', 'L3-os-isolation', 'L4-hub-controls']);
const isLayer = (x: unknown): x is Layer => typeof x === 'string' && (LAYERS as readonly string[]).includes(x);

export interface LayerStatus { layer: Layer; app: App | null; status: 'active' | 'missing' | 'unknown'; checkedAt: number | null;
                               evidence: string }
export interface ProjectLayersV1 { v: 1; projectRoot: string; required: Layer[]; observed: LayerStatus[] }
export type IsolationLabel = 'not-restricted' | 'isolated' | 'hooks-only (not isolated)';

export const LAYERS_FILE = 'layers.json';
const PER_APP: readonly Layer[] = ['L2-app-controls'];

/** `config/layers.json`: `{v:1, projects:[{root, required[]}]}`. Absent file → no declarations (callers pass an empty map). */
export function parseLayersFile(text: string): Result<Map<string, Layer[]>, 'invalid'> {
  let x: unknown;
  try { x = JSON.parse(text); } catch { return err('invalid', 'not JSON'); }
  if (!exactKeys(x, ['v', 'projects']) || x.v !== 1 || !Array.isArray(x.projects)) return err('invalid', 'top level');
  const m = new Map<string, Layer[]>();
  for (const p of x.projects) {
    if (!exactKeys(p, ['root', 'required']) || typeof p.root !== 'string' || !p.root.startsWith('/')) return err('invalid', 'project');
    if (!Array.isArray(p.required) || !p.required.every(isLayer) || m.has(p.root)) return err('invalid', 'required');
    m.set(p.root, [...new Set(p.required as Layer[])]);
  }
  return ok(m);
}

/**
 * Cursor's L2 status is BLOCKED (Cursor M0 read-denial and workspace-trust phases not run): it is forced to `unknown`
 * whatever a check reports, so a project Cursor can open is never `isolated` through Cursor's own controls.
 */
export function effectiveStatus(s: LayerStatus): LayerStatus['status'] {
  if (s.layer === 'L2-app-controls' && s.app === 'cursor') return 'unknown';
  if (s.status === 'active' && (s.checkedAt === null || !isSafeInt(s.checkedAt) || s.evidence === '' || /declared only/i.test(s.evidence))) {
    return 'unknown';   // "declared only" never counts as active
  }
  return s.status;
}

function activeFor(p: ProjectLayersV1, layer: Layer, app: App): boolean {
  return p.observed.some((s) => s.layer === layer && (PER_APP.includes(layer) ? s.app === app : s.app === null || s.app === app)
    && effectiveStatus(s) === 'active');
}

/** `apps` = every app INSTALLED (M12), not the project's providers: any installed app can open the project's files.
 *  Defaults to all three (review Minor 4). */
export function isolationLabel(p: ProjectLayersV1, access: AccessLevel, apps: readonly App[] = APPS): IsolationLabel {
  if (access !== 'restricted') return 'not-restricted';
  if (apps.length === 0 || !apps.every(isApp)) return 'hooks-only (not isolated)';
  const realLayers = p.required.filter((l) => l === 'L2-app-controls' || l === 'L3-os-isolation');
  if (realLayers.length === 0) return 'hooks-only (not isolated)';
  for (const app of apps) {
    if (!p.required.every((l) => activeFor(p, l, app))) return 'hooks-only (not isolated)';
    if (!realLayers.some((l) => activeFor(p, l, app))) return 'hooks-only (not isolated)';
  }
  return 'isolated';
}

/** One line per layer and app, then the label. The word protected never appears in it (tested). */
export function layerReport(p: ProjectLayersV1, access: AccessLevel, apps: readonly App[] = APPS): string {
  const lines: string[] = [];
  for (const layer of LAYERS) {
    const req = p.required.includes(layer) ? 'required' : 'optional';
    const targets: (App | null)[] = PER_APP.includes(layer) ? [...apps] : [null];
    for (const app of targets) {
      // a whole-project layer reads its app-less observation first, then the least favourable per-app one
      const s = app !== null ? p.observed.find((o) => o.layer === layer && o.app === app)
        : p.observed.find((o) => o.layer === layer && o.app === null)
          ?? [...p.observed].filter((o) => o.layer === layer).sort((a, b) => (effectiveStatus(a) === 'active' ? 1 : 0) - (effectiveStatus(b) === 'active' ? 1 : 0))[0];
      const st = s === undefined ? 'unknown' : effectiveStatus(s);
      const blocked = layer === 'L2-app-controls' && app === 'cursor' ? ' (BLOCKED: Cursor M0 phases not run)' : '';
      lines.push(`${layer}${app ? ` [${app}]` : ''}: ${st} (${req})${blocked}`);
    }
  }
  lines.push(`isolation: ${isolationLabel(p, access, apps)}`);
  return lines.join('\n');
}
