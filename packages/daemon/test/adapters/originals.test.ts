// Task 4.6 — originals untouched: hash every entry (content + mode, symlinks, directories) of all three synthetic stores
// before and after a full ingest (reconciler ticks + every read API). Expected: 0 differences and no new file.
// The Codex state DB is in WAL mode with a WRITER CONNECTION HELD OPEN and auto-checkpoint off, with one thread row that
// exists only in the -wal file — the situation in which even a read-only SQLite open rewrites -shm (review C2).
// Pass 1: writable store, hashes compared (a write or a new sidecar shows up as a diff). Pass 2: every store file 0444
// and every dir 0555, so any write attempt fails loudly; record counts must still be complete.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPrng } from '../../../fixtures/src/prng.ts';
import { diffTreeHash, hashTree, makeTempRoot } from '../../../fixtures/src/tree.ts';
import type { App } from '../../../core/src/types.ts';
import { CodexAdapter } from '../../src/adapters/codex.ts';
import { CursorAdapter } from '../../src/adapters/cursor.ts';
import { openDb } from '../../src/db.ts';
import { nullLogger } from '../../src/log.ts';
import { createReconciler } from '../../src/reconciler.ts';
import { buildStore } from './stores.ts';

function readOnlyTree(root: string): void {
  for (const name of readdirSync(root)) {
    const p = join(root, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) readOnlyTree(p); else chmodSync(p, 0o444);
  }
  chmodSync(root, 0o555);
}

async function fullIngest(stores: ReturnType<typeof buildStore>[]) {
  const adapters = stores.map((s) => (s.app === 'codex' ? new CodexAdapter({ storeRoot: s.root, cacheDir: makeTempRoot('orig-cache') }) : s.make()));
  const db = openDb(join(makeTempRoot('orig-db'), 'aihub.sqlite'));
  const rec = createReconciler({ db, adapters, log: nullLogger, batchLimit: 3 });
  await rec.tick();
  await rec.tick();
  for (const a of adapters) {
    for (const s of await a.listSessions(0)) { await a.sessionMeta(s.sessionId); await a.readItems(s.sessionId, 0, 10_000); }
    await a.formatFingerprint();
  }
  const cursor = adapters[2] as CursorAdapter;
  for (const t of await cursor.listTerminals()) await cursor.readTerminal(t);
  for (const p of await cursor.listPlans()) await cursor.readPlan(p);
  const counts = Object.fromEntries((['claude', 'codex', 'cursor'] as App[]).map((app) =>
    [app, (db.prepare('SELECT count(*) AS n FROM records WHERE app = ?').get(app) as { n: number }).n]));
  const sessions = (db.prepare("SELECT count(*) AS n FROM sessions WHERE app = 'codex'").get() as { n: number }).n;
  return { counts, sessions, errors: rec.status().errors, codexErrors: (adapters[1] as CodexAdapter).dbErrors };
}

test('full ingest of the Claude, Codex (WAL, writer open) and Cursor synthetic stores changes no byte, mode or entry', async () => {
  const stores = (['claude', 'codex', 'cursor'] as App[]).map((app) => buildStore(app, 4600));
  const expected = Object.fromEntries(stores.map((s) => [s.app, s.sessions.reduce((n, x) => n + x.kinds.length, 0)]));
  const codex = stores[1];
  const writer = new DatabaseSync(join(codex.root, 'state_5.sqlite'));
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  const walOnly = createPrng(4600).fork('wal-only').uuid();
  writer.prepare('INSERT INTO threads (id, cwd, rollout_path, updated_at) VALUES (?, ?, NULL, ?)').run(walOnly, '/Users/fake/dev/lab-repo', 1_793_000_000);
  try {
    const before = stores.map((s) => hashTree(s.root));
    assert.ok('state_5.sqlite-wal' in before[1] && 'state_5.sqlite-shm' in before[1], 'the WAL sidecars exist (writer open)');
    const p1 = await fullIngest(stores);
    assert.deepEqual(p1.counts, expected, 'pass 1: every record ingested');
    assert.equal(p1.sessions, codex.sessions.length + 1, 'the thread row that lives only in the -wal file is seen (copy includes -wal)');
    assert.deepEqual([p1.errors, p1.codexErrors], [0, 0]);
    stores.forEach((s, i) => assert.deepEqual(diffTreeHash(before[i], hashTree(s.root)), { added: [], removed: [], changed: [] }, `pass 1 ${s.app}`));

    for (const s of stores) readOnlyTree(s.root);
    const ro = stores.map((s) => hashTree(s.root));
    const p2 = await fullIngest(stores);
    assert.deepEqual(p2.counts, expected, 'pass 2 (read-only stores): every record ingested, no write needed');
    assert.deepEqual([p2.errors, p2.codexErrors], [0, 0]);
    stores.forEach((s, i) => assert.deepEqual(diffTreeHash(ro[i], hashTree(s.root)), { added: [], removed: [], changed: [] }, `pass 2 ${s.app}`));
  } finally { writer.close(); }
});
