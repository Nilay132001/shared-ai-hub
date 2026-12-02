// packages/daemon/src/ledger/service.ts — M8 Task 8.6: the ledger's daemon-side entry points over the merged M3–M7 code
// (contract m8-ledger.md §1, §2a, §5, §6). What is wired here:
//   - `ledgerSink`: M8's `ContentSink` (`m8-ledger`) for M5's applyTaint / purgeContent / enforceGate /
//     ingestSessionContent; registered in `security/sinks.ts` (`contentSinks()`), the one list both aihubd and the CLI use.
//   - `toExtractRecord`: the `ExtractRecord` port over M4's real `AdapterItem` (id = `source.sourceKey` = M3 `records.record_id`).
//   - `LedgerService`: task resolution (ambiguous → nothing appended, never a guess), idempotent extraction, diffs per
//     agent turn, work-item re-derivation, Cursor terminal exit codes, git commits (read-only).
//   - `confirmFromCli`: `aihub confirm ITEM` in the CLI process (direct DB, M6 `human.ts` pattern), never a socket method.
// Not wired (named in docs/m8-report.md): no reconciler hook calls `onRecords` (M4/M5 reconciler exposes none), no M10
// socket/MCP handlers (`task_status`, `get_plan`, `record_decision`, `resolve_item`), no `aihub confirm` CLI command
// (packages/cli is M10's).
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { source } from '../../../core/src/contracts/ledger.ts';
import type { LedgerItemV1 } from '../../../core/src/contracts/ledger.ts';
import { resolveTask, ticketKeys } from '../../../core/src/contracts/task.ts';
import type { TaskKey, TaskResolution, TicketFrom } from '../../../core/src/contracts/task.ts';
import { consumeHumanApproval } from '../../../core/src/security/approval.ts';
import type { Approve } from '../../../core/src/security/approval.ts';
import { redactForRelease } from '../../../core/src/redact.ts';
import type { RedactContext } from '../../../core/src/redact.ts';
import type { App, TaskId, Ulid } from '../../../core/src/types.ts';
import type { AdapterItem } from '../adapters/record.ts';
import { openDb } from '../db.ts';
import { MIGRATIONS } from '../schema.ts';
import type { Migration } from '../schema.ts';
import { confirmItem } from './decisions.ts';
import type { Clock } from './decisions.ts';
import { extractCommits, extractDiff, extractFromRecords } from './extract.ts';
import type { ExtractContext, ExtractRecord } from './extract.ts';
import { LedgerError, LedgerStore } from './store.ts';
import type { LedgerPorts } from './store.ts';
import { toolCallWorkItem } from './work-items.ts';
import type { ToolCallFacts } from './work-items.ts';

export { ledgerSink } from './sink.ts';

/** M4 `AdapterItem` → the extractor port. `tainted` comes from M5 (`records.tainted` / the session's taint state);
 *  `output` is M4's transient tool output (memory only, never stored). */
export function toExtractRecord(item: AdapterItem, tainted: boolean): ExtractRecord {
  const r = item.record;
  return {
    id: r.source.sourceKey, app: r.app, sessionId: r.sessionId, at: r.at, kind: r.kind, text: r.text,
    tool: r.tool ? { toolUseId: r.tool.toolUseId, name: r.tool.name, command: r.tool.command, paths: [...r.tool.paths] } : null,
    result: r.result ? { toolUseId: r.result.toolUseId, exitCode: r.result.exitCode, isError: r.result.isError,
      interrupted: r.result.interrupted, testSummary: r.result.testSummary } : null,
    plan: r.plan ? { format: r.plan.format, path: r.plan.path, steps: r.plan.steps.map((s) => ({ ...s })) } : null,
    tainted, output: item.transient.toolOutput,
  };
}

/** Read-only git: commits in `<since>..HEAD` (or the last `limit` when `since` is null). Never writes to the repo. */
export function gitCommitsSince(root: string, since: string | null, limit = 200): { sha: string; subject: string; at: number }[] {
  if (since !== null && !/^[0-9a-f]{7,64}$/.test(since)) throw new Error('gitCommitsSince: since must be a hex commit id');
  const opts = since ? [] : ['-n', String(limit)];
  const range = since ? [`${since}..HEAD`] : ['HEAD'];
  const out = execFileSync('git', ['-C', root, 'log', '--no-ext-diff', '--no-textconv', '--format=%H%x00%ct%x00%s', ...opts, '--end-of-options', ...range], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return out.split('\n').filter((l) => l !== '').map((l) => { const [sha, ct, subject] = l.split('\0'); return { sha, subject: subject ?? '', at: Number(ct) * 1000 }; }).reverse();
}

export interface LedgerServiceDeps {
  store: LedgerStore;
  clock: Clock;
  /** M5 binding per session: may this session's content be stored (project access, gate, taint state)? */
  contentAllowed(app: App, sessionId: string): boolean;
  /** M5's redaction context: every stored ledger text goes through `redactForRelease`, as M5's own record storage does. */
  redactCtx: RedactContext;
  ticketPrefixes?: readonly string[];
}

export type RecordsOutcome =
  | { kind: 'appended'; task: TaskId; opened: boolean; inserted: number }
  | { kind: 'ambiguous'; resolution: Extract<TaskResolution, { kind: 'ambiguous' }> };

export class LedgerService {
  private readonly d: LedgerServiceDeps;
  /** Ambiguities waiting for the user (per worktree): shown by M9/M10/M13, never resolved here. */
  private readonly pending = new Map<string, Extract<TaskResolution, { kind: 'ambiguous' }>>();
  constructor(d: LedgerServiceDeps) { this.d = d; }

  pendingAmbiguity(worktree: string) { return this.pending.get(worktree) ?? null; }

  /** The extractor context: redaction is always M5's `redactForRelease` (never a caller-supplied function). */
  private ctx(task: TaskId, contentAllowed: boolean): ExtractContext {
    const redactCtx = this.d.redactCtx;
    return { task, now: this.d.clock.now(), newId: () => this.d.clock.newId(), contentAllowed,
      redact(text: string): string { return redactForRelease(text, redactCtx).text; } };
  }

  /** (a) The task of a worktree for these ticket inputs: prompt keys must be the CURRENT prompt's only. */
  currentTask(key: TaskKey, inputs: { commitSubjects?: readonly string[]; prompt?: string | null } = {}): TaskResolution {
    const opts = { prefixes: this.d.ticketPrefixes };
    const tickets: { key: string; from: TicketFrom }[] = [
      ...(key.branch ? ticketKeys(key.branch, 'branch', opts).map((k) => ({ key: k, from: 'branch' as const })) : []),
      ...(inputs.commitSubjects ?? []).flatMap((s) => ticketKeys(s, 'commit', opts).map((k) => ({ key: k, from: 'commit' as const }))),
      ...(inputs.prompt ? ticketKeys(inputs.prompt, 'prompt', opts).map((k) => ({ key: k, from: 'prompt' as const })) : []),
    ];
    return resolveTask({ key, tickets }, this.d.store.tasksOf(key.worktree));
  }

  /** (a)+(b) A session's new records: resolve the task (`new` opens one, `resolved` appends, `ambiguous` appends
   *  NOTHING and is kept for the user), then insert the extractor output with `insertOnce`, in record order. */
  onRecords(key: TaskKey, app: App, sessionId: string, records: readonly ExtractRecord[],
            commits: readonly { sha: string; subject: string; at: number }[] = []): RecordsOutcome {
    const allowed = this.d.contentAllowed(app, sessionId);
    // A metadata-only session's prompt text is never read, not even for ticket keys (review M4).
    const lastPrompt = allowed ? [...records].reverse().find((r) => r.kind === 'user_prompt' && !r.tainted) : undefined;
    const res = this.currentTask(key, { commitSubjects: commits.map((c) => c.subject), prompt: lastPrompt?.text ?? null });
    if (res.kind === 'ambiguous') { this.pending.set(key.worktree, res); return { kind: 'ambiguous', resolution: res }; }
    this.pending.delete(key.worktree);
    let task: TaskId, opened = false;
    if (res.kind === 'new') {
      task = this.d.clock.newId() as unknown as TaskId;
      // The ticket keeps a link to where it came from (review M3): the prompt record or the commit; a branch has none.
      const opts = { prefixes: this.d.ticketPrefixes };
      const t = res.ticket;
      const from = t === null ? null : t.from === 'prompt' && lastPrompt
        ? source('record', { app, sessionId, recordId: lastPrompt.id, at: lastPrompt.at })
        : t.from === 'commit' ? ((c) => (c ? source('commit', { commit: c.sha, at: c.at }) : null))(commits.find((c) => ticketKeys(c.subject, 'commit', opts).includes(t.key)))
        : null;
      this.d.store.openTask(task, res.key, t ? { ...t, source: from } : null, this.d.clock.now());
      opened = true;
    } else task = res.task.id;
    let inserted = 0;
    for (const i of extractFromRecords(records, this.ctx(task, allowed))) if (this.d.store.insertOnce(i).inserted) inserted++;
    return { kind: 'appended', task, opened, inserted };
  }

  /** (c) One diff item per agent turn: attributions grouped by the first turn end (`Stop` time) at or after them;
   *  attributions after the last turn end wait for the next call. A group already recorded is not recorded again. */
  onAttributions(task: TaskId, atts: readonly AttributionV1[], turnEnds: readonly number[]): LedgerItemV1[] {
    const ends = [...turnEnds].sort((a, b) => a - b);
    const groups = new Map<number, AttributionV1[]>();
    for (const a of atts) { const e = ends.find((t) => t >= a.at); if (e !== undefined) groups.set(e, [...(groups.get(e) ?? []), a]); }
    const seen = new Set(this.d.store.items(task).filter((i) => i.body.kind === 'diff')
      .flatMap((i) => (i.body.kind === 'diff' ? [[...i.body.attributions].sort().join(',')] : [])));
    const out: LedgerItemV1[] = [];
    for (const [, g] of [...groups].sort((x, y) => x[0] - y[0])) {
      if (seen.has(g.map((a) => a.id).sort().join(','))) continue;
      const it = extractDiff(g, this.ctx(task, false));
      if (it) out.push(this.d.store.insert(it));
    }
    return out;
  }

  /** Commits (read-only git): recorded; idempotent by sha. */
  onCommits(task: TaskId, commits: readonly { sha: string; subject: string; at: number }[], contentAllowed: boolean): number {
    let n = 0;
    for (const i of extractCommits(commits, this.ctx(task, contentAllowed))) if (this.d.store.insertOnce(i).inserted) n++;
    return n;
  }

  /** (d) Re-derive a tool-call work item from new evidence: a NEW inferred item supersedes the current one when the
   *  state or its reasons changed (a resolution is carried over); unchanged evidence writes nothing. */
  rederiveWorkItem(prevId: Ulid, f: ToolCallFacts, relPath: string | null): LedgerItemV1 | null {
    const prev = this.d.store.getItem(prevId);
    if (!prev || prev.body.kind !== 'work-item') throw new LedgerError('not-a-work-item', 'only work items can be re-derived');
    const next = toolCallWorkItem(f, this.ctx(prev.task, false), relPath);
    if (next.body.kind !== 'work-item') return null;
    if (next.body.state === prev.body.state && next.body.because.join() === prev.body.because.join()) return null;
    return this.d.store.insert({ ...next, supersedes: prev.id, body: { ...next.body, resolution: prev.body.resolution } });
  }

  /** (f) Cursor: M4 `readTerminal(rel)` gives terminal commands with exit codes. A test command found there supersedes
   *  the transcript-only `test-run` item (exitCode null) of the same command, adding the terminal file as a record link.
   *  The terminal command is redacted the same way as the stored one before comparing (review M2). Items whose command
   *  text was withheld (tainted / metadata only) cannot be matched and stay as they are (fail-safe: no exit code). */
  onCursorTerminal(task: TaskId, sessionId: string, rel: string, commands: readonly { command: string; exitCode: number | null }[]): LedgerItemV1[] {
    const out: LedgerItemV1[] = [];
    for (const it of this.d.store.current(task)) {
      if (it.body.kind !== 'test-run' || it.body.exitCode !== null || it.body.command === null) continue;
      if (!it.sources.some((s) => s.app === 'cursor' && s.sessionId === sessionId)) continue;
      const cmd = it.body.command.trim();
      const ctx = this.ctx(task, true);
      const n = commands.findIndex((c) => c.exitCode !== null && ctx.redact(c.command).trim() === cmd);
      if (n < 0) continue;
      const at = this.d.clock.now();
      out.push(this.d.store.insert({ ...it, id: this.d.clock.newId(), createdAt: at, supersedes: it.id,
        sources: [...it.sources, source('record', { app: 'cursor', sessionId, recordId: `terminal:${rel}#${n}`, at: null })],
        body: { ...it.body, exitCode: commands[n].exitCode } }));
    }
    return out;
  }
}

export class CliLedgerError extends Error {}

/** (g) `aihub confirm ITEM`, in the CLI process: opens the hub DB directly (refuses when aihubd has not created it or
 *  the schema version differs; only aihubd migrates), shows the item, asks `approve('confirm')` (production: M5
 *  `processApprove`, built from this process; an agent context, no TTY or the MCP surface is refused) and passes the
 *  token with M5's `consumeHumanApproval` to `confirmItem`. Never exposed as a socket or MCP method. */
export function confirmFromCli(hubHome: string, itemId: string, approve: Approve, print: (line: string) => void,
                               o: { migrations?: readonly Migration[]; now?: () => number; newId: () => Ulid }): LedgerItemV1 {
  const migrations = o.migrations ?? MIGRATIONS;
  const want = migrations[migrations.length - 1].version;
  const file = join(hubHome, 'db', 'aihub.sqlite');
  if (!existsSync(file)) throw new CliLedgerError('no hub database yet: start aihubd first');
  const probe = new DatabaseSync(file, { readOnly: true });
  let have: number;
  try { have = (probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; } finally { probe.close(); }
  if (have !== want) throw new CliLedgerError(`hub database schema v${have}, this aihub expects v${want}`);
  const db = openDb(file, migrations);
  try {
    const ports: LedgerPorts = { releaseTaskPins: () => { throw new CliLedgerError('confirm never closes a task'); } };
    const store = new LedgerStore(db, ports);
    const item = store.getItem(itemId);
    if (!item) throw new LedgerError('not-found', 'no such item');
    const title = item.body.kind === 'work-item' ? item.body.title : item.kind;
    print(`item ${item.id} (${item.kind}, ${item.provenance}): ${title}`);
    if (item.provenance === 'recorded') throw new LedgerError('already-recorded', 'item is already recorded');
    const a = approve('confirm');
    if (!a.ok) throw new LedgerError('not-approved', `confirmation refused: ${a.error}`);
    return confirmItem(store, { now: o.now ?? Date.now, newId: o.newId }, consumeHumanApproval, a.value, item.id as Ulid);
  } finally { db.close(); }
}
