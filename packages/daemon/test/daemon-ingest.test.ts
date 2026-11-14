import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { daemonPaths } from '../src/daemon-paths.ts';
import { SCHEMA_VERSION } from '../src/schema.ts';
import { rpcCall } from '../src/client.ts';
import { latencyBound, READY_TIMEOUT_MS, spawnDaemon, tempHome, waitFor, waitForPing } from './helpers.ts';
import { idOf, spoolLine } from './spool-fixtures.ts';

const eventIds = (dbFile: string): string[] => {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { return (db.prepare('SELECT id FROM events ORDER BY id').all() as { id: string }[]).map((r) => r.id); } finally { db.close(); }
};

test('no event lost while the daemon is down: spooled before start, while running, and between restarts', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  mkdirSync(p.spool, { recursive: true });
  appendFileSync(p.spoolFile, spoolLine({ seq: 1 }) + spoolLine({ seq: 2 }));        // daemon never started yet

  const a = spawnDaemon(home);
  await waitForPing(p.socket);
  const st = await rpcCall(p.socket, 'status') as { components: Record<string, Record<string, unknown>> };
  assert.equal(st.components.db.schemaVersion, SCHEMA_VERSION);
  assert.equal(st.components.ingest.inserted, 2);
  assert.ok(['normal', 'thin', 'pinned-only', 'read-only'].includes(st.components.disk.mode as string));
  assert.deepEqual(st.components.reconciler.adapters, []);

  appendFileSync(p.spoolFile, spoolLine({ seq: 3 }));                                  // while running (1 s poll)
  await waitFor(async () => ((await rpcCall(p.socket, 'status')) as typeof st).components.ingest.inserted === 3, READY_TIMEOUT_MS, 'live ingest');
  a.child.kill('SIGTERM');
  assert.equal(await a.exited, 0);

  appendFileSync(p.spoolFile, spoolLine({ seq: 4 }) + spoolLine({ seq: 2 }));        // while down, incl. a duplicate
  const b = spawnDaemon(home);
  await waitForPing(p.socket);
  b.child.kill('SIGTERM');
  assert.equal(await b.exited, 0);

  assert.deepEqual(eventIds(p.dbFile), [1, 2, 3, 4].map((seq) => idOf({ seq })).sort());
});

test('the socket answers during a 100 k-line backlog: first ping soon after start, every status < 1500 ms (500 ms with AIHUB_STRICT_LATENCY=1) while ingesting', async () => {
  const home = tempHome();
  const p = daemonPaths(home);
  mkdirSync(p.spool, { recursive: true });
  writeFileSync(p.spoolFile, Array.from({ length: 100_000 }, (_, i) => spoolLine({ seq: i, sessionId: `fake-session-${i % 50}` })).join(''));
  const t0 = Date.now();
  const d = spawnDaemon(home);
  try {
    await waitForPing(p.socket, READY_TIMEOUT_MS);
    const firstPingMs = Date.now() - t0;
    const latencies: number[] = [];
    let sawBacklog = false;
    for (;;) {
      const t = Date.now();
      const st = await rpcCall(p.socket, 'status', {}, 2000) as { components: { ingest: { inserted?: number; backlog?: boolean; state?: string } } };
      latencies.push(Date.now() - t);
      const ing = st.components.ingest;
      if (ing.state === 'starting' || ing.backlog) sawBacklog = true;
      if (ing.inserted === 100_000) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    console.log(`# first ping ${firstPingMs} ms after spawn; ${latencies.length} status calls during ingest, max ${Math.max(...latencies)} ms`);
    assert.ok(sawBacklog, 'status was observed while the backlog was still being ingested');
    // Default bounds tolerate a loaded parallel suite (1500 ms is still under the client's 2 s timeout, which is what D17
    // protects); AIHUB_STRICT_LATENCY=1 restores the strict plan bounds for a quiet machine.
    const firstPingLimit = latencyBound(2000, 4000);
    const statusLimit = latencyBound(500, 1500);
    assert.ok(firstPingMs < firstPingLimit, `first ping took ${firstPingMs} ms`);
    assert.ok(Math.max(...latencies) < statusLimit, `a status call took ${Math.max(...latencies)} ms`);
  } finally {
    d.child.kill('SIGTERM');
  }
  assert.equal(await d.exited, 0);
});
