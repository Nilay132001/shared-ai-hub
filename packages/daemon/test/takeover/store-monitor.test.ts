// packages/daemon/test/takeover/store-monitor.test.ts — M9 SQL over the M3 schema and the InterruptionMonitor (9.2).
// The DB is opened with M3's real `openDb` + MIGRATIONS (M3 is merged), which include M9's migration 6.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, schemaSql, userVersion } from '../../src/db.ts';
import { MIGRATIONS } from '../../src/schema.ts';
import { tempHome } from '../helpers.ts';
import { createInterruptionMonitor } from '../../src/takeover/monitor.ts';
import {
  builtSeqOf, hookEvidence, insertHandoff, latestEventAt, M9_MIGRATION_SQL, maxSeqOf, mirrorLease, pendingSince, recentSessionsOf, recordPacketBuild,
  sessionsOfWorktree, spoolEventsOf, worktreesBehind,
} from '../../src/takeover/store.ts';

const T0 = 1_700_000_000_000;
const W = '7'.repeat(64);
function db(): DatabaseSync {
  return openDb(join(tempHome(), 'db', 'aihub.sqlite'));
}
let off = 0;
function addEvent(d: DatabaseSync, app: string, sessionId: string, event: string, at: number, payload: Record<string, unknown> = {}) {
  off += 100;
  d.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'spool:events.ndjson', ?, ?)`).run(`id${off}`, at, app, sessionId, event, W,
    (payload.tool as string) ?? null, JSON.stringify({ decision: 'allow', shape: [], flags: [], ...payload }), off, at);
}
function addSession(d: DatabaseSync, app: string, sessionId: string, state = 'active') {
  d.prepare(`INSERT INTO sessions (app, session_id, worktree, state, first_seen_at, last_activity_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(app, sessionId, W, state, T0, T0, T0);
}
const stateOf = (d: DatabaseSync, app: string, s: string) =>
  ({ ...(d.prepare('SELECT state, ended_at FROM sessions WHERE app = ? AND session_id = ?').get(app, s) as { state: string; ended_at: number | null }) });

test('spool events come back as views with shape/decision/flags from the payload projection', () => {
  const d = db();
  addEvent(d, 'codex', 's-2', 'PostModelRequest', T0 + 2, { shape: ['error:string'], flags: ['tainted'] });
  addEvent(d, 'codex', 's-2', 'PreToolUse', T0 + 1, { tool: 'Bash', decision: 'deny' });
  const v = spoolEventsOf(d, 'codex', 's-2');
  assert.deepEqual(v.map((e) => [e.event, e.decision, e.shape, e.flags, e.tool]),
    [['PreToolUse', 'deny', [], [], 'Bash'], ['PostModelRequest', 'allow', ['error:string'], ['tainted'], null]]);
  assert.deepEqual(sessionsOfWorktree(d, W, 0), [{ app: 'codex', sessionId: 's-2' }]);
  assert.equal(latestEventAt(d, W), T0 + 2);
  assert.deepEqual(hookEvidence(d, 'codex', 's-2', W), { sessionEvents: 2, lastSessionEventAt: T0 + 2, lastAppEventInWorktreeAt: T0 + 2, sessionEventsInWorktree: 2 });
  assert.deepEqual(hookEvidence(d, 'claude', null, W), { sessionEvents: 0, lastSessionEventAt: null, lastAppEventInWorktreeAt: null, sessionEventsInWorktree: 0 });
  assert.equal(hookEvidence(d, 'codex', 's-2', 'f'.repeat(64)).sessionEventsInWorktree, 0);   // proof is per worktree
});

test('monitor marks Claude SessionEnd-without-Stop interrupted, a clean end ended, a Codex error streak interrupted', () => {
  const d = db();
  addSession(d, 'claude', 'cut'); addEvent(d, 'claude', 'cut', 'UserPromptSubmit', T0); addEvent(d, 'claude', 'cut', 'SessionEnd', T0 + 10);
  addSession(d, 'claude', 'ok'); addEvent(d, 'claude', 'ok', 'UserPromptSubmit', T0); addEvent(d, 'claude', 'ok', 'Stop', T0 + 5);
  addEvent(d, 'claude', 'ok', 'SessionEnd', T0 + 6);
  addSession(d, 'codex', 'net'); addEvent(d, 'codex', 'net', 'UserPromptSubmit', T0);
  addEvent(d, 'codex', 'net', 'PostModelRequest', T0 + 100, { shape: ['error:string'] });
  addSession(d, 'codex', 'quiet');                                         // no events: left to M3's reconciler
  const pinned: string[] = [];
  const m = createInterruptionMonitor({ db: d, now: () => T0 + 120_000, onInterrupted: (a, s) => pinned.push(`${a}/${s}`) });
  const r = m.tick();
  assert.deepEqual(r, { checked: 3, changed: 3, interrupted: 2, skipped: false });
  assert.equal(stateOf(d, 'claude', 'cut').state, 'interrupted');
  assert.deepEqual(stateOf(d, 'claude', 'ok'), { state: 'ended', ended_at: T0 + 120_000 });
  assert.equal(stateOf(d, 'codex', 'net').state, 'interrupted');
  assert.equal(stateOf(d, 'codex', 'quiet').state, 'active');
  assert.deepEqual(pinned.sort(), ['claude/cut', 'codex/net']);
  // Review M6: ended rows, and interrupted rows with no new event, are not re-read; idempotent.
  assert.deepEqual(m.tick(), { checked: 0, changed: 0, interrupted: 0, skipped: false });
  addEvent(d, 'codex', 'net', 'PostModelRequest', T0 + 130_000, { shape: ['error:null'] });   // a success revives it
  assert.deepEqual(m.tick(), { checked: 1, changed: 1, interrupted: 0, skipped: false });
  assert.equal(stateOf(d, 'codex', 'net').state, 'active');
});

test('monitor skips while the disk mode is read-only', () => {
  const d = db();
  const m = createInterruptionMonitor({ db: d, canWrite: () => false });
  assert.equal(m.tick().skipped, true);
});

test('review I2/I8: packet builds are tracked by seq; pending = ingest time of the oldest event not in the packet', () => {
  const d = db();
  assert.deepEqual([maxSeqOf(d, W), builtSeqOf(d, W), pendingSince(d, W)], [0, 0, null]);
  addEvent(d, 'claude', 's-1', 'UserPromptSubmit', T0 + 50);         // ingested_at = T0 + 50
  addEvent(d, 'claude', 's-1', 'Stop', T0 + 10);                     // happened earlier, ingested later: seq decides
  assert.equal(pendingSince(d, W), T0 + 10);
  assert.deepEqual(worktreesBehind(d), [W]);
  recordPacketBuild(d, W, maxSeqOf(d, W), T0 + 60);
  assert.deepEqual([pendingSince(d, W), worktreesBehind(d)], [null, []]);
  addEvent(d, 'claude', 's-1', 'PreToolUse', T0 + 5);                // ingested after the build with an OLD event time
  assert.equal(pendingSince(d, W), T0 + 5);
  assert.deepEqual(worktreesBehind(d), [W]);
});

test('review C2: recent non-ended sessions per app in a worktree (trust check input)', () => {
  const d = db();
  addSession(d, 'claude', 'a'); addEvent(d, 'claude', 'a', 'Stop', T0 + 100);
  addSession(d, 'claude', 'b', 'ended'); addEvent(d, 'claude', 'b', 'Stop', T0 + 100);
  addEvent(d, 'claude', 'c', 'Stop', T0 - 100_000);
  assert.deepEqual(recentSessionsOf(d, W, 'claude', T0), ['a']);
  assert.deepEqual(recentSessionsOf(d, W, 'codex', T0), []);
});

test('lease mirror upserts after the file write; refused results are not mirrored; handoff rows obey the status CHECK', () => {
  const d = db();
  const holder = { app: 'codex' as const, sessionId: 's-9', acquiredAt: 1, heartbeatAt: 2, expiresAt: 3 };
  mirrorLease(d, W, { granted: true, worktreeId: W, holder, previous: null, via: 'missing' });
  mirrorLease(d, W, { granted: true, worktreeId: W, holder: { ...holder, heartbeatAt: 5 }, previous: holder, via: 'own' });
  mirrorLease(d, W, { granted: false, reason: 'held-by-active', holder: null, suggestion: null });
  assert.deepEqual({ ...(d.prepare('SELECT app, session_id, heartbeat_at FROM leases').get() as object) }, { app: 'codex', session_id: 's-9', heartbeat_at: 5 });
  const row = { id: '01J000000000000000000000H1', at: T0, worktreeId: W, taskId: 'T1', to: { app: 'codex' as const, sessionId: 's-9', surface: 'mcp' as const },
    from: { app: 'claude' as const, sessionId: 's-1' }, status: 'degraded' as const, handoff: 'incomplete' as const, failedChecks: ['context-freshness'], auditId: null };
  insertHandoff(d, row);
  assert.throws(() => insertHandoff(d, { ...row, id: 'x2', status: 'degraded', handoff: 'complete' }), /CHECK constraint/);
  assert.deepEqual({ ...(d.prepare('SELECT status, handoff, failed_checks FROM handoffs').get() as object) },
    { status: 'degraded', handoff: 'incomplete', failed_checks: '["context-freshness"]' });
});

test('M9 migration is appended as version 6: migrating up from the v5 golden gives the v6 golden (M3 migration-append rule)', () => {
  const m = MIGRATIONS.find((x) => x.sql === M9_MIGRATION_SQL);
  assert.equal(m?.version, 6);
  const d = openDb(join(tempHome(), 'db', 'aihub.sqlite'), MIGRATIONS.slice(0, 5));
  assert.equal(userVersion(d), 5);
  d.close();
  const golden = (n: number) => readFileSync(new URL(`../fixtures/schema-v${n}.sql`, import.meta.url), 'utf8');
  const file = join(tempHome(), 'db', 'aihub.sqlite');
  openDb(file, MIGRATIONS.slice(0, 5)).close();
  const up = openDb(file, MIGRATIONS.slice(0, 6));
  assert.equal(userVersion(up), 6);
  assert.equal(schemaSql(up), golden(6));
});
