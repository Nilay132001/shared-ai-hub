// Task 4.7 — the M3 reconciler with the real M4 adapters. A session written with NO hooks (no spool event) is ingested
// on the next tick; with the default 30 s interval that is ≤ 60 s (one interval plus a tick in flight). The fast tests
// scale the interval; AIHUB_M4_REALTIME=1 runs the unscaled 30 s acceptance check (≈ 35–65 s, run in the background).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { findCanaries } from '../../../fixtures/src/secrets.ts';
import type { App } from '../../../core/src/types.ts';
import { openDb } from '../../src/db.ts';
import { startDaemon } from '../../src/daemon.ts';
import { nullLogger } from '../../src/log.ts';
import { adapterSource, createReconciler } from '../../src/reconciler.ts';
import { adapterComponents } from '../../src/adapters/wiring.ts';
import { rpcCall } from '../../src/client.ts';
import type { DriftMonitor } from '../../src/adapters/drift.ts';
import { tempHome, waitFor } from '../helpers.ts';
import { buildStore } from './stores.ts';

const APPS: App[] = ['claude', 'codex', 'cursor'];
const count = (db: ReturnType<typeof openDb>, app: App, sid?: string) =>
  (db.prepare(`SELECT count(*) AS n FROM records WHERE app = ?${sid ? ' AND session_id = ?' : ''}`).get(...(sid ? [app, sid] : [app])) as { n: number }).n;

// No --experimental-ffi under plain `node --test`: a fake peer reader, as in daemon.test.ts, so component RPC is allowed.
const fakeReader = () => ({ uid: process.getuid!(), gid: process.getgid!(), groups: [process.getgid!()], pid: process.pid, pidversion: 1,
  auditToken: [0, process.getuid!(), process.getgid!(), 0, 0, process.pid, 0, 1], identity: `${process.pid}@v1` });

test('tick-driven: all three stores ingested metadata-only; a no-hook append is picked up on the next tick only', async () => {
  const stores = APPS.map((a) => buildStore(a, 4700));
  const db = openDb(join(makeTempRoot('rr-db'), 'aihub.sqlite'));
  const now = { t: Date.UTC(2026, 10, 13, 12) };
  const rec = createReconciler({ db, adapters: stores.map((s) => s.make()), log: nullLogger, now: () => now.t, batchLimit: 4 });
  await rec.tick();
  for (const s of stores) {
    const expected = s.sessions.reduce((n, x) => n + x.kinds.length, 0);
    assert.equal(count(db, s.app), expected, `${s.app} all records`);
  }
  assert.equal((db.prepare('SELECT count(*) AS n FROM records WHERE text IS NOT NULL').get() as { n: number }).n, 0, 'metadata only (M3 §2)');
  for (const s of stores) {
    const target = s.sessions.find((x) => x.rel !== null && x.name !== 'truncated-tail')!;
    const before = count(db, s.app, target.id);
    s.append(target.id, 'written with no hook');
    now.t += 30_000;
    await rec.tick();
    assert.equal(count(db, s.app, target.id), before + 1, `${s.app} appended record ingested on the next tick`);
    const off = (db.prepare('SELECT offset FROM ingest_offsets WHERE source = ?').get(adapterSource(s.app, target.id)) as { offset: number }).offset;
    assert.ok(off > 0);
  }
  assert.equal(rec.status().errors, 0);
});

test('aihubd with the M4 adapters: status lists them and the drift monitor; no-hook sessions ingested within two intervals', async () => {
  const stores = APPS.map((a) => buildStore(a, 4701));
  const home = tempHome();
  let monitor: DriftMonitor | null = null;
  const intervalMs = 250;
  const d = await startDaemon({ home, peerReader: fakeReader, components: adapterComponents({ claude: stores[0].root, codex: stores[1].root, cursor: stores[2].root },
    { reconcileIntervalMs: intervalMs, ingestIntervalMs: 60_000, diskIntervalMs: 60_000, onMonitor: (m) => { monitor = m; } }) });
  try {
    const db = openDb(join(home, 'db', 'aihub.sqlite'));
    await waitFor(() => APPS.every((a) => count(db, a) > 0), 5000, 'first ingest');
    const comps = d.status().components as Record<string, Record<string, unknown>>;
    assert.deepEqual(comps.reconciler.adapters, ['claude:normal', 'codex:normal', 'cursor:normal']);
    assert.deepEqual(Object.keys(comps), ['db', 'disk', 'ingest', 'reconciler', 'snapshots', 'drift', 'fn']);   // M10 fn last
    for (const s of stores) {
      const target = s.sessions.find((x) => x.rel !== null && x.name !== 'truncated-tail')!;
      const before = count(db, s.app, target.id);
      const t0 = Date.now();
      s.append(target.id, '{{canary:3}} written with no hook');
      await waitFor(() => count(db, s.app, target.id) === before + 1, 2 * intervalMs + 1000, `${s.app} append`);
      assert.ok(Date.now() - t0 <= 2 * intervalMs + 1000);
    }
    const all = JSON.stringify(db.prepare('SELECT * FROM records').all());
    assert.deepEqual(findCanaries(all, 4701), [], 'no content stored');
    assert.equal(monitor!.component.status().signals, 0);
    assert.ok(!existsSync(join(home, 'cache')), 'the daemon never copies a Codex state DB');
    // M10 Task 9: drift.check is wrapped (agent-read, session in the caller project); the default PeerInfo reader gives
    // unknown-agent (no project) → not-found. The direct component answer stays covered by drift.test.ts.
    await assert.rejects(rpcCall(d.paths.socket, 'drift.check', { app: 'claude', sessionId: 'none' }), (e: Error & { code?: string }) => e.code === 'not-found');
    db.close();
  } finally { await d.stop(); }
});

test('acceptance (AIHUB_M4_REALTIME=1): default 30 s interval, a no-hook session per app ingested ≤ 60 s', { skip: process.env.AIHUB_M4_REALTIME !== '1' }, async () => {
  const stores = APPS.map((a) => buildStore(a, 4702));
  const home = tempHome();
  const d = await startDaemon({ home, peerReader: fakeReader, components: adapterComponents({ claude: stores[0].root, codex: stores[1].root, cursor: stores[2].root }) });
  try {
    const db = openDb(join(home, 'db', 'aihub.sqlite'));
    await waitFor(() => APPS.every((a) => count(db, a) > 0), 10_000, 'first ingest');
    const t0 = Date.now();
    const targets = stores.map((s) => {
      const target = s.sessions.find((x) => x.rel !== null && x.name !== 'truncated-tail')!;
      const before = count(db, s.app, target.id);
      s.append(target.id, 'written with no hook');
      return { s, target, before };
    });
    await waitFor(() => targets.every(({ s, target, before }) => count(db, s.app, target.id) === before + 1), 60_000, 'all three within 60 s');
    const took = Date.now() - t0;
    process.stdout.write(`# M4.7 realtime: all three apps ingested ${took} ms after the write\n`);
    assert.ok(took <= 60_000);
    db.close();
  } finally { await d.stop(); }
});
