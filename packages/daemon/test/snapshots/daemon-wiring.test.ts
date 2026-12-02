// packages/daemon/test/snapshots/daemon-wiring.test.ts — Task 6.11: the snapshots component inside aihubd (in process).
// Until M10's wrapComponentMethod exists, socket calls carry no `caller` and every snapshot handler fails closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { daemonPaths } from '../../src/daemon-paths.ts';
import { startDaemon } from '../../src/daemon.ts';
import { hubComponents } from '../../src/services.ts';
import { rpcCall, RpcCallError } from '../../src/client.ts';
import { SCHEMA_VERSION } from '../../src/schema.ts';
import { tempHome, waitForPing } from '../helpers.ts';

const code = (c: string) => (e: unknown) => e instanceof RpcCallError && e.code === c;
const fakeReader = () => ({ uid: process.getuid!(), gid: process.getgid!(), groups: [process.getgid!()], pid: process.pid, pidversion: 1,
  auditToken: [0, process.getuid!(), process.getgid!(), 0, 0, process.pid, 0, 1], identity: `${process.pid}@v1` });
const freeSpace = () => ({ freeBytes: 500 * 2 ** 30, totalBytes: 1000 * 2 ** 30 });

test('6.11: aihubd starts the snapshots component; socket methods fail closed without M10 caller; human-only absent', async () => {
  const home = tempHome();
  const d = await startDaemon({ home, peerReader: fakeReader, components: hubComponents({ freeSpace, ingestIntervalMs: 60_000, reconcileIntervalMs: 60_000 }) });
  try {
    const sock = daemonPaths(home).socket;
    await waitForPing(sock);
    const st = d.status() as { components: Record<string, unknown> };
    assert.ok(st.components.snapshots, 'snapshots component reported');
    assert.equal((st.components.db as { schemaVersion: number }).schemaVersion, SCHEMA_VERSION);
    await assert.rejects(rpcCall(sock, 'snapshots.list', {}), code('not-found'));
    await assert.rejects(rpcCall(sock, 'snapshots.report', { snapshot: 'x' }), code('not-found'));
    await assert.rejects(rpcCall(sock, 'snapshots.capture', { worktreePath: home }), code('policy-denied'));
    await assert.rejects(rpcCall(sock, 'snapshots.sync', { worktreePath: home }), code('policy-denied'));
    for (const m of ['snapshots.pin', 'snapshots.unpin', 'snapshots.restoreApply', 'snapshots.preview', 'snapshots.restore']) {
      await assert.rejects(rpcCall(sock, m, {}), code('unknown-method'), m);
    }
  } finally { await d.stop(); }
});

test('6.11: an invalid config/snapshots.json stops only the snapshot component, never the daemon', async () => {
  const home = tempHome();
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(join(home, 'config', 'snapshots.json'), '{"quotaRepoBytes": "lots"}');
  const d = await startDaemon({ home, peerReader: fakeReader, components: hubComponents({ freeSpace, ingestIntervalMs: 60_000, reconcileIntervalMs: 60_000 }) });
  try {
    await waitForPing(daemonPaths(home).socket);
    const st = d.status() as { components: Record<string, unknown> };
    assert.equal(st.components.snapshots, undefined);
    assert.ok(st.components.db);
    await assert.rejects(rpcCall(daemonPaths(home).socket, 'snapshots.list', {}), code('unknown-method'));
  } finally { await d.stop(); }
});
