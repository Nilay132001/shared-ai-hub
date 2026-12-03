// daemon-wiring.test.ts — the M11 `worktree` component is opt-in: present (no socket methods) only when
// hubComponents gets `worktree`; aihubd's main.ts does not pass it. Temp hub homes only.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { daemonPaths } from '../../src/daemon-paths.ts';
import { startDaemon } from '../../src/daemon.ts';
import { hubComponents } from '../../src/services.ts';
import { tempHome, waitForPing } from '../helpers.ts';

const fakeReader = () => ({ uid: process.getuid!(), gid: process.getgid!(), groups: [process.getgid!()], pid: process.pid, pidversion: 1,
  auditToken: [0, process.getuid!(), process.getgid!(), 0, 0, process.pid, 0, 1], identity: `${process.pid}@v1` });
const freeSpace = () => ({ freeBytes: 500 * 2 ** 30, totalBytes: 1000 * 2 ** 30 });
const base = { freeSpace, ingestIntervalMs: 60_000, reconcileIntervalMs: 60_000, snapshots: false };

test('worktree component: opt-in (with takeover), reported in status, off by default', async () => {
  for (const on of [true, false]) {
    const home = tempHome();
    const d = await startDaemon({ home, peerReader: fakeReader,
      components: hubComponents(on ? { ...base, takeover: { pollMs: 60_000 }, worktree: { pollMs: 60_000 } } : base) });
    try {
      await waitForPing(daemonPaths(home).socket);
      const st = d.status() as { components: Record<string, { polls?: number } | undefined> };
      assert.equal(st.components.worktree !== undefined, on);
    } finally { await d.stop(); }
  }
});

test('review I3: worktree without the takeover component (no heartbeats) is refused at start', async () => {
  await assert.rejects(startDaemon({ home: tempHome(), peerReader: fakeReader, components: hubComponents({ ...base, worktree: { pollMs: 60_000 } }) }),
    /worktree component needs the takeover component/);
});
