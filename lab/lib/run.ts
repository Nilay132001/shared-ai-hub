// lab/lib/run.ts
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { readLog, type HookRecord } from './record.ts';

export interface RunOpts {
  cmd: string; args: string[]; cwd: string; env: Record<string, string | undefined>; timeoutMs: number; log: string;
  trigger?: { when: (rs: HookRecord[]) => boolean; action: 'sigterm' | 'sigkill' | 'callback'; callback?: () => void };
}
export interface RunResult {
  exitCode: number | null; signal: string | null; stdout: string; stderr: string; durationMs: number;
  triggered: boolean; triggeredAt: number | null; transcriptGrowth: { path: string; t: number; size: number }[];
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

    const poll = setInterval(() => {
      const { records } = readLog(o.log);
      for (const p of new Set(records.map((r) => r.transcriptPath).filter((x): x is string => !!x))) {
        if (!existsSync(p)) continue;
        const size = statSync(p).size;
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
      killGroup('SIGKILL'); // leftovers of the app's own process group
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ exitCode: code, signal, stdout, stderr, durationMs: Date.now() - t0, triggered, triggeredAt, transcriptGrowth: growth });
    };
    child.on('exit', (code, signal) => { setTimeout(() => finish(code, signal), 2000); });
    child.on('close', (code, signal) => finish(code, signal));
  });
}
