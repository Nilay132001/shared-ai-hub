// packages/daemon/src/takeover/briefing.ts — Task 9.5: briefing text (spec §6 "Briefing contents"; contracts §4).
// Built from a BriefingModel whose entries were already redacted (M5 redactForRelease) and filtered per entry by the
// caller's access decision (M5 decideAccess): 'content' → shown, 'metadata' → a withheld line, 'none' → omitted.
// A degraded briefing STARTS with the failed checks. No degraded or refused output says "handoff complete".
import type { ProvenanceKind, WorkItemState } from '../../../core/src/types.ts';
import {
  DEGRADED_PREFIX, type BriefingSection, type FreshnessResultV1, type HealthReportV1, type IsolationLabel, type LeaseResult,
  type TakeoverStatus,
} from '../../../core/src/contracts/takeover.ts';

export type Access = 'content' | 'metadata' | 'none';
export interface Entry {
  ref: string;                                  // detail-on-demand id (item:<id>, decision:<id>, test:last, …)
  text: string;                                 // already redacted
  provenance: ProvenanceKind | null;
  state?: WorkItemState;
  verified: { commit: string | null; at: number } | null;
  access: Access;
  withheldBecause?: string;                     // M5 reason code when access = 'metadata'
}
export interface BriefingModel {
  worktree: string; branch: string | null; head: string | null;
  task: { id: string | null; title: string; ticket: string | null } | null;
  health: HealthReportV1 | null;                // null for packets (pre-built; the hook adds its own header)
  freshness: FreshnessResultV1 | null;
  request: Entry | null; plan: Entry[]; items: Entry[]; decisions: Entry[]; changes: Entry[];
  tests: Entry | null; questions: Entry[];
  lease: LeaseResult | null; isolation: IsolationLabel | null; sources: Entry[];
}
export interface ComposeOptions { maxBytes: number; status: TakeoverStatus | 'packet' }
export interface Composed { text: string; bytes: number; sections: BriefingSection[]; refs: string[]; truncated: boolean;
  overflow: Entry[] }

export const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
export const short = (sha: string | null) => (sha === null ? '(none)' : sha.slice(0, 12));
export function iso(ms: number): string { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'); }

/** Cut to at most n UTF-8 bytes on a character boundary. */
export function cutUtf8(s: string, n: number): string {
  if (bytes(s) <= n) return s;
  let out = '';
  for (const ch of s) { if (bytes(out + ch) > n) break; out += ch; }
  return out;
}

const STATE_LABEL: Record<WorkItemState, string> = { done: 'done', 'probably-done': 'probably done', uncertain: 'UNCERTAIN', remaining: 'remaining' };

export function entryLine(e: Entry): string | null {
  if (e.access === 'none') return null;
  if (e.access === 'metadata') return `- [withheld: ${e.withheldBecause ?? 'policy'}] (ref ${e.ref})`;
  const tags: string[] = [];
  if (e.state) tags.push(STATE_LABEL[e.state]);
  if (e.provenance) tags.push(e.provenance);
  tags.push(e.verified ? `verified ${short(e.verified.commit)} @ ${iso(e.verified.at)}` : 'not verified');
  return `- [${tags.join(' | ')}] ${e.text.replace(/\s*\n\s*/g, ' ')} (ref ${e.ref})`;
}

function healthLines(h: HealthReportV1, status: TakeoverStatus | 'packet'): string[] {
  if (h.overall === 'ok' && status === 'complete') return [];
  const out = [`${DEGRADED_PREFIX} - failed: ${h.failed.length > 0 ? h.failed.join(', ') : 'see below'}`];
  for (const c of h.checks) if (c.status === 'failed') out.push(`${c.id}: ${c.reason} - ${c.evidence}`);
  return out;
}

export function composeBriefing(m: BriefingModel, o: ComposeOptions): Composed {
  const head: string[] = [];
  const sections: BriefingSection[] = [];
  if (m.health && (m.health.overall === 'degraded' || o.status !== 'complete')) {
    head.push(...healthLines(m.health, o.status));
    if (o.status === 'degraded' && m.health.overall === 'ok') head.push('handoff incomplete: lease, snapshot or audit step did not succeed (see result)');
    if (o.status === 'refused') head.push('takeover refused: no briefing content was released');
    sections.push('health');
  }
  if (o.status !== 'packet') {
    const title = m.task ? `${m.task.title}${m.task.ticket ? ` [${m.task.ticket}]` : ''}` : '(no task identified)';
    head.push(`${head.length === 0 ? 'AI Hub: ' : ''}Take Over briefing for ${m.worktree} (branch ${m.branch ?? '(detached)'}, HEAD ${short(m.head)}): ${title}`);
  } else if (m.task) {
    head.push(`Task: ${m.task.title}${m.task.ticket ? ` [${m.task.ticket}]` : ''} (branch ${m.branch ?? '(detached)'})`);
  }
  if (m.freshness) {
    const f = m.freshness;
    const line = `Freshness: ${f.status} (checked ${iso(f.checkedAt)} against ${short(f.against.head)}${f.checksNotRun.length ? `; not checked: ${f.checksNotRun.map((c) => `${c.check} (${c.reason})`).join(', ')}` : ''})`;
    head.push(line);
    for (const c of f.conflicts) head.push(`- conflict ${c.kind}: ${c.detail}`);
    sections.push('freshness');
  }
  if (o.status === 'refused') {
    const text = head.join('\n');
    return { text, bytes: bytes(text), sections, refs: [], truncated: false, overflow: [] };
  }
  const body: { section: BriefingSection; heading: string; entries: Entry[] }[] = [
    { section: 'request', heading: 'Your last request (verbatim):', entries: m.request ? [m.request] : [] },
    { section: 'plan', heading: 'Plan:', entries: m.plan },
    { section: 'items', heading: 'Items (uncertain first):', entries: [...m.items].sort((a, b) => rank(a) - rank(b)) },
    { section: 'decisions', heading: 'Decisions:', entries: m.decisions },
    { section: 'changes', heading: 'Uncommitted changes since the last confirmed point, by source:', entries: m.changes },
    { section: 'tests', heading: 'Last test run:', entries: m.tests ? [m.tests] : [] },
    { section: 'questions', heading: 'Open questions:', entries: m.questions },
    { section: 'sources', heading: 'Sources (detail on demand):', entries: m.sources },
  ];
  const tail: string[] = [];
  if (m.lease) {
    tail.push(m.lease.granted
      ? `Lease: now held by ${m.lease.holder.app} ${m.lease.holder.sessionId}${m.lease.previous ? ` (was ${m.lease.previous.app} ${m.lease.previous.sessionId})` : ''}`
      : `Lease: not transferred (${m.lease.reason})${m.lease.suggestion ? ` - ${m.lease.suggestion}` : ''}`);
    sections.push('lease');
  }
  if (m.isolation) {
    tail.push(`Isolation: ${m.isolation}${m.isolation === 'hooks-only (not isolated)' ? ' - hub hooks are warnings and basic protection only' : ''}`);
    sections.push('isolation');
  }
  const max = o.maxBytes;
  let text = cutUtf8(head.join('\n'), max);
  const refs: string[] = [];
  const overflow: Entry[] = [];
  const tailText = tail.length ? `\n${tail.join('\n')}` : '';
  const footerReserve = 200;
  for (const b of body) {
    const lines = b.entries.map((e) => [e, entryLine(e)] as const).filter((x): x is readonly [Entry, string] => x[1] !== null);
    if (lines.length === 0) continue;
    let headingAdded = false;
    for (const [e, line] of lines) {
      refs.push(e.ref);
      const add = `${headingAdded ? '' : `\n${b.heading}`}\n${line}`;
      if (bytes(text + add) + bytes(tailText) + footerReserve <= max) {
        text += add;
        if (!headingAdded) { headingAdded = true; sections.push(b.section); }
      } else overflow.push(e);
    }
  }
  if (bytes(text + tailText) <= max) text += tailText;
  if (overflow.length > 0) {
    let footer = `\n[+${overflow.length} more: call takeover_task or \`aihub show <ref>\` with: `;
    const ids: string[] = [];
    for (const e of overflow) { if (bytes(text + footer + ids.concat(e.ref).join(', ') + ']') > max) break; ids.push(e.ref); }
    footer += `${ids.join(', ')}${ids.length < overflow.length ? ', …' : ''}]`;
    text = cutUtf8(text + footer, max);
  }
  return { text, bytes: bytes(text), sections: dedupe(sections), refs, truncated: overflow.length > 0, overflow };
}

const ORDER: Record<WorkItemState, number> = { uncertain: 0, 'probably-done': 1, remaining: 2, done: 3 };
const rank = (e: Entry) => (e.state ? ORDER[e.state] : 4);
const dedupe = <T>(xs: T[]) => [...new Set(xs)];
