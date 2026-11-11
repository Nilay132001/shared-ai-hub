// lab/bench/run-bench.ts
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { stats } from '../lib/analysis.ts';
import { validateToken } from '../lib/paths.ts';

export interface BenchRow { runtime: string; payloadBytes: number; concurrency: number; n: number; p50: number; p95: number; p99: number; max: number; meets50msP99: boolean }
export const overBudget = (rows: BenchRow[]): BenchRow[] => rows.filter((r) => r.p99 > 50);

function once(cmd: string, args: string[], input: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const c = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    c.on('error', reject);
    c.on('close', () => resolve(Number(process.hrtime.bigint() - t0) / 1e6));
    c.stdin.end(input);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { run: { type: 'string' }, n: { type: 'string', default: '1000' } } });
  const run = validateToken('run id', values.run ?? '');
  const hub = fileURLToPath(new URL('../..', import.meta.url));
  const build = join(hub, '.lab-build');
  mkdirSync(build, { recursive: true });
  const stub = join(build, 'stub');
  execFileSync('swiftc', ['-O', join(hub, 'lab', 'bench', 'stub.swift'), '-o', stub]);
  const sink = join(build, 'bench-sink.log');
  writeFileSync(sink, '');
  const recorder = join(hub, 'lab', 'hook-recorder.ts');
  const runtimes: Record<string, [string, string[]]> = {
    'swift-stub': [stub, [sink]],
    'node-recorder': ['node', [recorder, '--app', 'claude', '--event', 'PreToolUse', '--log', sink]],
  };
  const n = Number(values.n);
  const rows: BenchRow[] = [];
  for (const [runtime, [cmd, args]] of Object.entries(runtimes)) {
    for (const payloadBytes of [1024, 1024 * 1024]) {
      const input = JSON.stringify({ tool_name: 'Write', tool_input: { content: 'x'.repeat(payloadBytes) } });
      for (const concurrency of [1, 10, 50]) {
        const durs: number[] = [];
        while (durs.length < n) durs.push(...(await Promise.all(Array.from({ length: concurrency }, () => once(cmd, args, input)))));
        const s = stats(durs.slice(0, n));
        rows.push({ runtime, payloadBytes, concurrency, ...s, meets50msP99: s.p99 <= 50 });
      }
    }
  }
  const out = join(hub, 'lab-results', run);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'bench.json'), JSON.stringify({ rows, overBudget: overBudget(rows) }, null, 2));
  console.log(`rows=${rows.length} over50ms=${overBudget(rows).length}`);
}
