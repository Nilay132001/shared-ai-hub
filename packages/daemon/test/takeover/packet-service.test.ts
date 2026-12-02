// packages/daemon/test/takeover/packet-service.test.ts — Task 9.4: one packet rebuild, audited before the write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { refreshPacket, type PacketPorts } from '../../src/takeover/packet-service.ts';
import { readPacket, renderLikeHook } from '../../src/takeover/packet-builder.ts';
import { packetFile } from '../../../core/src/paths.ts';
import type { WorkItemState } from '../../../core/src/types.ts';
import { fakePorts, HEAD, W, world, type FakeWorld } from './fake-ports.ts';

const builds: [number, number][] = [];
function packetPorts(wd: FakeWorld, over: Partial<PacketPorts<{ state: WorkItemState }>> = {}): PacketPorts<{ state: WorkItemState }> {
  const t = fakePorts(wd);
  return { now: t.now, project: t.project, resolveTask: t.resolveTask, freshnessInputs: t.freshnessInputs, recoveryInput: t.recoveryInput,
    audit: t.audit, head: async () => HEAD,
    packetModel: async (w, task, recovery, freshness) => {
      // Shareable-only: an item is 'content' only if every provider (claude, codex) may see it without a release.
      const m = await t.briefingModel(w, task, recovery, freshness, { app: 'claude', sessionId: null, surface: 'auto' });
      const everyone = (ref: string) => wd.items.find((i) => `item:${i.id}` === ref)?.visibleTo === 'all';
      return { ...m, items: m.items.map((e) => ({ ...e, access: everyone(e.ref) ? 'content' as const : 'none' as const })) };
    },
    packetFile: (w) => packetFile(wd.paths, w.worktreeId), maxBytes: () => 16_384,
    seqBefore: () => 42, recordBuild: (_w, seq, at) => { builds.push([seq, at]); }, ...over };
}

test('a rebuild writes the M2 packet, audited as build_packet before the write, with shareable items only', async () => {
  const wd = world({ items: [{ id: 'a', title: 'shared item', state: 'done', visibleTo: 'all' },
    { id: 'b', title: 'released only to claude', state: 'done', visibleTo: ['claude'] }] });
  const out = await refreshPacket(packetPorts(wd), W);
  assert.equal(out.kind, 'written');
  const got = readPacket(packetFile(wd.paths, W.worktreeId), W.worktreeId);
  assert.equal(got.kind, 'ok');
  if (got.kind !== 'ok') return;
  assert.equal(got.packet.commit, HEAD);
  assert.match(got.packet.summary, /shared item/);
  assert.doesNotMatch(got.packet.summary, /released only to claude/);
  assert.ok(Buffer.byteLength(renderLikeHook(got.packet)) <= 16_384);
  assert.equal(wd.audits.length, 1);
  assert.deepEqual([wd.audits[0].operation, wd.audits[0].caller], ['build_packet', 'hub']);
  assert.ok(wd.audits[0].items.every((i) => i.decision === 'content' && i.ref !== 'item:b'));
  assert.deepEqual(builds.at(-1), [42, wd.now]);                    // the build records the seq it read FIRST (review I2)
});

test('no audit record → no packet written; no HEAD (empty repo) → skipped', async () => {
  const wd = world({ auditOk: false });
  assert.deepEqual(await refreshPacket(packetPorts(wd), W), { kind: 'skipped', why: 'audit-failed' });
  assert.equal(existsSync(packetFile(wd.paths, W.worktreeId)), false);
  assert.deepEqual(await refreshPacket(packetPorts(world(), { head: async () => null }), W), { kind: 'skipped', why: 'no-head' });
});

test('a packet built while state is not fresh says so in its summary', async () => {
  const wd = world();
  const p = packetPorts(wd);
  const base = p.freshnessInputs;
  p.freshnessInputs = async (w, t, c) => { const f = await base(w, t, c); f.observed.head = { ok: true, value: 'e'.repeat(40) }; return f; };
  const out = await refreshPacket(p, W);
  assert.equal(out.kind === 'written' && out.status, 'changed');
  const got = readPacket(packetFile(wd.paths, W.worktreeId), W.worktreeId);
  assert.ok(got.kind === 'ok' && /Freshness: changed/.test(got.packet.summary));
});
