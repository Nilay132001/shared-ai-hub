// packages/daemon/test/takeover/ports-live.test.ts — Task 9.10: packet build → takeover through the live ports over the
// shared fixture (real temp files, in-memory SQLite, STUB upstreams incl. an M5 decideAccess stub that honours the
// caller project, review M7). No model call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refreshPacket } from '../../src/takeover/packet-service.ts';
import { readPacket, renderLikeHook } from '../../src/takeover/packet-builder.ts';
import { takeoverTask } from '../../src/takeover/takeover.ts';
import { packetFile } from '../../../core/src/paths.ts';
import { validateTakeoverResult } from '../../../core/src/contracts/takeover.ts';
import { setup } from './live-fixture.ts';

test('packet → takeover through the live ports: complete, redacted, shareable-only packet, per-caller briefing', async () => {
  const s = setup({ releasedToClaude: true });
  s.event('claude', 's-1', 'UserPromptSubmit', s.getNow() - 20_000);
  s.event('claude', 's-1', 'Stop', s.getNow() - 15_000);
  const built = await refreshPacket(s.ports, s.w);
  assert.equal(built.kind, 'written');
  const pk = readPacket(packetFile(s.paths, s.w.worktreeId), s.w.worktreeId);
  assert.equal(pk.kind, 'ok');
  if (pk.kind !== 'ok') return;
  assert.doesNotMatch(pk.packet.summary, /released-only note|@example\.invalid/);  // shareable-only + redacted
  assert.match(pk.packet.summary, /\[REDACTED:email\]/);
  assert.ok(Buffer.byteLength(renderLikeHook(pk.packet)) <= 16_384);

  s.setNow(s.getNow() + 1_000);
  s.event('codex', 's-9', 'SessionStart', s.getNow() - 500);    // the target session's hook fired
  const forCodex = await takeoverTask(s.ports, { worktreePath: s.w.worktree, to: { app: 'codex', sessionId: 's-9' }, surface: 'mcp', identity: s.agent() });
  const v = validateTakeoverResult(forCodex);
  assert.ok(v.ok, v.ok ? '' : v.detail);
  assert.equal(forCodex.status, 'complete', forCodex.briefing?.text ?? '');
  assert.match(forCodex.briefing!.text, /\[withheld: provider-not-allowed\] \(ref item:I2\)/);
  assert.equal(forCodex.recovery!.sessions.length, 2);
  assert.ok(s.seenProjects.every((p) => p === s.w.worktree));      // review C3: the caller's derived project reaches M5
  assert.deepEqual(s.audits.map((a) => a.operation), ['build_packet', 'takeover_task', 'takeover_task']);
  assert.equal((s.db.prepare('SELECT COUNT(*) AS n FROM handoffs').get() as { n: number }).n, 1);
  assert.equal((s.db.prepare('SELECT session_id FROM leases').get() as { session_id: string }).session_id, 's-9');
  const forClaude = await takeoverTask(s.ports, { worktreePath: s.w.worktree, to: { app: 'claude', sessionId: 's-1' }, surface: 'mcp', identity: s.agent() });
  assert.equal(forClaude.refusedBecause, 'lease-held-by-active');                // codex s-9 holds it now
});

test('a tainted request is withheld from every briefing and never enters the packet', async () => {
  const s = setup({ taintedRequest: true });
  s.event('claude', 's-1', 'Stop', s.getNow() - 15 * 60_000);       // older than hookFreshMs: s-3 is the only recent Claude session
  await refreshPacket(s.ports, s.w);
  const pk = readPacket(packetFile(s.paths, s.w.worktreeId), s.w.worktreeId);
  assert.ok(pk.kind === 'ok' && !/exponential backoff/.test(pk.packet.summary));
  s.event('claude', 's-3', 'SessionStart', s.getNow());
  const r = await takeoverTask(s.ports, { worktreePath: s.w.worktree, to: { app: 'claude', sessionId: 's-3' }, surface: 'mcp', identity: s.agent() });
  assert.doesNotMatch(r.briefing!.text, /exponential backoff/);
  assert.match(r.briefing!.text, /\[withheld: tainted-session\]/);
  // Two Claude sessions active in the worktree → neither is proven (review C2): no lease, shareable-only content.
  s.event('claude', 's-4', 'SessionStart', s.getNow());
  const amb = await takeoverTask(s.ports, { worktreePath: s.w.worktree, to: { app: 'claude', sessionId: 's-4' }, surface: 'mcp', identity: s.agent() });
  assert.equal(amb.lease?.granted === false && amb.lease.reason, 'no-session');
});

test('review C3 (live): a caller whose derived project is another project gets nothing (hidden worktree)', async () => {
  const s = setup();
  s.event('codex', 's-9', 'SessionStart', s.getNow());
  await refreshPacket(s.ports, s.w);
  const r = await takeoverTask(s.ports, { worktreePath: s.w.worktree, to: { app: 'codex', sessionId: 's-9' }, surface: 'mcp',
    identity: { ...s.agent(), projectRoot: '/Users/fake/dev/other-project' } });
  assert.deepEqual([r.status, r.refusedBecause], ['refused', 'worktree-unknown']);
  assert.doesNotMatch(r.briefing!.text, /Retry logic|retry helper|LAB-12|src\/retry/);
});

test('review I5 (live): M9 half-done items and change lines are access-checked by their source session', async () => {
  const s = setup();
  s.event('claude', 's-taint', 'PreToolUse', s.getNow() - 30_000);   // an unpaired call of a TAINTED session
  s.event('codex', 's-9', 'SessionStart', s.getNow());
  await refreshPacket(s.ports, s.w);
  const r = await takeoverTask(s.ports, { worktreePath: s.w.worktree, to: { app: 'codex', sessionId: 's-9' }, surface: 'mcp', identity: s.agent() });
  const hd = r.recovery!.items.find((i) => i.provenance === 'inferred');
  assert.ok(hd && hd.session?.sessionId === 's-taint');
  assert.ok(s.seenProjects.length > 0);
  // the stub M5 shows metadata (title: tool + path) for same-project callers, as spec §7.2 allows for tainted sessions
  assert.match(r.briefing!.text, /Unfinished/);
});

test('an event ingested after the packet build, older than 5 s, makes the takeover degraded: context-freshness names it', async () => {
  const s = setup();
  await refreshPacket(s.ports, s.w);
  s.setNow(s.getNow() + 60_000);
  s.event('claude', 's-1', 'PostToolUse', s.getNow() - 6_000);   // ingested 6 s ago, after the build: not in the packet
  s.event('codex', 's-9', 'SessionStart', s.getNow());
  const r = await takeoverTask(s.ports, { worktreePath: s.w.worktree, to: { app: 'codex', sessionId: 's-9' }, surface: 'mcp', identity: s.agent() });
  assert.equal(r.status, 'degraded');
  assert.equal(r.briefing!.text.split('\n')[0], 'AI Hub: DEGRADED handoff (incomplete) - failed: context-freshness');
  assert.equal(r.health.checks.find((c) => c.id === 'context-freshness')!.reason, 'packet-behind-events');
});

test('a path outside any git worktree is refused as worktree-unknown', async () => {
  const s = setup();
  const r = await takeoverTask(s.ports, { worktreePath: realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m9-nogit-'))), to: { app: 'codex', sessionId: 's' },
    surface: 'cli', identity: s.agent() });
  assert.equal(r.refusedBecause, 'worktree-unknown');
});

test('review I3: the packet never carries metadata of a session M5 limits to metadata-only (tainted)', async () => {
  const s = setup();
  s.event('claude', 's-1', 'UserPromptSubmit', s.getNow() - 20_000);
  s.event('codex', 's-taint', 'PreToolUse', s.getNow() - 18_000);
  s.event('codex', 's-taint', 'SessionEnd', s.getNow() - 17_000);
  const built = await refreshPacket(s.ports, s.w);
  assert.equal(built.kind, 'written');
  const pk = readPacket(packetFile(s.paths, s.w.worktreeId), s.w.worktreeId);
  assert.equal(pk.kind, 'ok');
  if (pk.kind !== 'ok') return;
  assert.match(pk.packet.summary, /claude session/);              // an unrestricted session's metadata stays
  assert.doesNotMatch(pk.packet.summary, /codex session/);
});

test('M9 review M1 (M10 Task 8): a user caller cannot widen its view with `to` — decided over every provider and the target', async () => {
  const s = setup({ releasedToClaude: true });
  s.event('claude', 's-1', 'UserPromptSubmit', s.getNow() - 20_000);
  s.event('claude', 's-1', 'Stop', s.getNow() - 15_000);
  await refreshPacket(s.ports, s.w);
  s.setNow(s.getNow() + 1_000);
  const user = { ...s.agent(), kind: 'user' as const };
  const seen: boolean[] = [];
  for (const [to, sessionId] of [['claude', 's-1'], ['codex', 's-9']] as const) {
    const r = await takeoverTask(s.ports, { worktreePath: s.w.worktree, to: { app: to, sessionId }, surface: 'cli', identity: user });
    seen.push(/released-only note/.test(r.briefing?.text ?? ''));
  }
  // the released-only note is content for claude alone: a user never sees it, whichever `to` it names
  assert.deepEqual(seen, [false, false]);
});
