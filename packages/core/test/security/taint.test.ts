// packages/core/test/security/taint.test.ts — Task 5.2 taint tracker (spec §7.1 step 2; m5-policy.md §3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventId } from '../../src/ids.ts';
import { DEFAULT_SECRET_PATTERNS } from '../../src/pathclass.ts';
import { DEFAULT_PRODUCTION_TOOLS } from '../../src/security/policy.ts';
import type { TaintInput } from '../../src/security/taint.ts';
import { createTaintTracker } from '../../src/security/taint.ts';
import { BUILTIN_CLASSES, materializeSecret } from '../../../fixtures/src/secrets.ts';

const rules = { productionTools: DEFAULT_PRODUCTION_TOOLS, secretPatterns: DEFAULT_SECRET_PATTERNS, productionMcpServers: ['fake-prod-db'] };
const S = { app: 'claude' as const, sessionId: 'sess-1' };
let off = 0;
const rec = (over: Partial<TaintInput>): TaintInput => ({ offset: (off += 100), at: 1_700_000_000_000 + off, kind: 'user_prompt',
  text: null, tool: null, toolOutput: null, ...over });
const bash = (command: string, extra: Partial<TaintInput> = {}): TaintInput =>
  rec({ kind: 'tool_call', tool: { name: 'Bash', form: 'structured', command, paths: [], toolUseId: null, mcp: null }, ...extra });

test('clean session: nothing tainted', () => {
  const t = createTaintTracker(S, rules, null);
  assert.equal(t.observe(rec({ text: 'hello' })).tainted, false);
  assert.equal(t.observe(bash('git status')).tainted, false);
  assert.equal(t.observe(bash('ls', { toolOutput: 'a.ts\nb.ts\n/Users/fake/dev/lab-repo/x' })).tainted, false,
    'home paths, hosts and emails in output are redacted on release but do not taint');
  assert.deepEqual(t.state(), { v: 1, tainted: false, fromOffset: null, fromAt: null, triggers: [] });
});

test('a production tool taints from its record onwards, monotone; earlier records stay clean', () => {
  const t = createTaintTracker(S, rules, null);
  const before = rec({ text: 'plan the query' });
  t.observe(before);
  const run = bash('rds-connect fake-prod-0 -c "select 1"');
  assert.equal(t.observe(run).tainted, true);
  assert.equal(t.observe(rec({ text: 'later prompt' })).tainted, true);
  assert.equal(t.isTainted(before.offset, before.at), false);
  assert.equal(t.state().fromOffset, run.offset);
  assert.deepEqual(t.state().triggers.map((x) => [x.reason, x.detail.tool]), [['production-tool', 'rds-connect']]);
  t.observe(bash('git status'));
  assert.equal(t.state().tainted, true, 'nothing untaints');
});

test('text-form calls (Codex imports) taint, both as a tool call and inside record text', () => {
  const t = createTaintTracker({ app: 'codex', sessionId: 'imp-1' }, rules, null);
  const r = rec({ kind: 'user_prompt', text: 'context\n[external_agent_tool_call: Bash {"command":"aws logs tail fake-group"}]' });
  assert.equal(t.observe(r).tainted, true);
  assert.equal(t.state().triggers[0].reason, 'production-tool-text-form');
  const t2 = createTaintTracker({ app: 'codex', sessionId: 'imp-2' }, rules, null);
  const call = rec({ kind: 'tool_call', tool: { name: 'Bash', form: 'text-form', command: 'Bash {"command":"chamber read fake key"}', paths: [], toolUseId: null, mcp: null } });
  assert.equal(t2.observe(call).tainted, true);
  assert.equal(t2.state().triggers[0].reason, 'production-tool-text-form');
});

test('secret-file reads taint: structured paths and shell arguments', () => {
  const t = createTaintTracker(S, rules, null);
  const read = rec({ kind: 'tool_call', tool: { name: 'Read', form: 'structured', command: null, paths: ['/Users/fake/dev/lab-repo/.env.local'], toolUseId: null, mcp: null } });
  assert.equal(t.observe(read).tainted, true);
  assert.deepEqual(t.state().triggers[0], { reason: 'secret-file-read', offset: read.offset, at: read.at, spoolEventId: null, detail: { pattern: '.env*' } });
  const t2 = createTaintTracker(S, rules, null);
  assert.equal(t2.observe(bash('cat certs/server.key')).tainted, true);
});

test('secret-pattern tool output taints (transient output scanned, never kept)', () => {
  const t = createTaintTracker(S, rules, null);
  const token = materializeSecret(BUILTIN_CLASSES['github-like'], 51, 1);   // built at run time (fixtures-lib §2)
  const r = bash('npm run show-config', { toolOutput: `config ok\nGITHUB=${token}\n` });
  assert.equal(t.observe(r).tainted, true);
  const s = JSON.stringify(t.state());
  assert.ok(!s.includes(token) && !s.includes('npm run show-config'), 'state holds names only, never values or commands');
  assert.equal(t.state().triggers[0].reason, 'secret-pattern-output');
});

test('spool hook flags link to their record by tool_use_id; unmatched flags taint from their time', () => {
  const t = createTaintTracker(S, rules, null);
  const id = eventId('claude', 'sess-1', 'PreToolUse', { recordId: 'toolu_01' });
  const call = rec({ kind: 'tool_call', tool: { name: 'Bash', form: 'structured', command: './wrapped.sh', paths: [], toolUseId: 'toolu_01', mcp: null } });
  assert.equal(t.observe(call).tainted, false, 'the command alone does not show a production tool');
  const trig = t.observeSpool({ id, at: call.at!, event: 'PreToolUse', flags: ['production-tool:rds-connect', 'tainted'] });
  assert.deepEqual(trig.map((x) => [x.reason, x.offset, x.spoolEventId]), [['hook-flag', call.offset, id]]);
  assert.equal(t.isTainted(call.offset, call.at), true);

  const t2 = createTaintTracker(S, rules, null);
  const at = 1_800_000_000_000;
  t2.observeSpool({ id: 'f'.repeat(64), at, event: 'PreToolUse', flags: ['tainted'] });
  assert.equal(t2.isTainted(1, at - 1), false);
  assert.equal(t2.isTainted(1, at), true);
  assert.equal(t2.isTainted(1, null), true, 'a record without a time counts as tainted (conservative)');
});

test('a spool flag that arrives first is linked when its record shows up', () => {
  const t = createTaintTracker(S, rules, null);
  const id = eventId('claude', 'sess-1', 'PreToolUse', { recordId: 'toolu_09' });
  t.observeSpool({ id, at: 1_900_000_000_000, event: 'PreToolUse', flags: ['production-tool:cw-logs'] });
  const call = rec({ kind: 'tool_call', tool: { name: 'Bash', form: 'structured', command: 'make logs', paths: [], toolUseId: 'toolu_09', mcp: null } });
  const r = t.observe(call);
  assert.equal(r.tainted, true);
  assert.equal(t.state().fromOffset, call.offset);
});

test('the M2 taint marker taints the whole session (its time is the last merge, not the start)', () => {
  const t = createTaintTracker(S, rules, null);
  t.observeMarker({ v: 1, app: 'claude', sessionId: 'sess-1', at: 5, reasons: ['production-tool:psql'] });
  assert.equal(t.state().fromOffset, 0);
  assert.equal(t.isTainted(1, 1), true);
  assert.deepEqual(t.observeMarker({ v: 1, app: 'codex', sessionId: 'sess-1', at: 5, reasons: [] }), [], 'other session: ignored');
});

test('retroactive: restoring a prior state and filling an earlier gap moves the taint point back', () => {
  const t = createTaintTracker(S, rules, null);
  const late = bash('psql -c 1', { offset: 900, at: 900 });
  t.observe(late);
  const prior = t.state();
  const t2 = createTaintTracker(S, rules, prior);
  const early = bash('aws s3 ls', { offset: 300, at: 300 });
  t2.observe(early);
  assert.equal(t2.state().fromOffset, 300);
  assert.equal(t2.isTainted(500, 500), true);
});

test('triggers are capped; the earliest taint point is always kept', () => {
  const t = createTaintTracker(S, rules, null);
  for (let i = 0; i < 80; i++) t.observe(bash('aws s3 ls', { offset: 1000 - i, at: 1000 - i }));
  assert.equal(t.state().triggers.length, 50);
  assert.equal(t.state().fromOffset, 921);
});

test('review I4: a call to a production MCP server taints (M4 mcp field or the mcp__server__tool name); others do not', () => {
  const call = (name: string, mcp: { server: string; tool: string } | null) =>
    rec({ kind: 'tool_call', tool: { name, form: 'structured', command: null, paths: [], toolUseId: null, mcp } });
  const t = createTaintTracker(S, rules, null);
  assert.equal(t.observe(call('mcp__docs__search', { server: 'docs', tool: 'search' })).tainted, false);
  assert.equal(t.observe(call('mcp__fake-prod-db__query', null)).tainted, true);
  assert.deepEqual(t.state().triggers.map((x) => [x.reason, x.detail.tool]), [['production-mcp', 'mcp:fake-prod-db']]);
  const t2 = createTaintTracker(S, rules, null);
  assert.equal(t2.observe(call('query', { server: 'FAKE-PROD-DB', tool: 'query' })).tainted, true);
});

test('review I3: a scan stopped by a limit taints with tool unknown (fail closed)', () => {
  const t = createTaintTracker(S, rules, null);
  let deep = 'ls';
  for (let i = 0; i < 12; i++) deep = `sh -c '${deep.replace(/'/g, `'\\''`)}'`;
  assert.equal(t.observe(bash(deep)).tainted, true);
  assert.equal(t.state().triggers[0].detail.tool, 'unknown');
});
