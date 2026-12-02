// packages/daemon/test/attribution/daemon-wiring.test.ts — M7 Task 7.5 Step 7: the fswatch component inside aihubd
// (in process, with the scripted fake helper). It is opt-in: without `fswatch` options there is no component.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { daemonPaths } from '../../src/daemon-paths.ts';
import { startDaemon } from '../../src/daemon.ts';
import { hubComponents } from '../../src/services.ts';
import { tempHome, waitForPing } from '../helpers.ts';

const FAKE = new URL('../fswatch/fake-helper.ts', import.meta.url).pathname;
const fakeReader = () => ({ uid: process.getuid!(), gid: process.getgid!(), groups: [process.getgid!()], pid: process.pid, pidversion: 1,
  auditToken: [0, process.getuid!(), process.getgid!(), 0, 0, process.pid, 0, 1], identity: `${process.pid}@v1` });
const freeSpace = () => ({ freeBytes: 500 * 2 ** 30, totalBytes: 1000 * 2 ** 30 });
const base = { freeSpace, ingestIntervalMs: 60_000, reconcileIntervalMs: 60_000 };

test('7.5: aihubd with the fswatch option reports components.fswatch {state, counters}; without it there is none', async () => {
  const home = tempHome();
  const fswatch = { spawn: () => spawn(process.execPath, [FAKE], { env: { ...process.env, SCENARIO: 'echo' }, stdio: ['pipe', 'pipe', 'inherit'] as const }) };
  const d = await startDaemon({ home, peerReader: fakeReader, components: hubComponents({ ...base, fswatch }) });
  try {
    await waitForPing(daemonPaths(home).socket);
    let st: { state: string; counters: Record<string, number> } | undefined;
    for (let i = 0; i < 100; i++) {
      st = (d.status() as { components: Record<string, typeof st> }).components.fswatch;
      if (st?.state === 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(st?.state, 'running');
    assert.equal(typeof st?.counters.restarts, 'number');
    assert.equal(typeof st?.counters.batches, 'number');
  } finally { await d.stop(); }
  const home2 = tempHome();
  const d2 = await startDaemon({ home: home2, peerReader: fakeReader, components: hubComponents(base) });
  try {
    await waitForPing(daemonPaths(home2).socket);
    assert.equal((d2.status() as { components: Record<string, unknown> }).components.fswatch, undefined);
  } finally { await d2.stop(); }
});
