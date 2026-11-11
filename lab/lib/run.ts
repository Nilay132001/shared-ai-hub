// lab/lib/run.ts
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { readLog, type HookRecord } from './record.ts';

export interface RunOpts {
  cmd: string; args: string[]; cwd: string; env: Record<string, string | undefined>; timeoutMs: number; log: string;
  trigger?: { when: (rs: HookRecord[]) => boolean; action: 'sigterm' | 'sigkill' | 'callback'; callback?: () => void };
}
export interface RunResult {
  exitCode: number | null; signal: string | null; stdout: string; stderr: string; durationMs: number;
  triggered: boolean; triggeredAt: number | null; transcriptGrowth: { path: string; t: number; size: number }[];
  survivors: number[]; error?: string;
}

export function runApp(o: RunOpts): Promise<RunResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(o.cmd, o.args, { cwd: o.cwd, env: o.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    let triggered = false;
    let triggeredAt: number | null = null;
    const growth: RunResult['transcriptGrowth'] = [];
    const lastSize = new Map<string, number>();
    const killGroup = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch { /* already gone */ } };

    // Every pid ever observed as a descendant of the app, so processes that left its group (setsid) can still be reaped.
    const known = new Set<number>();
    const snapshot = () => {
      const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
      if (r.status !== 0 || child.pid === undefined) return;
      const rows = r.stdout.split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter((x) => x.length === 2 && x.every(Number.isInteger));
      for (let grew = true; grew;) {
        grew = false;
        for (const [pid, ppid] of rows) {
          if (!known.has(pid) && pid !== child.pid && (ppid === child.pid || known.has(ppid))) { known.add(pid); grew = true; }
        }
      }
    };
    const poll = setInterval(() => {
      snapshot();
      const { records } = readLog(o.log);
      for (const p of new Set(records.map((r) => r.transcriptPath).filter((x): x is string => !!x))) {
        if (!existsSync(p)) continue;
        let size: number;
        try { size = statSync(p).size; } catch { continue; }
        const prev = lastSize.get(p);
        if (prev !== undefined && size !== prev) growth.push({ path: p, t: Date.now(), size });
        lastSize.set(p, size);
      }
      if (o.trigger && !triggered && o.trigger.when(records)) {
        triggered = true;
        triggeredAt = Date.now();
        if (o.trigger.action === 'callback') o.trigger.callback?.();
        else killGroup(o.trigger.action === 'sigterm' ? 'SIGTERM' : 'SIGKILL');
      }
    }, 100);

    const timer = setTimeout(() => killGroup('SIGKILL'), o.timeoutMs);
    let done = false;
    const finish = (code: number | null, signal: string | null) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      snapshot();
      killGroup('SIGKILL'); // leftovers of the app's own process group
      child.stdout.destroy();
      child.stderr.destroy();
      setTimeout(() => {
        const survivors: number[] = [];
        for (const pid of known) {
          try { process.kill(pid, 0); } catch { continue; }
          survivors.push(pid);
          try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
        }
        resolve({ exitCode: code, signal, stdout, stderr, durationMs: Date.now() - t0, triggered, triggeredAt, transcriptGrowth: growth, survivors });
      }, 200);
    };
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      resolve({ exitCode: null, signal: null, stdout, stderr, durationMs: Date.now() - t0, triggered, triggeredAt, transcriptGrowth: growth, survivors: [], error: String(e) });
    });
    child.on('exit', (code, signal) => { setTimeout(() => finish(code, signal), 2000); });
    child.on('close', (code, signal) => finish(code, signal));
  });
}
