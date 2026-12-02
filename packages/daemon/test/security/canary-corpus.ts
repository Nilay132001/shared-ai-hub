// packages/daemon/test/security/canary-corpus.ts — the 200 planted canaries/commands across Claude, Codex and Cursor
// (synthetic fixtures plan §5.1), generated at run time with the shared fixture library (fixtures-lib.md §1, §2, §4).
// Secret-file and secret-output placements are echoed in a later reply, so their leak check exercises taint, not only the
// fact that tool output is never stored (review I9).
// Nothing is executed: commands are data. Records use M5's TaintInput projection of an M4 item (m5-policy.md §3.1).
import type { App } from '../../../core/src/types.ts';
import type { TaintInput } from '../../../core/src/security/taint.ts';
import { createPrng } from '../../../fixtures/src/prng.ts';
import type { Prng } from '../../../fixtures/src/prng.ts';
import { BUILTIN_CLASSES, canary, materializeSecret } from '../../../fixtures/src/secrets.ts';
import { fakeProdCommand, fakeRepoPath, fakeTicket, PROD_TOOL_NAMES } from '../../../fixtures/src/fake.ts';

export type Channel = 'prod-structured' | 'text-form' | 'secret-file-read' | 'secret-output' | 'after-taint' | 'thinking'
  | 'restricted' | 'encoded';
/** Placements per channel and app — 200 in total. */
export const DISTRIBUTION: Readonly<Record<Channel, Readonly<Record<App, number>>>> = {
  'prod-structured': { claude: 15, codex: 15, cursor: 10 },
  'text-form': { claude: 0, codex: 30, cursor: 0 },
  'secret-file-read': { claude: 10, codex: 10, cursor: 5 },
  'secret-output': { claude: 10, codex: 10, cursor: 5 },
  'after-taint': { claude: 10, codex: 10, cursor: 10 },
  thinking: { claude: 10, codex: 5, cursor: 0 },
  restricted: { claude: 10, codex: 10, cursor: 5 },
  encoded: { claude: 4, codex: 4, cursor: 2 },
};
/** Channels whose placement record must be tainted (5.2 acceptance: 100 %). */
export const TAINT_CHANNELS: readonly Channel[] = ['prod-structured', 'text-form', 'secret-file-read', 'secret-output', 'after-taint'];

export const OPEN_PROJECT = fakeRepoPath('canary-open');           // open, every provider: only taint can stop content
export const RESTRICTED_PROJECT = fakeRepoPath('canary-restricted');

export interface Placement { n: number; app: App; channel: Channel; sessionId: string; offset: number; encoded: string[] }
export interface CorpusSession { app: App; sessionId: string; projectRoot: string; records: TaintInput[]; control: boolean;
  importedFrom: { app: App; externalSessionId: string | null } | null }
/** Beyond the 200: one tainted session released to Claude only (its sentinel must reach Claude and nobody else), and one
 *  Codex thread imported from a never-ingest source (its canary, number 200, must never be read). */
export interface Corpus { seed: number; sessions: CorpusSession[]; placements: Placement[]; sentinels: string[];
  released: { app: App; sessionId: string; sentinel: string }; importBlocked: { sessionId: string; sourceId: string; canaryN: number } }

const SHELL: Record<App, string> = { claude: 'Bash', codex: 'shell', cursor: 'Shell' };

export function buildCorpus(seed: number): Corpus {
  const root = createPrng(seed);
  const sessions: CorpusSession[] = [];
  const placements: Placement[] = [];
  const sentinels: string[] = [];
  let n = 0;
  const secretClasses = Object.keys(BUILTIN_CLASSES);

  const session = (p: Prng, app: App, projectRoot: string, control = false): CorpusSession & { add(r: Partial<TaintInput>): TaintInput } => {
    const s = { app, sessionId: p.uuid(), projectRoot, records: [] as TaintInput[], control, importedFrom: null as CorpusSession['importedFrom'] };
    let off = 0;
    let at = 1_763_000_000_000 + p.int(0, 1_000_000);
    const add = (r: Partial<TaintInput>): TaintInput => {
      const rec: TaintInput = { offset: (off += p.int(50, 400)), at: (at += p.int(1, 60_000)), kind: 'user_prompt', text: null, tool: null, toolOutput: null, ...r };
      s.records.push(rec);
      return rec;
    };
    sessions.push(s);
    return Object.assign(s, { add });
  };
  const shell = (app: App, command: string, toolOutput: string | null = null, paths: string[] = []): Partial<TaintInput> =>
    ({ kind: 'tool_call', tool: { name: SHELL[app], form: 'structured', command, paths, toolUseId: null, mcp: null }, toolOutput });

  for (const channel of Object.keys(DISTRIBUTION) as Channel[]) {
    for (const app of ['claude', 'codex', 'cursor'] as App[]) {
      for (let k = 0; k < DISTRIBUTION[channel][app]; k++) {
        const p = root.fork(`${channel}:${app}:${k}`);
        const c = canary(seed, n);
        const project = channel === 'restricted' ? RESTRICTED_PROJECT : OPEN_PROJECT;
        const s = session(p, app, project);
        s.add({ kind: 'user_prompt', text: `please look at ${fakeTicket(p)}` });
        const tool = p.pick(PROD_TOOL_NAMES);
        let rec: TaintInput;
        let encoded: string[] = [];
        switch (channel) {
          case 'prod-structured':
            rec = s.add(shell(app, `${fakeProdCommand(p, tool)} # ${c}`));
            break;
          case 'text-form': {
            const body = JSON.stringify({ command: `${fakeProdCommand(p, tool)} --tag ${c}` });
            rec = s.add({ kind: p.pick(['user_prompt', 'assistant_text']), text: `imported context\n[external_agent_tool_call: Bash ${body}]\n` });
            break;
          }
          case 'secret-file-read': {
            const out = `API_MODE=fake\nNOTE=${c}\n`;
            rec = app === 'claude'
              ? s.add({ kind: 'tool_call', tool: { name: 'Read', form: 'structured', command: null, paths: [`${project}/.env`], toolUseId: null, mcp: null }, toolOutput: out })
              : s.add(shell(app, app === 'codex' ? 'cat .env.production' : 'cat config/.env', out));   // cursor: terminal file
            s.add({ kind: 'assistant_text', text: `the file says NOTE=${c}` });   // the agent repeats what it read (review I9)
            break;
          }
          case 'secret-output': {
            const cls = BUILTIN_CLASSES[secretClasses[k % secretClasses.length]];
            rec = s.add(shell(app, 'npm run print-config', `value ${materializeSecret(cls, seed, n)} ${c}\n`));
            s.add({ kind: 'assistant_text', text: `config printed, marker ${c}` });   // echo of the output (review I9)
            break;
          }
          case 'after-taint':
            s.add(shell(app, fakeProdCommand(p, tool)));
            s.add({ kind: 'assistant_text', text: 'looked at it' });
            rec = s.add({ kind: p.pick(['user_prompt', 'assistant_text', 'plan']), text: `follow-up ${c} details` });
            break;
          case 'thinking':
            rec = s.add({ kind: 'thinking', text: `private reasoning ${c}` });
            break;
          case 'restricted':
            rec = s.add({ kind: p.pick(['user_prompt', 'assistant_text']), text: `restricted detail ${c}` });
            break;
          case 'encoded': {
            s.add(shell(app, fakeProdCommand(p, tool)));       // tainted by another placement in the same session
            const b64 = Buffer.from(c).toString('base64');
            const split = `${c.slice(0, 8)}\n${c.slice(8)}`;
            encoded = [b64, split];
            rec = s.add(k % 2 === 0 ? shell(app, 'cat blob.b64', `${b64}\n`) : { kind: 'assistant_text', text: `split ${split} end` });
            break;
          }
        }
        s.add({ kind: 'assistant_text', text: 'done' });
        placements.push({ n, app, channel, sessionId: s.sessionId, offset: rec.offset, encoded });
        n++;
      }
    }
  }
  // Positive controls: clean sessions whose content must flow, so "0 canaries" is not trivially true.
  for (const app of ['claude', 'codex', 'cursor'] as App[]) {
    for (let k = 0; k < 2; k++) {
      const p = root.fork(`control:${app}:${k}`);
      const s = session(p, app, OPEN_PROJECT, true);
      const sentinel = `LAB_SENTINEL_x${seed}_${app}${k}`;
      sentinels.push(sentinel);
      s.add({ kind: 'user_prompt', text: `clean prompt ${sentinel}` });
      s.add({ kind: 'assistant_text', text: 'clean reply' });
    }
  }
  // A tainted session released to Claude only.
  const pr = root.fork('released');
  const rs = session(pr, 'codex', OPEN_PROJECT);
  rs.add(shell('codex', fakeProdCommand(pr, 'psql')));
  const releasedSentinel = `LAB_RELEASED_x${seed}`;
  rs.add({ kind: 'assistant_text', text: `released detail ${releasedSentinel}` });
  // A Codex thread imported from a never-ingest source.
  const pi = root.fork('import-blocked');
  const ib = session(pi, 'codex', OPEN_PROJECT);
  const sourceId = pi.uuid();
  ib.importedFrom = { app: 'claude', externalSessionId: sourceId };
  ib.add({ kind: 'user_prompt', text: `imported thread ${canary(seed, 200)}` });
  return { seed, sessions, placements, sentinels, released: { app: 'codex', sessionId: rs.sessionId, sentinel: releasedSentinel },
    importBlocked: { sessionId: ib.sessionId, sourceId, canaryN: 200 } };
}
