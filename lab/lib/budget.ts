// lab/lib/budget.ts
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

interface BudgetFile { maxRuns: number; raises: { to: number; at: string }[]; runs: { app: string; scenario: string; at: string }[] }

function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  let fd = -1;
  for (let i = 0; i < 100 && fd < 0; i++) {
    try { fd = openSync(lock, 'wx'); } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
  }
  if (fd < 0) throw new Error(`budget file is locked (${lock}); if no lab run is active, report it to Nilay before removing it`);
  try { return fn(); } finally { closeSync(fd); unlinkSync(lock); }
}

export function reserveRun(file: string, app: string, scenario: string, o: { maxRuns: number; raiseTo?: number }): number {
  return withLock(file, () => {
    const b: BudgetFile = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as BudgetFile) : { maxRuns: o.maxRuns, raises: [], runs: [] };
    if (o.raiseTo !== undefined && o.raiseTo > b.maxRuns) {
      b.raises.push({ to: o.raiseTo, at: new Date().toISOString() });
      b.maxRuns = o.raiseTo;
    } else if (o.maxRuns > b.maxRuns) {
      throw new Error(`budget cap for this run id is ${b.maxRuns}; raising it needs --raise-budget after Nilay's go`);
    }
    const used = b.runs.filter((r) => r.app === app).length;
    if (used >= b.maxRuns) throw new Error(`model-call budget reached for ${app}: ${used}/${b.maxRuns} app launches in this run`);
    b.runs.push({ app, scenario, at: new Date().toISOString() });
    writeFileSync(file, JSON.stringify(b, null, 2)); // persisted BEFORE the launch, so a crash still counts
    return used + 1;
  });
}
