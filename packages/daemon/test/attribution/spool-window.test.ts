// packages/daemon/test/attribution/spool-window.test.ts — M7 Task 7.5: tool events read from M3 `events` by seq.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { SpoolWindow, toSpoolEventView } from '../../src/attribution/spool-window.ts';
import { ev, W } from './helpers.ts';

function insert(db: ReturnType<typeof openDb>, e: ReturnType<typeof ev> | { id: string; at: number; event: string }, i: number) {
  const rec = { v: 1, ...e, session: 'session' in e ? { app: (e as { app: string }).app, sessionId: e.session.sessionId, transcriptPath: null } : { app: 'claude', sessionId: 's', transcriptPath: null },
    app: 'app' in e ? e.app : 'claude', worktree: 'worktree' in e ? e.worktree : W, shape: [], reason: null, clone: null, hook: { pid: 1, durMs: 1 } };
  db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(rec.id, rec.at, rec.app, rec.session.sessionId, rec.event, rec.worktree, ('tool' in e ? e.tool : null) as string | null,
    JSON.stringify(rec), 'spool:events.ndjson', i, 1);
}

test('payload parsing keeps tool events only and the fields attribution reads', () => {
  const e = ev({ event: 'PreToolUse', tool: 'Edit', at: 5, paths: ['a'], cwd: '/r' });
  assert.deepEqual(toSpoolEventView(JSON.stringify({ ...e, v: 1, session: { app: 'claude', sessionId: 's-1', transcriptPath: null } })), e);
  assert.equal(toSpoolEventView(JSON.stringify({ ...e, event: 'SessionStart' })), null);
  assert.equal(toSpoolEventView('{not json'), null);
});

test('loads the recent window backwards by seq, then follows new rows; old rows drop out', () => {
  const db = openDb(join(realpathSync(mkdtempSync(join(tmpdir(), 'aih-sw-'))), 'a.sqlite'));
  let now = 1_000_000;
  for (let i = 0; i < 3_000; i++) insert(db, ev({ event: 'PreToolUse', tool: 'Bash', at: i * 100 }), i);      // ends at t = 299 900
  insert(db, { id: 'x'.repeat(64), at: 999_000, event: 'SessionStart' } as never, 3_000);
  const w = new SpoolWindow(db, { keepMs: 900_000, now: () => now });
  w.advance();
  assert.equal(w.events(W, 0, 2_000_000).length, 2_000);              // t ≥ 100 000 only
  insert(db, ev({ event: 'PostToolUse', tool: 'Bash', at: 999_500 }), 3_001);
  w.advance();
  assert.equal(w.events(W, 999_000, 1_000_000).length, 1);
  now = 1_250_000;
  w.advance();
  assert.equal(w.events(W, 0, 2_000_000).length, 1);                  // horizon 350 000: only the new Post is left
  assert.equal(w.events('f'.repeat(64), 0, 2_000_000).length, 0);
  db.close();
});
