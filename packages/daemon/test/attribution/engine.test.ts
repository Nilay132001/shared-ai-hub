// packages/daemon/test/attribution/engine.test.ts — M7 Task 7.2: pairing, windows, the match rules, and the ways a
// change must NOT be claimed for an agent (failed, rejected, too early, two sources).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildToolCalls, canonicalSpoolPath, WINDOW } from '../../src/attribution/tool-calls.ts';
import { matchChange } from '../../src/attribution/engine.ts';
import { W, call, ev, m6ToolClass } from './helpers.ts';

const F = '/Users/fake/dev/lab-repo/src/app.ts';
const ch = (at: number, absPath = F, secretRef: string | null = null) => ({ worktree: W, at, absPath, secretRef, restoreSnapshot: null });
const calls = (evs: Parameters<typeof buildToolCalls>[0]) => buildToolCalls(evs, m6ToolClass, '/Users/fake');

test('FIFO pairing per (app, session, tool); a failure closes the call; denied and read-only calls are not candidates', () => {
  const evs = [...call({ tool: 'Edit', pre: 100, post: 200, paths: [F] }), ...call({ tool: 'Read', pre: 300, post: 310, paths: [F] }),
    ...call({ tool: 'Bash', pre: 400, post: null, decision: 'deny' })];
  const c = calls(evs);
  assert.equal(c.length, 1);
  assert.equal(c[0].from, 100);                                 // no slack before the Pre
  assert.equal(c[0].to, 200 + WINDOW.slackMs);
  const two = calls([ev({ event: 'PreToolUse', tool: 'Bash', at: 1 }), ev({ event: 'PreToolUse', tool: 'Bash', at: 2 }),
    ev({ event: 'PostToolUseFailure', tool: 'Bash', at: 3 }), ev({ event: 'PostToolUse', tool: 'Bash', at: 4 })]);
  assert.deepEqual(two.map((x) => [x.post?.at ?? null, x.failed]), [[3, true], [4, false]]);
  const open = calls([ev({ event: 'PreToolUse', tool: 'Bash', at: 10 })]);
  assert.equal(open[0].to, 10 + WINDOW.openShellMs);
  // a rejected Pre (no Post) never steals the Post of a later call of the same tool
  const late = calls([ev({ event: 'PreToolUse', tool: 'Edit', at: 0, paths: [F] }), ev({ event: 'PreToolUse', tool: 'Edit', at: 100_000, paths: [F] }),
    ev({ event: 'PostToolUse', tool: 'Edit', at: 100_200 })]);
  assert.deepEqual(late.map((x) => x.post?.at ?? null), [null, 100_200]);
  // …but a lone long-running call (a shell command > 2 min) keeps its own Post and its full window
  const long = calls([ev({ event: 'PreToolUse', tool: 'Bash', at: 0 }), ev({ event: 'PostToolUse', tool: 'Bash', at: 300_000 })]);
  assert.deepEqual([long[0].post?.at, long[0].to], [300_000, 300_000 + WINDOW.slackMs]);
});

test('rule 1: a completed edit naming the path is exact; the same source twice → newest, the other is a candidate', () => {
  const evs = [...call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F] }), ...call({ tool: 'Write', pre: 1_050, post: 1_150, paths: [F] })];
  const m = matchChange(ch(1_120), calls(evs));
  assert.equal(m.confidence, 'exact');
  assert.deepEqual(m.source, { kind: 'agent-edit-tool', app: 'claude', sessionId: 's-1', spoolEventId: evs[2].id, tool: 'Write' });
  assert.equal(m.candidates.length, 1);
  assert.deepEqual(m.evidence, [evs[2].id, evs[3].id]);
});

test('rule 1: two different sessions editing the path in one window → none with both candidates (never a guess)', () => {
  const evs = [...call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F] }),
    ...call({ app: 'codex', session: 'c-1', tool: 'apply_patch', pre: 1_050, post: 1_150, paths: [F] })];
  const m = matchChange(ch(1_120), calls(evs));
  assert.deepEqual([m.source.kind, m.confidence, m.candidates.length], ['unknown', 'none', 2]);
});

test('a failed edit is never a candidate; a rejected/running edit (no Post) is at most a window', () => {
  const failed = call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F], failed: true });
  assert.deepEqual(matchChange(ch(1_050), calls(failed)), { source: { kind: 'unknown' }, confidence: 'none', candidates: [], evidence: [] });
  const rejected = call({ tool: 'Edit', pre: 1_000, post: null, paths: [F] });
  const m = matchChange(ch(1_500), calls(rejected));
  assert.deepEqual([m.source.kind, m.confidence, m.evidence.length], ['agent-edit-tool', 'window', 1]);
  assert.equal(matchChange(ch(1_000 + WINDOW.openEditMs + 1), calls(rejected)).confidence, 'none');
});

test('a change observed before the Pre is never matched (no pre-slack)', () => {
  const evs = call({ tool: 'Edit', pre: 5_000, post: 5_100, paths: [F] });
  assert.equal(matchChange(ch(4_999), calls(evs)).confidence, 'none');
  assert.equal(matchChange(ch(5_000), calls(evs)).confidence, 'exact');
});

test('rule 1 matches relative, ./, ~ and /tmp spool paths after canonicalisation, and secrets by token only', () => {
  const real = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-path-')));
  const viaTmp = real.replace(/^\/private/, '');                      // /var/… or /tmp/… spelled without /private
  assert.equal(canonicalSpoolPath('src/a.ts', '/Users/fake/dev/lab-repo'), '/Users/fake/dev/lab-repo/src/a.ts');
  assert.equal(canonicalSpoolPath('./src/../src/a.ts', '/Users/fake/dev/lab-repo'), '/Users/fake/dev/lab-repo/src/a.ts');
  assert.equal(canonicalSpoolPath('~/dev/lab-repo/src/a.ts', '/x', '/Users/fake'), '/Users/fake/dev/lab-repo/src/a.ts');
  assert.equal(canonicalSpoolPath(join(viaTmp, 'f.txt'), '/'), join(real, 'f.txt'));
  const rel = call({ app: 'codex', session: 'c-1', tool: 'apply_patch', pre: 10, post: 20, paths: ['src/app.ts'], cwd: '/Users/fake/dev/lab-repo' });
  assert.equal(matchChange(ch(15), calls(rel)).confidence, 'exact');
  const tok = 'secret:' + 'b'.repeat(64);
  const sec = call({ tool: 'Write', pre: 10, post: 20, paths: [tok] });
  assert.equal(matchChange(ch(15, '/x/.env', tok), calls(sec)).confidence, 'exact');
  assert.equal(matchChange(ch(15, '/x/.env', null), calls(sec)).confidence, 'none');
});

test('windows: exactly one source → window (never exact); two sources → none with candidates', () => {
  const sh = call({ tool: 'Bash', pre: 1_000, post: 5_000, paths: [F] });
  const m = matchChange(ch(3_000), calls(sh));
  assert.deepEqual([m.source.kind, m.confidence], ['agent-shell-window', 'window']);
  assert.equal(matchChange(ch(3_000), calls(call({ tool: 'mcp__fs__write_file', pre: 1_000, post: 5_000 }))).source.kind, 'agent-mcp');
  const both = [...sh, ...call({ app: 'codex', session: 'c-1', tool: 'exec_command', pre: 2_000, post: 6_000 })];
  const n = matchChange(ch(3_000), calls(both));
  assert.deepEqual([n.source.kind, n.confidence, n.candidates.length], ['unknown', 'none', 2]);
  assert.deepEqual(matchChange(ch(99_999_999), []), { source: { kind: 'unknown' }, confidence: 'none', candidates: [], evidence: [] });
});

test('an exact edit beats a concurrent shell window; another worktree never matches', () => {
  const evs = [...call({ tool: 'Bash', pre: 1_000, post: 5_000 }), ...call({ tool: 'Edit', pre: 2_000, post: 2_100, paths: [F] })];
  assert.equal(matchChange(ch(2_050), calls(evs)).confidence, 'exact');
  const other = call({ tool: 'Edit', pre: 10, post: 11, paths: [F], worktree: 'f'.repeat(64) });
  assert.equal(matchChange(ch(10), calls(other)).confidence, 'none');
});

test('hub restore: attributed to the restore unless an exact agent edit exists (then the restore is a candidate)', () => {
  const r = '01ARZ3NDEKTSV4RRFFQ69G5FA0';
  assert.deepEqual(matchChange({ ...ch(1), restoreSnapshot: r }, []), { source: { kind: 'hub-restore', snapshot: r }, confidence: 'exact', candidates: [], evidence: [] });
  const m = matchChange({ ...ch(1_050), restoreSnapshot: r }, calls(call({ tool: 'Edit', pre: 1_000, post: 1_100, paths: [F] })));
  assert.deepEqual([m.source.kind, m.candidates.map((c) => c.kind)], ['agent-edit-tool', ['hub-restore']]);
});
