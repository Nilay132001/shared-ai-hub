// packages/daemon/src/takeover/packet-service.ts — Task 9.4: one rebuild of `packets/<worktreeId>.json` (freshness →
// recovery → shareable model → build → audit 'packet-built' → atomic write). The PacketScheduler calls `refreshPacket`
// after every ingested event that touches the worktree.
import type { FreshnessResultV1, RecoveryReportV1 } from '../../../core/src/contracts/takeover.ts';
import type { BriefingModel } from './briefing.ts';
import { checkFreshness } from './freshness.ts';
import { buildPacket, writePacket } from './packet-builder.ts';
import type { AuditRequest, TakeoverPorts, TaskRef, WorktreeRef } from './ports.ts';
import { buildRecovery } from './recovery.ts';

export interface PacketPorts<E> extends Pick<TakeoverPorts<E>, 'now' | 'project' | 'resolveTask' | 'freshnessInputs' | 'recoveryInput' | 'audit'> {
  head(w: WorktreeRef): Promise<string | null>;                     // 40-hex HEAD
  /** Entries with access = 'content' only when EVERY provider may see them without a release (M5, surface 'packet'). */
  packetModel(w: WorktreeRef, task: TaskRef | null, recovery: RecoveryReportV1, freshness: FreshnessResultV1): Promise<BriefingModel>;
  packetFile(w: WorktreeRef): string;
  maxBytes(): number;                                                // policy.packetMaxBytes
  seqBefore(w: WorktreeRef): number;                                 // M3 events MAX(seq) of the worktree, read first
  recordBuild(w: WorktreeRef, seq: number, at: number): void;       // M9 packet_builds (review I2)
}

export type RefreshOutcome = { kind: 'written'; bytes: number; rendered: number; status: FreshnessResultV1['status'] }
  | { kind: 'skipped'; why: 'no-head' | 'audit-failed' | 'io-error' | 'invalid' };

export async function refreshPacket<E>(p: PacketPorts<E>, w: WorktreeRef): Promise<RefreshOutcome> {
  const seq = p.seqBefore(w);              // everything ingested up to here is input to this build
  const head = await p.head(w);
  if (head === null) return { kind: 'skipped', why: 'no-head' };
  const lookup = await p.resolveTask(w).catch(() => ({ kind: 'none' as const }));
  const task = lookup.kind === 'resolved' ? lookup.task : null;
  const now = p.now();
  const fin = await p.freshnessInputs(w, task, null);
  const freshness = checkFreshness(fin.baseline, fin.observed, now);
  const recovery = buildRecovery(await p.recoveryInput(w, task));
  const model = await p.packetModel(w, task, recovery, freshness);
  if (freshness.status !== 'fresh') {
    // The packet still gets written, but says first that its state moved since the last verified point.
    model.freshness = freshness;
  }
  const built = buildPacket({ worktree: w.worktree, worktreeId: w.worktreeId, now, head, project: p.project(w), model, maxBytes: p.maxBytes() });
  if (!built.ok) return { kind: 'skipped', why: 'invalid' };
  const items: AuditRequest['items'] = [model.request, ...model.plan, ...model.items, ...model.decisions, ...model.changes, model.tests,
    ...model.questions, ...model.sources].filter((e) => e !== null && e.access === 'content').map((e) => ({ ref: e!.ref, decision: 'content' as const }));
  const audit = p.audit({ operation: 'build_packet', caller: 'hub', worktreeId: w.worktreeId,
    items, bytes: built.value.rendered, note: null });
  if (!audit.ok) return { kind: 'skipped', why: 'audit-failed' };          // no audit record → no new packet content
  const wr = writePacket(p.packetFile(w), built.value.packet);
  if (!wr.ok) return { kind: 'skipped', why: 'io-error' };
  try { p.recordBuild(w, seq, now); } catch { /* health then reports packet-behind-events: the safe direction */ }
  return { kind: 'written', bytes: wr.value.bytes, rendered: built.value.rendered, status: freshness.status };
}
