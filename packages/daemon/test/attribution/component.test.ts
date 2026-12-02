// packages/daemon/test/attribution/component.test.ts — review fix M3: the fswatch component's secret port fails
// closed. An unreadable policy makes every path secret: stored as `secret:<sha256>` with no hash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { createFsWatchComponent } from '../../src/attribution/component.ts';

test('M3: policy unreadable → every changed path is secret: no clear path, no hash', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m7comp-')));
  const root = join(base, 'repo');
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, 'a.txt'), 'hello');
  const W = createHash('sha256').update(root, 'utf8').digest('hex') as never;
  const db = openDb(join(base, 'aihub.sqlite'));
  const comp = createFsWatchComponent({ db, spawn: () => spawn(process.execPath, ['-e', '']), ingestStatus: () => ({ lastPassAt: 1e15, lagBytes: 0 }),
    diskMode: () => 'normal', secretPatterns: () => { throw new Error('policy unreadable'); }, snapshots: null,
    maxHashBytes: 1 << 20, now: () => 1000, log: () => {} });
  try {
    const r = await comp.processor.handleBatch(W, root, 1000, [{ path: 'a.txt', flags: ['modified', 'is-file'] }]);
    assert.equal(r.attributions.length, 1);
    const a = r.attributions[0];
    assert.match(a.path, /^secret:[0-9a-f]{64}$/);
    assert.equal(a.contentSha256, null);
    assert.equal(a.blob, null);
    assert.equal(r.absPaths[0], null);
  } finally { db.close(); rmSync(base, { recursive: true, force: true }); }
});
