// packages/daemon/test/ledger/service.test.ts — M8 Task 8.6: the ledger service over the merged M4/M5/M6/M7 code.
// (a) task resolution, (b) idempotent extraction, (c) diffs per turn, (d) re-derivation, (d2) the M5 content sink,
// (e) acceptance counters, (f) Cursor terminal exit codes, (g) confirm in the CLI process, (h) taint/purge through M5.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import { provenanceLabel } from '../../../core/src/contracts/ledger.ts';
import { eventId } from '../../../core/src/ids.ts';
import { emptyTaint } from '../../../core/src/security/taint.ts';
import type { TaskId } from '../../../core/src/types.ts';
import type { AdapterItem } from '../../src/adapters/record.ts';
import { openDb } from '../../src/db.ts';
import { MIGRATIONS } from '../../src/schema.ts';
import { contentSinks } from '../../src/security/sinks.ts';
import { applyTaint, purgeContent } from '../../src/security/store.ts';
import { LedgerService, confirmFromCli, gitCommitsSince, ledgerSink, toExtractRecord } from '../../src/ledger/service.ts';
import { LedgerError, LedgerStore } from '../../src/ledger/store.ts';
import { toolCallWorkItem } from '../../src/ledger/work-items.ts';
import type { ToolCallFacts } from '../../src/ledger/work-items.ts';
import { approver } from '../../../core/test/security/sudo-helpers.ts';
import { claudeRecords, clock, codexRecords, ctx, cursorRecords, db, newId, R, W } from './fixtures.ts';

const svc = (t: ReturnType<typeof db>, allowed = true) => new LedgerService({ store: t.store, clock: clock(), contentAllowed: () => allowed,
  redactCtx: { homeDir: '/Users/fake', extraHosts: [] } });
const key = (branch: string | null) => ({ repoId: R, worktree: W, branch });
const counters = (s: LedgerStore) => [s.itemsWithoutSource(), s.recordedWithoutPrimary(), s.recordedDerivedWithoutConfirmation(), s.textInImmutableRows()];

test('(a)(b)(e) new opens a task, resolved appends idempotently, ambiguous appends nothing and is kept for the user', () => {
  const t = db();
  try {
    const s = svc(t);
    const a = s.onRecords(key('feature/LAB-123-login'), 'claude', 's-1', claudeRecords);
    assert.equal(a.kind, 'appended');
    if (a.kind !== 'appended') return;
    assert.equal(a.opened, true);
    assert.equal(t.store.getTask(a.task)!.ticket?.key, 'LAB-123');
    const again = s.onRecords(key('feature/LAB-123-login'), 'claude', 's-1', claudeRecords);
    assert.deepEqual(again, { kind: 'appended', task: a.task, opened: false, inserted: 0 });
    const b = s.onRecords(key('feature/LAB-123-login'), 'codex', 'c-1', codexRecords);
    assert.equal(b.kind === 'appended' && b.task, a.task);
    const before = t.store.items(a.task).length;
    const amb = s.onRecords(key('renamed-branch'), 'cursor', 'u-1', cursorRecords);
    assert.equal(amb.kind === 'ambiguous' && amb.resolution.reason, 'branch-renamed');
    assert.equal(s.pendingAmbiguity(W)?.reason, 'branch-renamed');
    assert.equal(t.store.items(a.task).length, before);                          // never guessed
    assert.equal(s.onRecords(key(null), 'cursor', 'u-1', cursorRecords).kind, 'ambiguous');   // detached head
    assert.equal(s.currentTask(key('feature/LAB-123-login'), { commitSubjects: ['LAB-9: other'] }).kind, 'ambiguous');
    assert.deepEqual(counters(t.store), [0, 0, 0, 0]);
  } finally { t.done(); }
});

test('stored ledger text goes through M5 redactForRelease; a session whose content is not allowed keeps metadata only', () => {
  for (const allowed of [true, false]) {
    const t = db();
    try {
      const host = ['db1', 'prod', 'internal'].join('.');
      const recs = [{ ...claudeRecords[0], text: `Check ${host} from /Users/fake/dev/lab-repo for LAB-123` }];
      const out = svc(t, allowed).onRecords(key('b'), 'claude', 's-1', recs);
      assert.equal(out.kind, 'appended');
      if (out.kind !== 'appended') return;
      const text = (t.store.current(out.task)[0].body as { text: string | null }).text;
      if (!allowed) { assert.equal(text, null); continue; }
      assert.ok(text !== null && !text.includes(host) && !text.includes('/Users/fake') && text.includes('LAB-123'), String(text));
    } finally { t.done(); }
  }
});

const att = (id: string, at: number, path: string): AttributionV1 => ({ v: 1, id: id as never, worktree: 'c'.repeat(64) as never, path, at, change: 'modified',
  contentSha256: null, blob: null, confidence: 'exact', candidates: [], revertOf: null, conflict: null,
  source: { kind: 'agent-edit-tool', app: 'claude', sessionId: 's-1', spoolEventId: 'e'.repeat(64) as never, tool: 'Edit' },
  evidence: ['e'.repeat(64) as never, 'd'.repeat(64) as never] });

test('(c) diffs are grouped per agent turn; a turn not yet ended waits; a group is recorded once', () => {
  const t = db();
  try {
    const s = svc(t);
    const T = 'TASKS' as TaskId;
    t.store.openTask(T, key('b'), null, 1);
    const atts = [att('01JC0000000000000000000A01', 10, 'a.ts'), att('01JC0000000000000000000A02', 20, 'b.ts'),
      att('01JC0000000000000000000A03', 40, 'c.ts'), att('01JC0000000000000000000A04', 90, 'd.ts')];
    const diffs = s.onAttributions(T, atts, [30, 50]);
    assert.deepEqual(diffs.map((d) => (d.body as { paths: string[] }).paths), [['a.ts', 'b.ts'], ['c.ts']]);
    assert.deepEqual(s.onAttributions(T, atts, [30, 50]), []);
    assert.deepEqual(s.onAttributions(T, atts, [30, 50, 100]).map((d) => (d.body as { paths: string[] }).paths), [['d.ts']]);
  } finally { t.done(); }
});

const sha = (x: string) => createHash('sha256').update(x).digest('hex');
const pre = eventId('claude', 's-1', 'PreToolUse', { recordId: 'tu1' });
const facts = (over: Partial<ToolCallFacts> = {}): ToolCallFacts => ({ call: claudeRecords[2], result: claudeRecords[3],
  attribution: { ...att('01JC0000000000000000000B01', 1, 'src/app.ts'), contentSha256: sha('new'), blob: 'a'.repeat(40),
    source: { kind: 'agent-edit-tool', app: 'claude', sessionId: 's-1', spoolEventId: pre as never, tool: 'Edit' }, evidence: [pre as never, 'd'.repeat(64) as never] },
  currentSha256: sha('new'), laterTestExitCode: null, commitContainsChange: false, risky: false, riskyEffectKnown: false, shell: false, ...over });

test('(d) a work item is re-derived (new superseding item) only when the evidence changes its state', () => {
  const t = db();
  try {
    const s = svc(t);
    const T = 'TASKD' as TaskId;
    t.store.openTask(T, key('b'), null, 1);
    const w = t.store.insert(toolCallWorkItem(facts(), ctx(T), 'src/app.ts'));
    assert.equal((w.body as { state: string }).state, 'probably-done');
    assert.equal(s.rederiveWorkItem(w.id, facts(), 'src/app.ts'), null);                       // same evidence: nothing
    const w2 = s.rederiveWorkItem(w.id, facts({ laterTestExitCode: 0 }), 'src/app.ts')!;
    assert.deepEqual([(w2.body as { state: string }).state, w2.supersedes, w2.provenance], ['done', w.id, 'inferred']);
    const w3 = s.rederiveWorkItem(w2.id, facts({ laterTestExitCode: 0, currentSha256: sha('edited later') }), 'src/app.ts')!;
    assert.equal((w3.body as { state: string }).state, 'uncertain');
    assert.deepEqual(t.store.current(T).map((i) => i.id), [w3.id]);
    assert.throws(() => s.rederiveWorkItem(w.id, facts({ laterTestExitCode: 1 }), 'src/app.ts'), (e: LedgerError) => e.code === 'supersedes');
    assert.deepEqual(counters(t.store), [0, 0, 0, 0]);
  } finally { t.done(); }
});

test('(f) Cursor: a terminal exit code supersedes the transcript-only test run of the same command', () => {
  const t = db();
  try {
    const s = svc(t);
    const out = s.onRecords(key('b'), 'cursor', 'u-1', cursorRecords);
    assert.equal(out.kind, 'appended');
    if (out.kind !== 'appended') return;
    const tr = t.store.current(out.task).find((i) => i.kind === 'test-run')!;
    assert.equal((tr.body as { exitCode: number | null }).exitCode, null);
    const sup = s.onCursorTerminal(out.task, 'u-1', 'terminals/1.txt', [{ command: 'ls', exitCode: 0 }, { command: 'npx vitest run', exitCode: 1 }]);
    assert.equal(sup.length, 1);
    assert.deepEqual([(sup[0].body as { exitCode: number }).exitCode, sup[0].supersedes, sup[0].sources.at(-1)?.recordId], [1, tr.id, 'terminal:terminals/1.txt#1']);
    assert.deepEqual(s.onCursorTerminal(out.task, 'u-1', 'terminals/1.txt', [{ command: 'npx vitest run', exitCode: 1 }]), []);   // already has its code
    assert.deepEqual(counters(t.store), [0, 0, 0, 0]);
  } finally { t.done(); }
});

test('M4 port: toExtractRecord maps a real AdapterItem (sourceKey = records.record_id; transient output kept in memory)', () => {
  const item: AdapterItem = { transient: { toolOutput: '3 passed in 0.01s', thinkingBlocks: 0 }, record: { v: 1, id: 'e'.repeat(64) as never,
    app: 'codex', sessionId: 'c-1', resumeOffset: 5, at: 7, kind: 'tool_result', source: { file: 'x.jsonl', offset: 0, line: 1, sourceKey: 'k-1' },
    isSidechain: false, cwd: null, text: null, tool: null, edit: null, plan: null, shape: [],
    result: { toolUseId: 'cx1', exitCode: 0, isError: false, interrupted: false, testSummary: null, output: null } } };
  assert.deepEqual(toExtractRecord(item, true), { id: 'k-1', app: 'codex', sessionId: 'c-1', at: 7, kind: 'tool_result', text: null, tool: null,
    result: { toolUseId: 'cx1', exitCode: 0, isError: false, interrupted: false, testSummary: null }, plan: null, tainted: true, output: '3 passed in 0.01s' });
});

test('git commits: read-only log of a temp repo becomes recorded commit items, once each', () => {
  const t = db();
  const repo = mkdtempSync(join(tmpdir(), 'aihub-m8-git-'));
  try {
    const g = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_AUTHOR_NAME: 'Fake', GIT_AUTHOR_EMAIL: 'fake@example.invalid', GIT_COMMITTER_NAME: 'Fake', GIT_COMMITTER_EMAIL: 'fake@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
    g('init', '-q'); g('commit', '-q', '--allow-empty', '-m', 'LAB-123: one'); g('commit', '-q', '--allow-empty', '-m', 'LAB-123: two');
    const commits = gitCommitsSince(repo, null);
    assert.deepEqual(commits.map((c) => c.subject), ['LAB-123: one', 'LAB-123: two']);
    assert.deepEqual(gitCommitsSince(repo, commits[0].sha).map((c) => c.subject), ['LAB-123: two']);
    const s = svc(t);
    const T = 'TASKG' as TaskId;
    t.store.openTask(T, key('b'), null, 1);
    assert.equal(s.onCommits(T, commits, true), 2);
    assert.equal(s.onCommits(T, commits, true), 0);
    assert.ok(t.store.items(T).every((i) => provenanceLabel(i) === 'recorded'));
  } finally { t.done(); rmSync(repo, { recursive: true, force: true }); }
});

test('(d2)(h) M5 applyTaint / purgeContent with contentSinks(): the ledger sink nulls text; purge leaves no ledger bytes', () => {
  assert.deepEqual(contentSinks().map((x) => x.name), ['m8-ledger']);
  assert.equal(contentSinks()[0], ledgerSink);
  const t = db();
  try {
    const s = svc(t);
    const marker = 'LEDGER_MARKER_' + 'Q7Z3';
    const recs = claudeRecords.map((r) => (r.kind === 'user_prompt' ? { ...r, text: `${r.text} ${marker}` } : r));
    const out = s.onRecords(key('feature/LAB-123-x'), 'claude', 's-1', recs);
    assert.equal(out.kind, 'appended');
    if (out.kind !== 'appended') return;
    for (const r of recs) t.d.prepare("INSERT INTO records (app, session_id, record_id, source_offset, at, kind, text, tainted, ingested_at) VALUES (?,?,?,?,?,?,NULL,0,1)").run(r.app, r.sessionId, r.id, 1, 1, 'user');
    const req = t.store.current(out.task).find((i) => i.kind === 'user-request')!;
    assert.match(String((req.body as { text: string }).text), new RegExp(marker));
    const taint = { ...emptyTaint(), tainted: true, fromOffset: 0, fromAt: null };
    const r = applyTaint(t.d, 'claude', 's-1', taint, 500, contentSinks());
    assert.ok(r.changed > 0);
    for (const i of t.store.current(out.task)) {
      const b = i.body as Record<string, unknown>;
      for (const f of ['text', 'command', 'summaryLine']) if (f in b) assert.equal(b[f], null, `${i.kind}.${f}`);
    }
    assert.equal(t.store.getItem(req.id)!.provenance, 'recorded');
    // purge: a second task's text, then M5 purgeContent('all') with the shared sinks
    const out2 = s.onRecords({ repoId: R, worktree: 'v'.repeat(64), branch: 'b' }, 'codex', 'c-1', codexRecords.map((x) => (x.kind === 'user_prompt' ? { ...x, text: marker } : x)));
    assert.equal(out2.kind, 'appended');
    t.d.exec('PRAGMA wal_checkpoint(PASSIVE)');
    const bytes = () => readFileSync(t.file).toString('latin1') + (existsSync(t.file + '-wal') ? readFileSync(t.file + '-wal').toString('latin1') : '');
    assert.ok(bytes().includes(marker));
    const p = purgeContent(t.d, 'all', contentSinks(), 2000, 900);
    assert.ok(p.ok, JSON.stringify(p));
    assert.ok(p.ok && p.value.sinks['m8-ledger'] > 0);
    assert.equal(bytes().includes(marker), false);
    assert.deepEqual(counters(t.store), [0, 0, 0, 0]);
  } finally { t.done(); }
});

test('(d2) the sink is a no-op on a database without the ledger tables (older schema)', () => {
  const base = mkdtempSync(join(tmpdir(), 'aihub-m8-old-'));
  try {
    const d = openDb(join(base, 'x.sqlite'), MIGRATIONS.filter((m) => m.version < 5));
    assert.equal(ledgerSink.purge(d, 'all', 1), 0);
    assert.equal(ledgerSink.retroTaint(d, 'claude', 's-1', emptyTaint(), 1), 0);
    d.close();
  } finally { rmSync(base, { recursive: true, force: true }); }
});

function hub(): { home: string; file: string; done(): void } {
  const home = mkdtempSync(join(tmpdir(), 'aihub-m8-home-'));
  mkdirSync(join(home, 'db'));
  return { home, file: join(home, 'db', 'aihub.sqlite'), done: () => rmSync(home, { recursive: true, force: true }) };
}

test('(g) aihub confirm: CLI process, direct DB, human approval consumed; agent contexts refused; no socket method', () => {
  const h = hub();
  try {
    const d = openDb(h.file);
    const store = new LedgerStore(d, { releaseTaskPins: () => {} });
    const T = 'TASKC' as TaskId;
    store.openTask(T, key('b'), null, 1);
    const w = store.insert(toolCallWorkItem(facts(), ctx(T), 'src/app.ts'));
    d.close();
    const lines: string[] = [];
    for (const refused of [approver({ env: { CLAUDECODE: '1' } }), approver({ stdinIsTTY: false }), approver({ surface: 'mcp' }),
      approver({ prompt: () => 'wrong phrase' })]) {
      assert.throws(() => confirmFromCli(h.home, w.id, refused, (l) => lines.push(l), { newId }), (e: LedgerError) => e.code === 'not-approved');
    }
    // an approval minted for another action is refused by consumeHumanApproval inside confirmItem
    assert.throws(() => confirmFromCli(h.home, w.id, () => approver()('release'), () => {}, { newId }), (e: LedgerError) => e.code === 'not-approved');
    const conf = confirmFromCli(h.home, w.id, approver(), (l) => lines.push(l), { newId, now: () => 5_000 });
    assert.deepEqual([provenanceLabel(conf), conf.supersedes, conf.sources.at(-1)?.kind], ['recorded', w.id, 'user-confirmation']);
    assert.match(lines[0], /work-item, inferred\): Edit src\/app\.ts/);
    assert.throws(() => confirmFromCli(h.home, conf.id, approver(), () => {}, { newId }), (e: LedgerError) => e.code === 'already-recorded');
    // schema skew and a missing DB are refused (only aihubd creates and migrates)
    assert.throws(() => confirmFromCli(h.home, w.id, approver(), () => {}, { newId, migrations: [...MIGRATIONS, { version: 99, sql: '' }] }), /expects v99/);
    const empty = hub();
    try { assert.throws(() => confirmFromCli(empty.home, w.id, approver(), () => {}, { newId }), /start aihubd first/); } finally { empty.done(); }
    // no daemon socket method can write a confirmation: the daemon registers no ledger.* / confirm method
    const src = readFileSync(new URL('../../src/services.ts', import.meta.url), 'utf8') + readFileSync(new URL('../../src/rpc.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /confirm_item|ledger\.confirm|confirmItem|confirmFromCli/);
  } finally { h.done(); }
});

test('review I1: gitCommitsSince refuses a non-hex since (no option injection)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'aihub-m8-git-'));
  try {
    execFileSync('git', ['-C', repo, 'init', '-q']);
    const out = join(repo, 'pwned.txt');
    assert.throws(() => gitCommitsSince(repo, `--output=${out}`), /since/);
    assert.equal(existsSync(out), false);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('review M2: a Cursor terminal command is redacted the same way before matching', () => {
  const t = db();
  try {
    const host = ['db1', 'prod', 'internal'].join('.');
    const cmd = `DB=${host} npx vitest run`;
    const recs = cursorRecords.map((r) => (r.tool ? { ...r, tool: { ...r.tool, command: cmd } } : r));
    const s = svc(t);
    const out = s.onRecords(key('b'), 'cursor', 'u-1', recs);
    if (out.kind !== 'appended') return assert.fail('not appended');
    const sup = s.onCursorTerminal(out.task, 'u-1', 'terminals/1.txt', [{ command: cmd, exitCode: 0 }]);
    assert.equal(sup.length, 1);
    assert.equal((sup[0].body as { command: string }).command.includes(host), false);
  } finally { t.done(); }
});

test('review M3/M4: ticket source points at the prompt or commit; restricted prompts give no ticket key', () => {
  for (const allowed of [true, false]) {
    const t = db();
    try {
      const out = svc(t, allowed).onRecords(key('main'), 'claude', 's-1', claudeRecords);
      if (out.kind !== 'appended') return assert.fail('not appended');
      const tk = t.store.getTask(out.task)!.ticket;
      if (!allowed) { assert.equal(tk, null); continue; }
      assert.deepEqual([tk?.key, tk?.from, tk?.source?.kind, tk?.source?.recordId], ['LAB-123', 'prompt', 'record', 'c1']);
    } finally { t.done(); }
  }
  const t = db();
  try {
    const out = svc(t).onRecords(key('main'), 'cursor', 'u-1', cursorRecords, [{ sha: 'abc1234', subject: 'LAB-7: x', at: 3 }]);
    if (out.kind !== 'appended') return assert.fail('not appended');
    const tk = t.store.getTask(out.task)!.ticket;
    assert.deepEqual([tk?.key, tk?.from, tk?.source?.kind, tk?.source?.commit], ['LAB-7', 'commit', 'commit', 'abc1234']);
  } finally { t.done(); }
});
