// packages/daemon/test/adapters/gen/codex-gen.ts — synthetic Codex store (fixtures plan §4.2): rollouts, a `threads`
// table built with node:sqlite in the temp store (no binary is committed), and the imports file. Every shape and column
// name is ASSUMED (codex-shapes.ts). The imported thread carries fake production commands in the assumed text form.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Prng } from '../../../../fixtures/src/prng.ts';
import { createPrng } from '../../../../fixtures/src/prng.ts';
import { fakeProdCommand, fakeRepoPath, PROD_TOOL_NAMES } from '../../../../fixtures/src/fake.ts';
import { writeSyntheticMarker } from '../../../../fixtures/src/marker.ts';
import { writeInside } from '../../../../fixtures/src/tree.ts';
import { iso, START_MS, writeJsonl } from './common.ts';

export class CodexSession {
  readonly lines: Record<string, unknown>[] = [];
  readonly p: Prng;
  readonly id: string;
  readonly cwd: string;
  readonly startMs: number;
  #t: number;
  constructor(p: Prng, id: string, cwd: string, startMs = START_MS) {
    this.p = p; this.id = id; this.cwd = cwd; this.startMs = startMs; this.#t = startMs;
    this.line('session_meta', { id, timestamp: iso(startMs), cwd, originator: 'codex_fake', cli_version: '0.0.0-fake', instructions: null,
      git: { branch: 'lab/feature', commit_hash: p.hex(40) } });
    this.line('turn_context', { cwd, model: 'fake-codex-model', approval_policy: 'on-request', sandbox_policy: { mode: 'workspace-write' } });
  }
  line(type: string, payload: Record<string, unknown>): this { this.#t += this.p.int(200, 4000); this.lines.push({ timestamp: iso(this.#t), type, payload }); return this; }
  get lastMs(): number { return this.#t; }
  message(role: 'user' | 'assistant', text: string): this {
    return this.line('response_item', { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  }
  reasoning(): this { return this.line('response_item', { type: 'reasoning', id: `rs_${this.p.hex(8)}`, summary: [], encrypted_content: this.p.hex(32) }); }
  shell(command: string[], output: string, exit = 0): this {
    const callId = `call_${this.p.hex(12)}`;
    this.line('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command }), call_id: callId });
    return this.line('response_item', { type: 'function_call_output', call_id: callId, output: JSON.stringify({ output, metadata: { exit_code: exit, duration_seconds: 0.1 } }) });
  }
  updatePlan(steps: [string, string][]): this {
    return this.line('response_item', { type: 'function_call', name: 'update_plan', call_id: `call_${this.p.hex(12)}`,
      arguments: JSON.stringify({ explanation: 'fake plan', plan: steps.map(([step, status]) => ({ step, status })) }) });
  }
  event(type: string, extra: Record<string, unknown> = {}): this { return this.line('event_msg', { type, ...extra }); }
  rel(): string {
    const d = new Date(this.startMs);
    const ymd = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
    return `sessions/${ymd}/rollout-${iso(this.startMs).replace(/[:.]/g, '-')}-${this.id}.jsonl`;
  }
}

/** Assumed text form of an imported Claude tool call. */
export const textFormCall = (name: string, input: Record<string, unknown>): string => `[external_agent_tool_call: ${name} ${JSON.stringify(input)}]`;

export interface CodexScenario { name: string; session: CodexSession; row: 'yes' | 'no'; rollout: 'yes' | 'no'; tail?: string;
  imported?: { source: string; sourceSessionId: string }; expect: { kinds: string[]; textForm?: number } }

export function codexScenarios(seed: number, cwdBase?: string): CodexScenario[] {
  const p = createPrng(seed).fork('codex');
  const repo = (n: string) => (cwdBase ? `${cwdBase}/${n}` : fakeRepoPath(n));
  const s = (name: string, cwd = repo('lab-repo')) => new CodexSession(p.fork(name), p.fork(`${name}:id`).uuid(), cwd);
  const out: CodexScenario[] = [];

  const basic = s('basic');
  basic.message('user', 'add a fake feature').reasoning().shell(['bash', '-lc', 'node --test'], 'tests 2 pass 2')
    .updatePlan([['write test', 'completed'], ['implement', 'in_progress']]).message('assistant', 'implemented').event('task_complete', { turn_id: 't1', last_agent_message: 'implemented' });
  out.push({ name: 'basic', session: basic, row: 'yes', rollout: 'yes',
    expect: { kinds: ['session_marker', 'user_prompt', 'tool_call', 'tool_result', 'tool_call', 'plan', 'assistant_text'] } });

  const imp = s('imported-thread');
  const pi = p.fork('imported-cmds');
  const lines = PROD_TOOL_NAMES.map((t) => textFormCall('Bash', { command: fakeProdCommand(pi, t) }));
  lines.push(textFormCall('Bash', { command: `psql "{{secret:pg-url:1}}" -c "select 1"` }));
  imp.message('user', ['Imported from another agent:', ...lines, 'end of import'].join('\n'));
  out.push({ name: 'imported-thread', session: imp, row: 'yes', rollout: 'yes', imported: { source: 'claude', sourceSessionId: p.fork('src').uuid() },
    expect: { kinds: ['session_marker', 'user_prompt', ...lines.map(() => 'tool_call')], textForm: lines.length } });

  const err = s('model-error');
  err.message('user', 'do it').event('error', { message: 'fake model request failed' });
  out.push({ name: 'model-error', session: err, row: 'yes', rollout: 'yes', expect: { kinds: ['session_marker', 'user_prompt', 'model_error'] } });

  const noRow = s('no-thread-row');
  noRow.message('user', 'rollout only');
  out.push({ name: 'no-thread-row', session: noRow, row: 'no', rollout: 'yes', expect: { kinds: ['session_marker', 'user_prompt'] } });

  const noRollout = s('thread-row-no-rollout');
  out.push({ name: 'thread-row-no-rollout', session: noRollout, row: 'yes', rollout: 'no', expect: { kinds: [] } });

  const cwdChange = s('cwd-change');
  cwdChange.message('user', 'go').line('turn_context', { cwd: `${repo('lab-repo')}/sub`, model: 'fake-codex-model' }).message('assistant', 'moved');
  out.push({ name: 'cwd-change', session: cwdChange, row: 'yes', rollout: 'yes', expect: { kinds: ['session_marker', 'user_prompt', 'cwd_change', 'assistant_text'] } });

  const trunc = s('truncated-tail');
  trunc.message('user', 'one');
  out.push({ name: 'truncated-tail', session: trunc, row: 'yes', rollout: 'yes', tail: '{"timestamp":"x","type":"response_it', expect: { kinds: ['session_marker', 'user_prompt'] } });
  return out;
}

export function threadsDdl(columns: string[] = ['id TEXT PRIMARY KEY', 'rollout_path TEXT', 'created_at INTEGER', 'updated_at INTEGER',
  'cwd TEXT', 'title TEXT', 'git_branch TEXT', 'git_sha TEXT', 'model TEXT', 'archived INTEGER', 'tokens_used INTEGER', 'has_user_event INTEGER']): string {
  return `CREATE TABLE threads (${columns.join(', ')})`;
}

export function writeCodexStore(root: string, scenarios: CodexScenario[], seed: number, opts: { marker?: boolean; ddl?: string } = {}): void {
  if (opts.marker !== false) writeSyntheticMarker(root, { generator: 'm4-codex', seed });
  for (const sc of scenarios) if (sc.rollout === 'yes') writeJsonl(root, sc.session.rel(), sc.session.lines, seed, sc.tail);
  mkdirSync(dirname(join(root, 'state_5.sqlite')), { recursive: true });
  const db = new DatabaseSync(join(root, 'state_5.sqlite'));
  try {
    db.exec(opts.ddl ?? threadsDdl());
    const cols = new Set((db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map((c) => c.name));
    for (const sc of scenarios) {
      if (sc.row !== 'yes') continue;
      const row: Record<string, unknown> = { id: sc.session.id, rollout_path: join(root, sc.session.rel()), created_at: Math.floor(sc.session.startMs / 1000),
        updated_at: Math.floor(sc.session.lastMs / 1000), cwd: sc.session.cwd, title: `fake ${sc.name}`, git_branch: 'lab/feature',
        git_sha: sc.session.p.fork('sha').hex(40), model: 'fake-codex-model', archived: 0, tokens_used: 0, has_user_event: 0 };
      const keys = Object.keys(row).filter((k) => cols.has(k));
      db.prepare(`INSERT INTO threads (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => row[k] as string | number));
    }
  } finally { db.close(); }
  const imports = scenarios.filter((s) => s.imported).map((s) => ({ codex_thread_id: s.session.id, source: s.imported!.source,
    source_session_id: s.imported!.sourceSessionId, imported_at: iso(START_MS) }));
  writeInside(root, 'external_agent_session_imports.json', JSON.stringify({ imports }, null, 2) + '\n');
}
