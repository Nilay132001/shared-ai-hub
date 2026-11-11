// lab/lib/budget.ts
import { closeSync, existsSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

interface BudgetFile {
  caps: Record<string, number>;
  raises: { app: string; to: number; at: string }[];
  runs: { app: string; scenario: string; at: string }[];
}

const isCap = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0;

function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  let fd = -1;
  for (let i = 0; i < 100 && fd < 0; i++) {
    try { fd = openSync(lock, 'wx'); } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
  }
  if (fd < 0) throw new Error(`budget file is locked (${lock}); if no lab run is active, report it to Nilay before removing it`);
  try { return fn(); } finally { closeSync(fd); unlinkSync(lock); }
}

// Fail closed: a malformed budget file is an error, never "unlimited".
function load(file: string): BudgetFile | null {
  if (!existsSync(file)) return null;
  if (lstatSync(file).isSymbolicLink()) throw new Error(`budget file ${file} is a symlink; refusing to use it`);
  let b: unknown;
  try { b = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`budget file ${file} is not valid JSON; refusing to continue`); }
  const x = b as Partial<BudgetFile> | null;
  const caps = x?.caps;
  if (!x || typeof caps !== 'object' || caps === null || Array.isArray(caps) || !Object.values(caps).every(isCap)
    || !Array.isArray(x.runs) || !Array.isArray(x.raises)) {
    throw new Error(`budget file ${file} is malformed; refusing to continue`);
  }
  return x as BudgetFile;
}

// Read-only view of a budget file (null when absent). Fail closed like the reservation path.
export const readBudget = (file: string): BudgetFile | null => load(file);

// The cap rule shared by reserveRun and the dry-run planner. Pure: the caller decides whether to persist it.
export function resolveCap(existing: number | undefined, app: string, o: { maxRuns: number; raiseTo?: number }):
  { cap: number; raisedFrom: number | null } {
  const cap = existing ?? o.maxRuns; // fixed at this app's first reservation
  if (o.raiseTo !== undefined && o.raiseTo > cap) return { cap: o.raiseTo, raisedFrom: cap };
  if (o.maxRuns > cap) throw new Error(`budget cap for ${app} in this run id is ${cap}; raising it needs --raise-budget after Nilay's go`);
  return { cap, raisedFrom: null };
}

export function reserveRun(file: string, app: string, scenario: string, o: { maxRuns: number; raiseTo?: number }): number {
  if (!isCap(o.maxRuns) || (o.raiseTo !== undefined && !isCap(o.raiseTo))) throw new Error('maxRuns and raiseTo must be positive integers');
  return withLock(file, () => {
    const b: BudgetFile = load(file) ?? { caps: {}, raises: [], runs: [] };
    const { cap, raisedFrom } = resolveCap(b.caps[app], app, o);
    b.caps[app] = cap;
    if (raisedFrom !== null) b.raises.push({ app, to: cap, at: new Date().toISOString() });
    const used = b.runs.filter((r) => r.app === app).length;
    if (used >= b.caps[app]) throw new Error(`model-call budget reached for ${app}: ${used}/${b.caps[app]} app launches in this run`);
    b.runs.push({ app, scenario, at: new Date().toISOString() });
    // Persisted BEFORE the launch, so a crash still counts; temp file + rename so a crash never leaves a torn file.
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(b, null, 2), { flag: 'wx' });
    renameSync(tmp, file);
    return used + 1;
  });
}
