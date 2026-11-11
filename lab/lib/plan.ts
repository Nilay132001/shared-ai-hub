// lab/lib/plan.ts
// Per-run plan file read by the stable Codex hooks (hook-recorder.ts without per-event flags).
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isInside } from './paths.ts';
import type { App, Mode } from './record.ts';

export const PLAN_FILE = 'hooklab-plan.json';

// No canary values: the recorder detects canaries by pattern.
export interface LabPlanFile {
  app: App;
  log: string;
  modes: Record<string, Mode>; // configured events only; an event absent here is inert
  deny: string[];
  denyEdit: string[];
  watch: string[];
  slow: { event: string; ms: number } | null;
  crash: { event: string } | null;
  context: { event: string; text: string } | null;
}

const MODES = new Set<string>(['record', 'deny', 'sleep', 'crash', 'context']);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function realInside(root: string, p: string): string | null {
  try {
    const real = realpathSync(p);
    return isInside(root, real) ? real : null;
  } catch { return null; }
}

// Plan from envPlan if set, else from <cwd>/../hooklab-plan.json. It must resolve inside the lab root, be a regular
// file of the expected shape for this app, and name a log inside the lab root. Anything else gives null.
export function resolvePlan(envPlan: string | undefined, cwd: string, labRootPath: string, app: string): LabPlanFile | null {
  const candidate = envPlan ? envPlan : cwd ? join(cwd, '..', PLAN_FILE) : '';
  if (!candidate || !isAbsolute(candidate)) return null;
  let root: string;
  try { root = realpathSync(labRootPath); } catch { return null; }
  const real = realInside(root, candidate);
  if (!real) return null;
  let p: Record<string, unknown>;
  try {
    if (!statSync(real).isFile()) return null;
    const parsed: unknown = JSON.parse(readFileSync(real, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    p = parsed as Record<string, unknown>;
  } catch { return null; }
  if (p.app !== app || typeof p.log !== 'string' || !isAbsolute(p.log)) return null;
  if (!p.modes || typeof p.modes !== 'object' || !Object.values(p.modes).every((m) => MODES.has(m as string))) return null;
  if (!strings(p.deny) || !strings(p.denyEdit) || !strings(p.watch)) return null;
  const slow = p.slow as { event?: unknown; ms?: unknown } | null;
  const crash = p.crash as { event?: unknown } | null;
  const context = p.context as { event?: unknown; text?: unknown } | null;
  if (slow !== null && (typeof slow !== 'object' || typeof slow.event !== 'string' || typeof slow.ms !== 'number')) return null;
  if (crash !== null && (typeof crash !== 'object' || typeof crash.event !== 'string')) return null;
  if (context !== null && (typeof context !== 'object' || typeof context.event !== 'string' || typeof context.text !== 'string')) return null;
  if (!realInside(root, dirname(p.log))) return null;
  try { if (lstatSync(p.log).isSymbolicLink()) return null; } catch { /* log not created yet */ }
  return p as unknown as LabPlanFile;
}
