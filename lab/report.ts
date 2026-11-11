// lab/report.ts
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { Summary } from './lib/analysis.ts';
import type { App } from './lib/record.ts';
import { classifyHooks, type RunEvidence } from './lib/classify.ts';
import { validateToken } from './lib/paths.ts';
import { EVENTS } from './configs.ts';
import type { BenchRow } from './bench/run-bench.ts';

// Results written after an analysis failure carry only the identity fields plus `analysisError`.
export interface LabResult {
  scenario: string; app: string; version: string; stage: string; summary?: Summary; check?: Record<string, unknown>;
  expects?: string[]; unsupportedEvents?: string[]; ran: boolean; exitCode?: number | null; signal?: string | null; corruptLines?: number;
  survivors?: number; error?: string | null; analysisError?: string; modelError?: string | null;
}

const APPS: App[] = ['claude', 'codex', 'cursor'];

function checksCell(r: LabResult): string {
  const entries = Object.entries({ ...(r.check ?? {}), ...(r.analysisError ? { analysisError: r.analysisError } : {}), ...(r.error ? { error: r.error } : {}) });
  return entries.length ? entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('; ').replace(/\|/g, '\\|') : 'no-check';
}

export function renderMatrix(results: LabResult[], bench: BenchRow[]): string {
  const eventsOf = (r: LabResult): NonNullable<LabResult['summary']>['events'] => r.summary?.events ?? {};
  const evidence = (app: App): RunEvidence[] => results.filter((r) => r.app === app && !r.analysisError).map((r) => ({
    scenario: r.scenario, expects: r.expects ?? [], unsupported: r.unsupportedEvents ?? [], ran: r.ran, modelFailed: !!r.modelError,
    events: Object.fromEntries(Object.entries(eventsOf(r)).map(([e, s]) => [e, { count: s.count, session: s.session }])),
  }));
  const status = Object.fromEntries(APPS.map((a) => [a, classifyHooks(EVENTS[a], evidence(a))]));
  const p95 = (a: App, e: string) => Math.max(0, ...results.filter((r) => r.app === a && eventsOf(r)[e]).map((r) => eventsOf(r)[e].p95));
  const allEvents = [...new Set(APPS.flatMap((a) => EVENTS[a]))].sort();
  const cell = (a: App, e: string) => {
    if (!EVENTS[a].includes(e) || !results.some((r) => r.app === a)) return '—';
    const s = status[a][e].status;
    return s.startsWith('confirmed') ? `${s} (p95 ${p95(a, e)} ms)` : s;
  };
  const lines = [
    '# Hook compatibility matrix', '',
    `Versions: ${APPS.map((a) => `${a} ${results.find((r) => r.app === a && r.ran)?.version ?? 'not run'}`).join('; ')}`, '',
    '## Hook status (unsupported · confirmed · confirmed-missing-fields · config-error · untriggered · not-exercised)', '',
    `| Event | ${APPS.join(' | ')} |`, '|---|---|---|---|',
    ...allEvents.map((e) => `| ${e} | ${APPS.map((a) => cell(a, e)).join(' | ')} |`), '',
    '## Scenario verdicts (inconclusive, invalid and denied-no-result-evidence are not passes)', '',
    '| Scenario | App | Ran | Exit | Signal | Survivors | Checks | Corrupt lines |', '|---|---|---|---|---|---|---|---|',
    ...results.map((r) => `| ${r.scenario} | ${r.app} | ${r.ran} | ${r.exitCode ?? '—'} | ${r.signal ?? '—'} | ${r.survivors ?? '—'} | ${
      checksCell(r)} | ${r.corruptLines ?? 0} |`), '',
    '## Hook process cost — rows over the 50 ms p99 target', '',
    ...bench.filter((b) => !b.meets50msP99).map((b) => `- ${b.runtime} payload ${b.payloadBytes} B × ${b.concurrency} concurrent: p50 ${b.p50} ms, p95 ${b.p95} ms, p99 ${b.p99} ms, max ${b.max} ms`),
    ...(bench.every((b) => b.meets50msP99) ? ['- none'] : []), '',
    'Transcript latency resolution: 100 ms (runner poll interval).',
  ];
  return lines.join('\n') + '\n';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { run: { type: 'string' } } });
  const dir = join(fileURLToPath(new URL('..', import.meta.url)), 'lab-results', validateToken('run id', values.run ?? ''));
  const results = readdirSync(dir).filter((f) => /^(claude|codex|cursor)-.*\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as LabResult);
  const benchFile = join(dir, 'bench.json');
  const bench = existsSync(benchFile) ? (JSON.parse(readFileSync(benchFile, 'utf8')).rows as BenchRow[]) : [];
  writeFileSync(join(dir, 'matrix.md'), renderMatrix(results, bench));
  console.log(join(dir, 'matrix.md'));
}
