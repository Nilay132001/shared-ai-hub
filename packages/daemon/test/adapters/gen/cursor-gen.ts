// packages/daemon/test/adapters/gen/cursor-gen.ts — synthetic Cursor store (fixtures plan §4.3): agent transcripts
// (no tool results, no timestamps), terminal files and .plan.md plans. Every shape is ASSUMED (cursor-shapes.ts).
// Tab edits and checkpoints are BLOCKED (Cursor M0 phases not run) and have no fixture.
import type { Prng } from '../../../../fixtures/src/prng.ts';
import { createPrng } from '../../../../fixtures/src/prng.ts';
import { fakeProdCommand, fakeRepoPath } from '../../../../fixtures/src/fake.ts';
import { writeSyntheticMarker } from '../../../../fixtures/src/marker.ts';
import { writeInside } from '../../../../fixtures/src/tree.ts';
import { cursorDir, writeJsonl } from './common.ts';

export class CursorSession {
  readonly lines: Record<string, unknown>[] = [];
  readonly p: Prng;
  readonly id: string;
  readonly cwd: string;
  constructor(p: Prng, id: string, cwd: string) { this.p = p; this.id = id; this.cwd = cwd; }
  user(text: string): this { this.lines.push({ role: 'user', message: { content: [{ type: 'text', text }] } }); return this; }
  assistant(text: string): this { this.lines.push({ role: 'assistant', message: { content: [{ type: 'text', text }] } }); return this; }
  tool(name: string, input: Record<string, unknown>): this {
    this.lines.push({ role: 'assistant', message: { content: [{ type: 'tool_use', id: `tool_${this.p.hex(10)}`, name, input }] } });
    return this;
  }
  rel(): string { return `projects/${cursorDir(this.cwd)}/agent-transcripts/${this.id}/${this.id}.jsonl`; }
}

export interface CursorScenario { name: string; session: CursorSession; tail?: string; expect: { kinds: string[] } }

export function cursorScenarios(seed: number, cwdBase?: string): CursorScenario[] {
  const p = createPrng(seed).fork('cursor');
  const repo = (n: string) => (cwdBase ? `${cwdBase}/${n}` : fakeRepoPath(n));
  const s = (name: string, cwd = repo('lab-repo')) => new CursorSession(p.fork(name), p.fork(`${name}:id`).uuid(), cwd);
  const basic = s('basic');
  basic.user('fix the fake bug').assistant('Looking.').tool('Shell', { command: 'node --test' })
    .tool('StrReplace', { path: `${repo('lab-repo')}/src/a.ts`, old_string: 'x', new_string: 'y' }).assistant('Fixed.');
  const prod = s('prod-command', repo('other-repo'));
  prod.user('check prod').tool('Shell', { command: fakeProdCommand(p.fork('prod'), 'cw-logs') });
  const trunc = s('truncated-tail');
  trunc.user('one');
  return [
    { name: 'basic', session: basic, expect: { kinds: ['user_prompt', 'assistant_text', 'tool_call', 'tool_call', 'file_edit', 'assistant_text'] } },
    { name: 'prod-command', session: prod, expect: { kinds: ['user_prompt', 'tool_call'] } },
    { name: 'truncated-tail', session: trunc, tail: '{"role":"assistant","mess', expect: { kinds: ['user_prompt'] } },
  ];
}

export function writeCursorStore(root: string, scenarios: CursorScenario[], seed: number, opts: { marker?: boolean } = {}): void {
  if (opts.marker !== false) writeSyntheticMarker(root, { generator: 'm4-cursor', seed });
  for (const sc of scenarios) writeJsonl(root, sc.session.rel(), sc.session.lines, seed, sc.tail);
  const dirs = [...new Set(scenarios.map((s) => cursorDir(s.session.cwd)))];
  for (const d of dirs) writeInside(root, `projects/${d}/terminals/1.txt`, '$ node --test\ntests 2 pass 2\nexit code: 0\n$ npm run lint\nlint failed\nexit code: 1\n');
  writeInside(root, 'plans/fake-feature.plan.md', '# Fake feature\n- [x] read code\n- [ ] write test\n- [ ] implement\n');
}
