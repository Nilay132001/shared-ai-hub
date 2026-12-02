// packages/daemon/src/ledger/extract.ts — ledger items from normalised records, commits and attributions (master
// plan 8.3; contract m8-ledger.md §2). Pure. Requests, plans, test runs and commits are `recorded` from a primary
// source; plan steps are the agent's own claims (`declared`, P8); diffs are `recorded` only when every change was tied
// to a completed tool call (Pre + Post, no candidates), else `inferred`; work items are always `inferred`.
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { source } from '../../../core/src/contracts/ledger.ts';
import type { LedgerItemV1, PlanFormat, SourceLink } from '../../../core/src/contracts/ledger.ts';
import type { App, TaskId, Ulid } from '../../../core/src/types.ts';

/** The fields of an M4 `NormalisedRecord` (m4-records.md draft v1 §2) the extractors read, plus `tainted` from M5
 *  (`records.tainted`) and `output` = M4 `AdapterItem.transient.toolOutput` (memory only: never stored or logged; M4
 *  leaves `result.testSummary` null and M8 derives the summary line from this output). */
export interface ExtractRecord {
  id: string;                           // = M3 records.record_id (M4 source.sourceKey): the key retroactive taint joins on
  app: App; sessionId: string; at: number | null;
  kind: 'user_prompt' | 'assistant_text' | 'tool_call' | 'tool_result' | 'plan' | 'file_edit' | 'cwd_change'
      | 'subagent_summary' | 'model_error' | 'session_marker' | 'unknown';
  text: string | null;
  tool: { toolUseId: string | null; name: string; command: string | null; paths: string[] } | null;
  result: { toolUseId: string | null; exitCode: number | null; isError: boolean | null; interrupted: boolean; testSummary: string | null } | null;
  plan: { format: PlanFormat; path: string | null; steps: { text: string; status: 'pending' | 'in_progress' | 'completed' | null }[] } | null;
  tainted: boolean;
  output: string | null;
}
export interface ExtractContext {
  task: TaskId;
  now: number;                          // createdAt for new items
  newId(): Ulid;
  redact(text: string): string;         // M5 redaction entry point
  contentAllowed: boolean;              // M5 project policy: false → every free text is null (metadata only)
}

const TEST_COMMAND = /(^|[\s;&|(])((npm|pnpm|yarn|bun)\s+(run\s+)?test\b|node\s+--test\b|pytest\b|python3?\s+-m\s+(pytest|unittest)\b|go\s+test\b|swift\s+test\b|cargo\s+test\b|(npx\s+)?(jest|vitest|mocha)\b|sh\s+scripts\/check\.sh\b|make\s+(test|check)\b)/;
export const isTestCommand = (cmd: string): boolean => TEST_COMMAND.test(cmd);

const SUMMARY = [
  /\b\d+\s+(passed|passing|failed|failing|skipped|errors?)\b/i,   // pytest, mocha, jest, swift
  /^ℹ (pass|fail) \d+$/,                                          // node --test
  /^Tests?:\s+\d+/,                                               // jest / vitest "Tests: 3 passed"
  /^(ok|FAIL)\s+\S+/,                                              // go test
  /^test result: (ok|FAILED)\./,                                    // cargo test
  /\bTest run with \d+ tests?\b/,                                  // swift-testing
];
/** The test summary line of a tool output: the last line matching a known runner summary, ≤ 200 chars, or null. */
export function summaryLineOf(output: string | null): string | null {
  if (output === null) return null;
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  for (let i = lines.length - 1; i >= 0; i--) if (SUMMARY.some((re) => re.test(lines[i]))) return lines[i].slice(0, 200);
  return null;
}

const recSource = (r: ExtractRecord): SourceLink => source('record', { app: r.app, sessionId: r.sessionId, recordId: r.id, at: r.at });

function base(ctx: ExtractContext, kind: LedgerItemV1['kind'], provenance: LedgerItemV1['provenance'], sources: SourceLink[], tainted: string[]) {
  return { v: 1 as const, id: ctx.newId(), task: ctx.task, kind, provenance, sources, createdAt: ctx.now, supersedes: null,
    verifiedAgainst: null, taint: { tainted: tainted.length > 0, fromRecords: tainted } };
}
const textOf = (ctx: ExtractContext, text: string | null, tainted: boolean) =>
  text === null || tainted || !ctx.contentAllowed ? null : ctx.redact(text);

/** User requests (verbatim, redacted), plans and their steps, and test runs (command, exit code, summary line). */
export function extractFromRecords(records: readonly ExtractRecord[], ctx: ExtractContext): LedgerItemV1[] {
  const out: LedgerItemV1[] = [];
  const results = new Map<string, ExtractRecord>();
  for (const r of records) if (r.kind === 'tool_result' && r.result?.toolUseId) results.set(`${r.app}\0${r.sessionId}\0${r.result.toolUseId}`, r);
  for (const r of records) {
    const taint = r.tainted ? [r.id] : [];
    if (r.kind === 'user_prompt') {
      out.push({ ...base(ctx, 'user-request', 'recorded', [recSource(r)], taint), body: { kind: 'user-request', text: textOf(ctx, r.text, r.tainted) } });
    } else if (r.kind === 'plan' && r.plan) {
      const plan: LedgerItemV1 = { ...base(ctx, 'plan', 'recorded', [recSource(r)], taint),
        body: { kind: 'plan', format: r.plan.format, path: r.plan.path, steps: r.plan.steps.length } };
      out.push(plan);
      const said = source('declaration', { app: r.app, sessionId: r.sessionId, at: r.at });     // the agent's own claim
      r.plan.steps.forEach((s, index) => out.push({ ...base(ctx, 'plan-step', 'declared', [recSource(r), said], taint),
        body: { kind: 'plan-step', text: textOf(ctx, s.text, r.tainted), planId: plan.id, index, status: s.status } }));
    } else if (r.kind === 'tool_call' && r.tool?.command && isTestCommand(r.tool.command)) {
      const res = r.tool.toolUseId ? results.get(`${r.app}\0${r.sessionId}\0${r.tool.toolUseId}`) : undefined;
      const tainted = r.tainted || (res?.tainted ?? false);
      const t = [...taint, ...(res?.tainted ? [res.id] : [])];
      out.push({ ...base(ctx, 'test-run', 'recorded', res ? [recSource(r), recSource(res)] : [recSource(r)], t),
        body: { kind: 'test-run', command: textOf(ctx, r.tool.command, tainted),
          exitCode: res?.result?.exitCode ?? null,
          summaryLine: textOf(ctx, res?.result?.testSummary ?? summaryLineOf(res?.output ?? null), tainted) } });
    }
  }
  return out;
}

/** Commits (from git, read-only): recorded from the commit itself. */
export function extractCommits(commits: readonly { sha: string; subject: string; at: number }[], ctx: ExtractContext): LedgerItemV1[] {
  return commits.map((c) => ({ ...base(ctx, 'commit', 'recorded', [source('commit', { commit: c.sha, at: c.at })], []),
    body: { kind: 'commit' as const, sha: c.sha, subject: ctx.contentAllowed ? ctx.redact(c.subject) : null } }));
}

/** One diff item over a set of attributions: recorded only if every change is an exact match to a COMPLETED call
 *  (Pre and Post evidence) with no competing candidate; anything weaker makes the diff inferred. */
export function extractDiff(atts: readonly AttributionV1[], ctx: ExtractContext): LedgerItemV1 | null {
  if (atts.length === 0) return null;
  const allExact = atts.every((a) => a.confidence === 'exact' && a.source.kind === 'agent-edit-tool' && a.evidence.length >= 2 && a.candidates.length === 0);
  const sources: SourceLink[] = atts.map((a) => source('attribution', { attribution: a.id, at: a.at,
    app: 'app' in a.source ? a.source.app : null, sessionId: 'sessionId' in a.source ? a.source.sessionId : null }));
  if (allExact) for (const a of atts) sources.push(source('spool-event', { spoolEventId: a.evidence[0], at: a.at }));
  return { ...base(ctx, 'diff', allExact ? 'recorded' : 'inferred', sources, []),
    body: { kind: 'diff', paths: [...new Set(atts.map((a) => a.path))].sort(), attributions: atts.map((a) => a.id) } };
}
