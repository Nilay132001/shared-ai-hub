// packages/daemon/test/crash-worker.ts — child process for the kill -9 harness. Prints "ready" once the DB is open,
// then writes as fast as it can until killed (or done). Workloads:
//   ingest    spool → DB in batches of 50; prints "c <offset>" after every committed batch
//   ledger    one task + five items per transaction
//   reconcile reconciler tick over a deterministic stub adapter (50 sessions × 2000 records, batches of 50)
// (The fourth workload, a real aihubd process, is spawned by the harness directly.) M6 adds a snapshot-catalog workload.
import { join } from 'node:path';
import { openDb, tx } from '../src/db.ts';
import { MIGRATIONS } from '../src/schema.ts';
import { ingestSpool } from '../src/ingest.ts';
import { nullLogger } from '../src/log.ts';
import { createReconciler } from '../src/reconciler.ts';
import { seedCrashStub } from './spool-fixtures.ts';

const [home, workload] = process.argv.slice(2);
// The ledger workload writes v1-shaped tasks/items rows, so it runs at v1 (M8's migration 5 rebuilds `items`).
const db = openDb(join(home, 'db', 'aihub.sqlite'), workload === 'ledger' ? MIGRATIONS.slice(0, 1) : MIGRATIONS);
const stub = workload === 'reconcile' ? seedCrashStub(join(home, 'fake-store')) : null;   // seeded before "ready"
process.stdout.write('ready\n');

if (workload === 'ingest') {
  ingestSpool(db, join(home, 'spool', 'events.ndjson'), { batchLines: 50, onCommit: (o) => process.stdout.write(`c ${o}\n`) });
} else if (workload === 'ledger') {
  const task = db.prepare("INSERT INTO tasks (id, repo, worktree, branch, ticket, state, created_at, updated_at) VALUES (?, '/fake/repo', 'fake-wt', 'lab', NULL, 'active', 0, 0)");
  const item = db.prepare("INSERT INTO items (id, task_id, kind, state, provenance, source_app, source_session, source_record, verified, text, created_at, updated_at) VALUES (?, ?, 'edit', 'uncertain', 'inferred', 'claude', 'fake-s', NULL, 0, NULL, 0, 0)");
  for (let i = 0; i < 100_000; i++) {
    tx(db, () => {
      task.run(`t${i}`);
      for (let k = 0; k < 5; k++) item.run(`t${i}-i${k}`, `t${i}`);
    });
  }
} else if (workload === 'reconcile') {
  const rec = createReconciler({ db, adapters: [stub!], log: nullLogger, batchLimit: 50, maxBatchesPerSession: 1000 });
  await rec.tick();
} else {
  process.stderr.write(`unknown workload ${workload}\n`);
  process.exit(2);
}
process.stdout.write('done\n');
