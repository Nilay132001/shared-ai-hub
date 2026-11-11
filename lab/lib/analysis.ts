// lab/lib/analysis.ts
import type { HookRecord } from './record.ts';

export function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

export function stats(xs: number[]): { n: number; p50: number; p95: number; p99: number; max: number } {
  return { n: xs.length, p50: percentile(xs, 50), p95: percentile(xs, 95), p99: percentile(xs, 99), max: xs.length ? Math.max(...xs) : 0 };
}

export interface EventSummary { count: number; session: boolean; transcript: string; tools: string[]; statuses: string[]; p50: number; p95: number; shape: string[] }
export interface Summary { events: Record<string, EventSummary>; blocked: number }

export function summarize(rs: HookRecord[]): Summary {
  const by = new Map<string, HookRecord[]>();
  for (const r of rs) by.set(r.event, [...(by.get(r.event) ?? []), r]);
  const events: Record<string, EventSummary> = {};
  for (const [e, list] of by) {
    const durs = list.map((x) => x.durMs);
    events[e] = {
      count: list.length,
      session: list.every((x) => x.session),
      transcript: [...new Set(list.map((x) => x.transcript))].join('|'),
      tools: [...new Set(list.map((x) => x.tool).filter(Boolean))].sort(),
      statuses: [...new Set(list.map((x) => x.status).filter(Boolean))].sort(),
      p50: percentile(durs, 50),
      p95: percentile(durs, 95),
      shape: [...new Set(list.flatMap((x) => x.shape))].sort(),
    };
  }
  return { events, blocked: rs.filter((x) => x.blocked).length };
}

// Resolution is the runner's 100 ms poll interval.
export function transcriptLatency(rs: HookRecord[], growth: { path: string; t: number; size: number }[]): number[] {
  const out: number[] = [];
  for (const post of rs.filter((x) => (x.event === 'PostToolUse' || x.event === 'postToolUse') && x.transcriptPath)) {
    const next = growth.find((g) => g.path === post.transcriptPath && g.t >= post.t);
    if (next) out.push(next.t - post.t);
  }
  return out;
}
