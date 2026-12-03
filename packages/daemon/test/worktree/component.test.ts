// component.test.ts — the `worktree` component drives the lease from synthetic M3 `events` rows: SessionStart acquires,
// a second app is refused, SessionEnd releases, the next allowed edit takes the lease, hook-denied edits are ignored.
// Temp lab repo, temp hub home, synthetic sessions only.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { worktreeId } from '../../../core/src/ids.ts';
import { openDb } from '../../src/db.ts';
import { daemonPaths } from '../../src/daemon-paths.ts';
import { createTakeoverComponent } from '../../src/takeover/component.ts';
import { leaseFile } from '../../../core/src/paths.ts';
import { createWorktreeComponent } from '../../src/worktree/component.ts';
import { liveWorktree } from '../../src/worktree/live.ts';
import { labRepo, tempLab } from './helpers.ts';

const NOW = 1_700_000_000_000;
let n = 0;
function session(db: DatabaseSync, app: string, sid: string, w: string, cwd: string): void {
  db.prepare(`INSERT INTO sessions (app, session_id, worktree, cwd, first_seen_at, last_activity_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(app, sid, w, cwd, NOW, NOW, NOW);
}
function event(db: DatabaseSync, at: number, app: string, sid: string, ev: string, w: string, tool: string | null = null, decision = 'allow'): void {
  n++;
  db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'spool', ?, ?)`).run(`e-${n}`, at, app, sid, ev, w, tool, JSON.stringify({ decision, shape: [], flags: [] }), n, at);
}

test('worktree component: start → acquire; other app refused; end → release; next allowed edit takes it; denied edits ignored', () => {
  const repo = labRepo(tempLab());
  const W = worktreeId(repo);
  const paths = daemonPaths(mkdtempSync(join(tmpdir(), 'm11c-')));
  const db = openDb(paths.dbFile);
  let now = NOW;
  const live = liveWorktree({ db, paths, now: () => now });
  const c = createWorktreeComponent({ db, live });
  const holder = () => JSON.parse(readFileSync(live.leases.file(W), 'utf8')) as { app: string; sessionId: string; expiresAt: number };
  session(db, 'claude', 's-1', W, repo); session(db, 'codex', 'c-1', W, repo); session(db, 'claude', 's-2', W, repo);
  event(db, now, 'claude', 's-1', 'SessionStart', W);
  event(db, now, 'codex', 'c-1', 'SessionStart', W);
  c.poll();
  assert.deepEqual([holder().app, holder().sessionId], ['claude', 's-1']);
  assert.deepEqual([c.status().acquired, c.status().refused], [1, 1]);
  now += 60_000;
  event(db, now, 'claude', 's-1', 'Stop', W);
  event(db, now, 'claude', 's-1', 'SessionEnd', W);
  c.poll();
  assert.equal(holder().expiresAt, now, 'release wrote an expired lease; the file stays');
  now += 1000;
  event(db, now, 'claude', 's-2', 'PreToolUse', W, 'Write', 'deny');             // denied by the hook → ignored
  event(db, now, 'codex', 'c-1', 'PreToolUse', W, 'apply_patch');                 // allowed edit → takes the lease
  event(db, now, 'claude', 's-2', 'PreToolUse', W, 'Edit');                       // a third editor → refused
  event(db, now, 'claude', 's-2', 'PreToolUse', W, 'Bash');                       // not an edit tool → ignored
  c.poll();
  assert.deepEqual([holder().app, holder().sessionId], ['codex', 'c-1']);
  assert.deepEqual({ ...db.prepare('SELECT app, session_id FROM leases WHERE worktree = ?').get(W) }, { app: 'codex', session_id: 'c-1' });
  assert.deepEqual([c.status().acquired, c.status().refused, c.status().released], [2, 2, 1]);
});

test('review M1/I4: SessionEnd releases even when the session row has no cwd (root unknown)', () => {
  const repo = labRepo(tempLab());
  const W = worktreeId(repo);
  const paths = daemonPaths(mkdtempSync(join(tmpdir(), 'm11c-')));
  const db = openDb(paths.dbFile);
  const live = liveWorktree({ db, paths, now: () => NOW });
  assert.ok(live.leases.acquire(W, repo, { app: 'claude', sessionId: 's-1' }, 'session-start').granted);
  db.prepare(`INSERT INTO sessions (app, session_id, worktree, cwd, first_seen_at, last_activity_at, updated_at) VALUES ('claude', 's-1', ?, NULL, ?, ?, ?)`).run(W, NOW, NOW, NOW);
  event(db, NOW, 'claude', 's-1', 'SessionEnd', W);
  const c = createWorktreeComponent({ db, live });
  c.poll();
  assert.equal(JSON.parse(readFileSync(live.leases.file(W), 'utf8')).expiresAt, NOW);
  assert.equal(c.status().released, 1);
});

test('review C1: M9 takeover + M11 worktree components on one batch, both orders: a released lease is never revived', () => {
  for (const order of ['m11-first', 'm9-first'] as const) {
    const repo = labRepo(tempLab());
    const W = worktreeId(repo);
    const paths = daemonPaths(mkdtempSync(join(tmpdir(), 'm11c-')));
    const db = openDb(paths.dbFile);
    let now = NOW;
    const live = liveWorktree({ db, paths, now: () => now });
    const m11 = createWorktreeComponent({ db, live });
    // M9's component with only what its poll uses (lease file path, TTL); packet builds are never awaited here
    const m9 = createTakeoverComponent({ db, makeError: (c: string, m: string) => new Error(`${c}: ${m}`),
      ports: { leaseFile: () => leaseFile(paths, W), config: { leaseIdleMs: 15 * 60_000, leaseTtlMs: 3_600_000, maxBytes: 16_384, snapshotDeadlineMs: 1_500 } } as never,
      worktreeOf: (id: string) => (id === W ? { worktree: repo, worktreeId: W } : null) });
    const both = () => { if (order === 'm11-first') { m11.poll(); m9.poll(); } else { m9.poll(); m11.poll(); } };
    session(db, 'claude', 's-1', W, repo); session(db, 'codex', 'c-1', W, repo); session(db, 'claude', 's-2', W, repo);
    event(db, now, 'claude', 's-1', 'SessionStart', W);
    both();
    now += 5 * 60_000;                                           // the holder's last heartbeat is old enough to refresh
    event(db, now, 'claude', 's-1', 'Stop', W);
    event(db, now, 'claude', 's-1', 'SessionEnd', W);
    both();
    const l = JSON.parse(readFileSync(live.leases.file(W), 'utf8')) as { app: string; expiresAt: number; heartbeatAt: number };
    assert.ok(l.expiresAt <= now, `${order}: lease stays expired (expiresAt ${l.expiresAt - now} ms from now)`);
    now += 1000;
    event(db, now, 'codex', 'c-1', 'PreToolUse', W, 'apply_patch');
    both();
    assert.equal(JSON.parse(readFileSync(live.leases.file(W), 'utf8')).app, 'codex', `${order}: the next allowed edit takes it`);
    m9.stop(); m11.stop();
  }
});

test('coordinator ruling: idle-but-live holder, > 1 h with no edits and no hook events → lease stays held; a second agent is denied', () => {
  const repo = labRepo(tempLab());
  const W = worktreeId(repo);
  const paths = daemonPaths(mkdtempSync(join(tmpdir(), 'm11c-')));
  const db = openDb(paths.dbFile);
  let now = NOW;
  const live = liveWorktree({ db, paths, now: () => now });
  const c = createWorktreeComponent({ db, live });
  const file = () => JSON.parse(readFileSync(live.leases.file(W), 'utf8')) as { app: string; sessionId: string; heartbeatAt: number; expiresAt: number };
  session(db, 'claude', 's-1', W, repo); session(db, 'codex', 'c-1', W, repo);
  event(db, now, 'claude', 's-1', 'SessionStart', W);
  c.poll();
  assert.equal(file().app, 'claude');
  for (let i = 0; i < 15; i++) { now += 5 * 60_000; c.poll(); }   // 75 min, no events at all (the poll timer still runs)
  const l = file();
  assert.ok(now < l.expiresAt, `lease not past TTL (expiresAt ${l.expiresAt - now} ms from now)`);
  // the M2 hook's file-clock verdict for another agent is still `held` (not idle, not expired)
  assert.ok(now - l.heartbeatAt < live.idleMs(), 'heartbeat kept fresh for the live holder');
  // the daemon also denies a second agent's edit
  event(db, now, 'codex', 'c-1', 'PreToolUse', W, 'apply_patch');
  c.poll();
  assert.deepEqual([file().app, file().sessionId], ['claude', 's-1']);
  assert.equal(c.status().refused, 1);
  // positive evidence the holder is gone (SessionEnd) → released, never revived, next edit takes it
  now += 1000;
  event(db, now, 'claude', 's-1', 'SessionEnd', W);
  c.poll();
  now += 5 * 60_000; c.poll();
  assert.ok(file().expiresAt <= now, 'released lease is not kept alive');
  event(db, now, 'codex', 'c-1', 'PreToolUse', W, 'apply_patch');
  c.poll();
  assert.equal(file().app, 'codex');
});

test('coordinator ruling: an idle holder (alive, no SessionEnd) is not displaced by acquire even with the lease past TTL', () => {
  const repo = labRepo(tempLab());
  const W = worktreeId(repo);
  const paths = daemonPaths(mkdtempSync(join(tmpdir(), 'm11c-')));
  const db = openDb(paths.dbFile);
  let now = NOW;
  const live = liveWorktree({ db, paths, now: () => now });
  session(db, 'claude', 's-1', W, repo);
  event(db, now, 'claude', 's-1', 'SessionStart', W);
  assert.ok(live.leases.acquire(W, repo, { app: 'claude', sessionId: 's-1' }, 'session-start').granted);
  now += 2 * 3_600_000;                                            // no keepalive ran: file is past TTL
  const r = live.leases.acquire(W, repo, { app: 'codex', sessionId: 'c-1' }, 'edit');
  assert.equal(!r.granted && r.reason, 'held-by-active');
});
