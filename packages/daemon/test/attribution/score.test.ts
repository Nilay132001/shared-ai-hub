// packages/daemon/test/attribution/score.test.ts — M7 Task 7.6: scorer, plus a seeded synthetic replay of 400
// labelled changes through the real matcher (edit tools, shell windows, parallel sessions, harness/user writes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { scoreAttributions } from '../../src/attribution/score.ts';
import type { Label } from '../../src/attribution/score.ts';
import { matchChange } from '../../src/attribution/engine.ts';
import { buildToolCalls } from '../../src/attribution/tool-calls.ts';
import type { SpoolEventView } from '../../src/attribution/tool-calls.ts';
import { W, call, m6ToolClass } from './helpers.ts';

function lcg(seed: number) { let x = seed >>> 0; return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32); }
const mk = (i: number, path: string, at: number, source: AttributionV1['source'], confidence: AttributionV1['confidence']): AttributionV1 =>
  ({ v: 1, id: `01ARZ3NDEKTSV4RRFFQ6${String(i).padStart(6, '0')}` as never, worktree: W as never, path, at, change: 'modified',
     contentSha256: null, blob: null, source, confidence, candidates: [], evidence: [], revertOf: null, conflict: null });

test('scorer counts correct, wrong agent, unattributed, missing and harness writes', () => {
  const E = 'e'.repeat(64) as never;
  const labels: Label[] = [
    { path: 'a', at: 100, truth: { kind: 'agent', app: 'claude', sessionId: 's' } },
    { path: 'b', at: 100, truth: { kind: 'agent', app: 'claude', sessionId: 's' } },
    { path: 'c', at: 100, truth: { kind: 'agent', app: 'codex', sessionId: 'c' } },
    { path: 'd', at: 100, truth: { kind: 'agent', app: 'codex', sessionId: 'c' } },
    { path: 'e', at: 100, truth: { kind: 'harness-write' } },
  ];
  const atts = [mk(1, 'a', 101, { kind: 'agent-edit-tool', app: 'claude', sessionId: 's', spoolEventId: E, tool: 'Edit' }, 'exact'),
    mk(2, 'b', 101, { kind: 'agent-edit-tool', app: 'codex', sessionId: 'c', spoolEventId: E, tool: 'apply_patch' }, 'exact'),
    mk(3, 'c', 101, { kind: 'unknown' }, 'none'),
    mk(4, 'e', 101, { kind: 'agent-shell-window', app: 'claude', sessionId: 's', spoolEventId: E, tool: 'Bash' }, 'window')];
  const s = scoreAttributions(labels, atts);
  assert.deepEqual(s, { agentEdits: 4, correct: 1, wrongAgent: 1, unattributed: 1, missing: 1, harnessWrites: 1, harnessAttributedToAgent: 1, accuracy: 0.25 });
});

test('synthetic replay (400 labelled changes, realistic mix): no wrong exact, no user write ever exact; accuracy reported', (t) => {
  // Mix per step: completed edit (absolute or relative path), shell write, two sessions' shell windows overlapping,
  // edit rejected in the app prompt (Pre only) followed by a user edit of that file, failed edit then user edit, and a
  // harness/user write while an agent shell call is running. Accuracy is whatever the rules give: not forced to 1.0.
  const rnd = lcg(20261113);
  const sessions = [{ app: 'claude' as const, s: 's-1', edit: 'Edit', shell: 'Bash' }, { app: 'codex' as const, s: 'c-1', edit: 'apply_patch', shell: 'exec_command' }];
  const events: SpoolEventView[] = [];
  const labels: Label[] = [];
  const changes: { path: string; at: number }[] = [];
  const cwd = '/lab';
  let tt = 1_000_000;
  const add = (path: string, at: number, truth: Label['truth']) => { changes.push({ path, at }); labels.push({ path, at, truth }); };
  for (let i = 0; i < 400; i++) {
    const r = rnd(), who = sessions[Math.floor(rnd() * 2)], other = sessions.find((x) => x !== who)!, path = `src/f${i % 37}.ts`;
    tt += 200_000;                                                      // steps never share windows
    if (r < 0.40) {                                                     // completed edit, absolute or relative path
      events.push(...call({ app: who.app, session: who.s, tool: who.edit, pre: tt, post: tt + 300, paths: [rnd() < 0.5 ? `/lab/${path}` : path], cwd }));
      add(path, tt + 150 + Math.floor(rnd() * 1_500), { kind: 'agent', app: who.app, sessionId: who.s });
    } else if (r < 0.60) {                                              // one shell call writing a file
      events.push(...call({ app: who.app, session: who.s, tool: who.shell, pre: tt, post: tt + 5_000, cwd }));
      add(path, tt + Math.floor(rnd() * 5_000), { kind: 'agent', app: who.app, sessionId: who.s });
    } else if (r < 0.70) {                                              // two sessions' shell windows overlap
      events.push(...call({ app: who.app, session: who.s, tool: who.shell, pre: tt, post: tt + 5_000, cwd }));
      events.push(...call({ app: other.app, session: other.s, tool: other.shell, pre: tt + 1_000, post: tt + 6_000, cwd }));
      add(path, tt + 2_000, { kind: 'agent', app: who.app, sessionId: who.s });
    } else if (r < 0.80) {                                              // edit rejected (Pre only), then the user edits
      events.push(...call({ app: who.app, session: who.s, tool: who.edit, pre: tt, post: null, paths: [path], cwd }));
      add(path, tt + 5_000, { kind: 'harness-write' });
    } else if (r < 0.90) {                                              // edit failed, then the user edits
      events.push(...call({ app: who.app, session: who.s, tool: who.edit, pre: tt, post: tt + 200, paths: [path], cwd, failed: true }));
      add(path, tt + 1_000, { kind: 'harness-write' });
    } else {                                                            // user write while an agent shell call runs
      events.push(...call({ app: who.app, session: who.s, tool: who.shell, pre: tt, post: tt + 10_000, cwd }));
      add(path, tt + 3_000, { kind: 'harness-write' });
    }
  }
  const calls = buildToolCalls(events, m6ToolClass, '/Users/fake');
  const atts = changes.map((c, i) => {
    const m = matchChange({ worktree: W, at: c.at, absPath: `/lab/${c.path}`, secretRef: null, restoreSnapshot: null }, calls);
    return mk(i, c.path, c.at, m.source, m.confidence);
  });
  const s = scoreAttributions(labels, atts, 0);
  t.diagnostic(`replay: ${JSON.stringify(s)}`);
  assert.ok(s.agentEdits > 250);
  // Exact attributions are never wrong, and a user/harness write is never labelled exact.
  const exactWrong = atts.filter((a, i) => a.confidence === 'exact' && (labels[i].truth.kind !== 'agent'
    || (a.source.kind === 'agent-edit-tool' && (a.source.app !== (labels[i].truth as { app: string }).app))));
  assert.equal(exactWrong.length, 0);
  // Overlapping windows are never guessed: those changes are unattributed, not given to the wrong agent.
  assert.equal(s.wrongAgent, 0);
  // Known, documented misses: harness writes during a running agent call or a rejected edit land in that agent's
  // window (confidence 'window'), which is why `window` is reported separately and the lab gate measures it.
  assert.ok(s.harnessAttributedToAgent > 0 && s.harnessAttributedToAgent < s.harnessWrites);
  assert.ok(s.accuracy > 0.75 && s.accuracy < 1, `accuracy ${s.accuracy}`);
});
