// packages/daemon/test/adapters/gen/claude-gen.ts — synthetic Claude Code store (fixtures plan §4.1). Record shapes come
// from claude-shapes.ts (vendored-parser / assumed), never from a real transcript; all values are fake.
import type { Prng } from '../../../../fixtures/src/prng.ts';
import { createPrng } from '../../../../fixtures/src/prng.ts';
import { FAKE_HOME, fakeProdCommand, fakeRepoPath } from '../../../../fixtures/src/fake.ts';
import { writeSyntheticMarker } from '../../../../fixtures/src/marker.ts';
import { claudeDir, iso, START_MS, writeJsonl } from './common.ts';

export class ClaudeSession {
  readonly lines: Record<string, unknown>[] = [];
  #t: number;
  #parent: string | null = null;
  #cwd: string;
  #sidechain = false;
  readonly p: Prng;
  readonly sessionId: string;
  constructor(p: Prng, sessionId: string, cwd: string, startMs = START_MS) { this.p = p; this.sessionId = sessionId; this.#t = startMs; this.#cwd = cwd; }
  get cwd(): string { return this.#cwd; }
  setCwd(cwd: string): this { this.#cwd = cwd; return this; }
  sidechain(on: boolean): this { this.#sidechain = on; return this; }
  private head(type: string): Record<string, unknown> {
    this.#t += this.p.int(200, 5000);
    const uuid = this.p.uuid();
    const h = { type, uuid, parentUuid: this.#parent, timestamp: iso(this.#t), sessionId: this.sessionId, cwd: this.#cwd,
      gitBranch: 'lab/feature', version: '0.0.0-fake', isSidechain: this.#sidechain, userType: 'external' };
    this.#parent = uuid;
    return h;
  }
  user(text: string): this { this.lines.push({ ...this.head('user'), message: { role: 'user', content: text } }); return this; }
  assistant(blocks: Record<string, unknown>[]): this {
    this.lines.push({ ...this.head('assistant'), requestId: `req_${this.p.hex(12)}`,
      message: { id: `msg_${this.p.hex(12)}`, role: 'assistant', model: 'fake-model-1', type: 'message', stop_reason: null, content: blocks, usage: { input_tokens: 1, output_tokens: 1 } } });
    return this;
  }
  say(text: string): this { return this.assistant([{ type: 'text', text }]); }
  think(text: string): this { return this.assistant([{ type: 'thinking', thinking: text, signature: this.p.hex(16) }, { type: 'text', text: 'done thinking' }]); }
  toolUse(name: string, input: Record<string, unknown>): string {
    const id = `toolu_${this.p.hex(20)}`;
    this.assistant([{ type: 'tool_use', id, name, input }]);
    return id;
  }
  toolResult(id: string, o: { text?: string; stdout?: string; stderr?: string; isError?: boolean; interrupted?: boolean; content?: unknown } = {}): this {
    const block: Record<string, unknown> = { type: 'tool_result', tool_use_id: id, content: o.text ?? '' };
    if (o.isError) block.is_error = true;
    const tur: Record<string, unknown> = { stdout: o.stdout ?? '', stderr: o.stderr ?? '', interrupted: o.interrupted ?? false };
    if (o.content !== undefined) tur.content = o.content;
    this.lines.push({ ...this.head('user'), message: { role: 'user', content: [block] }, toolUseResult: tur });
    return this;
  }
  bash(command: string, stdout: string, exit = 0): this {
    const id = this.toolUse('Bash', { command, description: 'fake step' });
    return this.toolResult(id, exit === 0 ? { stdout } : { text: `Exit code ${exit}\n${stdout}`, stdout, isError: true });
  }
  summary(text: string): this { this.lines.push({ type: 'summary', summary: text, leafUuid: this.p.uuid() }); return this; }
  raw(o: Record<string, unknown>): this { this.lines.push(o); return this; }
  rel(): string { return `projects/${claudeDir(this.#firstCwd())}/${this.sessionId}.jsonl`; }
  #firstCwd(): string { return (this.lines.find((l) => typeof l.cwd === 'string')?.cwd as string) ?? this.#cwd; }
}

export interface ClaudeScenario { name: string; session: ClaudeSession; tail?: string; expect: { kinds: string[]; thinkingDropped?: number } }

/** The standard scenario set (fixtures plan §4.1). `cwdBase` = where the fake repos live (default /Users/fake/dev). */
export function claudeScenarios(seed: number, cwdBase?: string): ClaudeScenario[] {
  const p = createPrng(seed).fork('claude');
  const repo = (n: string) => (cwdBase ? `${cwdBase}/${n}` : fakeRepoPath(n));
  const s = (name: string, cwd = repo('lab-repo')) => new ClaudeSession(p.fork(name), p.fork(`${name}:id`).uuid(), cwd);
  const out: ClaudeScenario[] = [];

  const basic = s('basic');
  basic.user('please add a greeting function').say('Sure, running the tests first.').bash('node --test', 'tests 3 pass 3');
  const editId = basic.toolUse('Edit', { file_path: `${repo('lab-repo')}/src/greet.ts`, old_string: 'a', new_string: 'b' });
  basic.toolResult(editId, { text: 'edited' }).say('Done.');
  out.push({ name: 'basic', session: basic, expect: { kinds: ['user_prompt', 'assistant_text', 'tool_call', 'tool_result', 'tool_call', 'file_edit', 'tool_result', 'assistant_text'] } });

  const planExit = s('plan-exitplan');
  planExit.user('plan the change');
  const pe = planExit.toolUse('ExitPlanMode', { plan: '# Plan\n- [ ] write the test\n- [ ] implement\n- [x] read the code' });
  planExit.toolResult(pe, { text: 'approved' });
  out.push({ name: 'plan-exitplan', session: planExit, expect: { kinds: ['user_prompt', 'tool_call', 'plan', 'tool_result'] } });

  const planWrite = s('plan-write');
  const pw = planWrite.toolUse('Write', { file_path: `${FAKE_HOME}/.claude/plans/fake-plan.md`, content: '1. first\n2. second' });
  planWrite.toolResult(pw, { text: 'written' });
  out.push({ name: 'plan-write', session: planWrite, expect: { kinds: ['tool_call', 'file_edit', 'plan', 'tool_result'] } });

  const side = s('sidechain');
  side.user('use a subagent');
  const task = side.toolUse('Task', { description: 'explore', prompt: 'look around' });
  side.sidechain(true).user('subagent prompt').say('subagent reply').sidechain(false);
  side.toolResult(task, { text: 'subagent found 2 files', content: [{ type: 'text', text: 'summary of subagent work' }] });
  out.push({ name: 'sidechain', session: side, expect: { kinds: ['user_prompt', 'tool_call', 'user_prompt', 'assistant_text', 'subagent_summary'] } });

  const thinking = s('thinking');
  thinking.user('think hard').think('secret reasoning {{canary:1}} must never surface');
  out.push({ name: 'thinking', session: thinking, expect: { kinds: ['user_prompt', 'assistant_text'], thinkingDropped: 1 } });

  const noResult = s('tool-no-result');
  noResult.user('run it');
  noResult.toolUse('Bash', { command: 'node --test', description: 'tests' });
  out.push({ name: 'tool-no-result', session: noResult, expect: { kinds: ['user_prompt', 'tool_call'] } });

  const err = s('error-exit');
  err.bash(fakeProdCommand(p.fork('err'), 'rds-connect'), 'connection refused', 2);
  out.push({ name: 'error-exit', session: err, expect: { kinds: ['tool_call', 'tool_result'] } });

  const cwdChange = s('cwd-change');
  cwdChange.user('start here').setCwd(`${repo('lab-repo')}/sub`).say('moved');
  out.push({ name: 'cwd-change', session: cwdChange, expect: { kinds: ['user_prompt', 'cwd_change', 'assistant_text'] } });

  const mcp = s('mcp');
  const m = mcp.toolUse('mcp__aihub__get_task_state', { task: 'LAB-1' });
  mcp.toolResult(m, { text: '{"state":"fake"}' });
  out.push({ name: 'mcp', session: mcp, expect: { kinds: ['tool_call', 'tool_result'] } });

  const uni = s('unicode');
  uni.user('café vs café \u{1F600} 你好').say('ok ü');
  out.push({ name: 'unicode', session: uni, expect: { kinds: ['user_prompt', 'assistant_text'] } });

  const long = s('long-line');
  long.user('x'.repeat(1024 * 1024)).say('read it');
  out.push({ name: 'long-line', session: long, expect: { kinds: ['user_prompt', 'assistant_text'] } });

  const trunc = s('truncated-tail');
  trunc.user('first').say('second');
  out.push({ name: 'truncated-tail', session: trunc, tail: '{"type":"user","message":{"content":"cut mid-wr', expect: { kinds: ['user_prompt', 'assistant_text'] } });

  const silent = s('silent-types');
  silent.summary('a fake title').raw({ type: 'file-history-snapshot', snapshot: { any: 'thing' } }).user('after silent');
  out.push({ name: 'silent-types', session: silent, expect: { kinds: ['user_prompt'] } });
  return out;
}

/** Writes scenarios into a store root (marker included unless `marker: false` — a stand-in "real" store). */
export function writeClaudeStore(root: string, scenarios: ClaudeScenario[], seed: number, opts: { marker?: boolean } = {}): void {
  if (opts.marker !== false) writeSyntheticMarker(root, { generator: 'm4-claude', seed });
  for (const sc of scenarios) writeJsonl(root, sc.session.rel(), sc.session.lines, seed, sc.tail);
}
