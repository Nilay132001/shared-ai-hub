// packages/daemon/src/takeover/packet-builder.ts — Task 9.4: keeps `packets/<worktreeId>.json` (format owned by M2,
// m2-formats.md §4) current. Shareable-only (contracts/m9-takeover.md §3): an entry goes into the one per-worktree packet
// only when the caller's filter (M5 decideAccess for EVERY app in the project's providers, surface 'packet', reason
// open/internal project) says so. The RENDERED hook context (M2 Packet.render: header + summary + ref lines) fits
// policy.packetMaxBytes, so the hook never has to truncate; the file is ≤ 65 536 bytes.
import type { AccessLevel, App } from '../../../core/src/types.ts';
import type { Result } from '../../../core/src/contracts/takeover.ts';
import { atomicWriteFile, readRegularFile } from './atomic.ts';
import { bytes, composeBriefing, cutUtf8, type BriefingModel, type Entry } from './briefing.ts';

export interface PacketRef { id: string; title: string }
export interface PacketV1 { v: 1; worktree: string; worktreeId: string; verifiedAt: number; commit: string; summary: string;
  refs: PacketRef[] }
export const PACKET_FILE_CAP = 65_536;
export const PACKET_KEYS = ['v', 'worktree', 'worktreeId', 'verifiedAt', 'commit', 'summary', 'refs'] as const;
const REF_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Byte-exact TS mirror of the M2 hook's iso() and header (swift Packet.render, allowed case). */
export function hookIso(ms: number): string { return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z'); }
export function hookHeader(p: Pick<PacketV1, 'verifiedAt' | 'commit'>): string {
  return `AI Hub Take Over packet, verified ${hookIso(p.verifiedAt)} at commit ${p.commit}. `
    + 'Call takeover_task (or run `aihub takeover`) before editing.\n\n';
}
export const REFS_HEADING = '\n\nDetails on demand (takeover_task with the ref, or `aihub show <ref>`):';
export function renderLikeHook(p: PacketV1): string {
  let full = hookHeader(p) + p.summary;
  if (p.refs.length > 0) { full += REFS_HEADING; for (const r of p.refs) full += `\n- ${r.id}: ${r.title}`; }
  return full;
}

export interface PacketBuildInput {
  worktree: string; worktreeId: string; now: number; head: string;   // 40-hex HEAD at build time
  project: { access: AccessLevel; known: boolean; providers: App[] };
  model: BriefingModel;                                               // entries with access computed for the packet
  maxBytes: number;                                                   // policy.packetMaxBytes (1 024 … 65 536)
}

/** Packets carry only entries every provider may see with no release; anything else is dropped, not withheld-noted. */
function shareable(e: Entry): Entry | null { return e.access === 'content' ? e : null; }
const keep = (es: Entry[]) => es.map(shareable).filter((e): e is Entry => e !== null);

export function buildPacket(i: PacketBuildInput): Result<{ packet: PacketV1; rendered: number; omittedRefs: number }, 'invalid-input'> {
  if (i.maxBytes < 1024 || i.maxBytes > 65_536) return { ok: false, error: 'invalid-input', detail: 'maxBytes out of range' };
  if (!/^[0-9a-f]{40}$/.test(i.head)) return { ok: false, error: 'invalid-input', detail: 'head must be a 40-hex commit' };
  const base: PacketV1 = { v: 1, worktree: i.worktree, worktreeId: i.worktreeId, verifiedAt: i.now, commit: i.head, summary: '', refs: [] };
  if (i.project.access === 'restricted' || !i.project.known || i.project.providers.length === 0) {
    return { ok: true, value: { packet: base, rendered: bytes(renderLikeHook(base)), omittedRefs: 0 } };
  }
  const m = i.model;
  const model: BriefingModel = { ...m, health: null, lease: null, isolation: null,
    request: m.request && shareable(m.request), plan: keep(m.plan), items: keep(m.items), decisions: keep(m.decisions),
    changes: keep(m.changes), tests: m.tests && shareable(m.tests), questions: keep(m.questions), sources: keep(m.sources) };
  const header = bytes(hookHeader(base));
  const refBudget = Math.min(4096, Math.floor((i.maxBytes - header) / 4));      // room kept for ref titles
  const composed = composeBriefing(model, { maxBytes: i.maxBytes - header - refBudget, status: 'packet' });
  const packet: PacketV1 = { ...base, summary: composed.text };
  let omitted = 0;
  for (const e of composed.overflow) {
    if (!REF_ID.test(e.ref)) { omitted++; continue; }
    const ref = { id: e.ref, title: cutUtf8(e.text.replace(/\s*\n\s*/g, ' '), 120) };
    const trial = { ...packet, refs: [...packet.refs, ref] };
    if (bytes(renderLikeHook(trial)) <= i.maxBytes && bytes(JSON.stringify(trial)) <= PACKET_FILE_CAP) packet.refs.push(ref);
    else omitted++;
  }
  const rendered = bytes(renderLikeHook(packet));
  if (rendered > i.maxBytes || bytes(JSON.stringify(packet)) > PACKET_FILE_CAP) throw new Error('packet budget invariant violated');
  return { ok: true, value: { packet, rendered, omittedRefs: omitted } };
}

export function serializePacket(p: PacketV1): string {
  return JSON.stringify({ v: 1, worktree: p.worktree, worktreeId: p.worktreeId, verifiedAt: p.verifiedAt, commit: p.commit,
    summary: p.summary, refs: p.refs.map((r) => ({ id: r.id, title: r.title })) });
}

export function parsePacket(text: string, worktreeId: string): PacketV1 | null {
  if (bytes(text) > PACKET_FILE_CAP) return null;
  let x: unknown;
  try { x = JSON.parse(text); } catch { return null; }
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  if (Object.keys(o).length !== PACKET_KEYS.length || !PACKET_KEYS.every((k) => k in o)) return null;
  if (o.v !== 1 || typeof o.worktree !== 'string' || o.worktreeId !== worktreeId || !Number.isSafeInteger(o.verifiedAt)
    || typeof o.commit !== 'string' || typeof o.summary !== 'string' || !Array.isArray(o.refs)) return null;
  for (const r of o.refs) {
    if (typeof r !== 'object' || r === null || typeof (r as PacketRef).id !== 'string' || typeof (r as PacketRef).title !== 'string') return null;
  }
  return o as unknown as PacketV1;
}

export function writePacket(file: string, p: PacketV1): Result<{ path: string; bytes: number }, 'io-error' | 'too-large'> {
  const text = serializePacket(p);
  if (bytes(text) > PACKET_FILE_CAP) return { ok: false, error: 'too-large', detail: `${bytes(text)} bytes` };
  try { atomicWriteFile(file, text); return { ok: true, value: { path: file, bytes: bytes(text) } }; } catch (e) {
    return { ok: false, error: 'io-error', detail: `packet write failed (${(e as NodeJS.ErrnoException).code ?? 'error'})` };
  }
}

export function readPacket(file: string, worktreeId: string): { kind: 'missing' } | { kind: 'invalid'; why: string } | { kind: 'ok'; packet: PacketV1 } {
  const r = readRegularFile(file, PACKET_FILE_CAP);
  if (r.kind === 'missing') return r;
  if (r.kind === 'error') return { kind: 'invalid', why: r.why };
  const p = parsePacket(r.text, worktreeId);
  return p === null ? { kind: 'invalid', why: 'not a valid packet v1 for this worktree' } : { kind: 'ok', packet: p };
}

// ---- scheduling: rebuild ≤ 5 s after an ingested event that touches the worktree --------------------------------
export interface Clock { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void }
export const realClock: Clock = { now: Date.now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
export interface SchedulerOptions { debounceMs: number; maxWaitMs: number; clock: Clock;
  build(worktreeId: string): Promise<void> }
export const DEFAULT_DEBOUNCE_MS = 1_000;
export const DEFAULT_MAX_WAIT_MS = 4_000;

/** Debounced per-worktree rebuilds: one build per quiet `debounceMs`, never later than `maxWaitMs` after the first
 *  pending event; builds of one worktree never overlap (an event during a build schedules one more). */
export class PacketScheduler {
  private pending = new Map<string, { first: number; timer: unknown }>();
  private running = new Map<string, Promise<void>>();
  private again = new Map<string, number>();          // worktree → `first` of the events waiting for the next build
  private o: SchedulerOptions;
  constructor(o: SchedulerOptions) { this.o = o; }
  /** `firstAt` keeps the original event time across a rerun (review I8): an event that waited for a running build is
   *  rebuilt as soon as that build ends if its max wait has passed, so lag ≤ maxWaitMs + one build + one build. */
  touch(worktreeId: string, firstAt?: number): void {
    const now = this.o.clock.now();
    const p = this.pending.get(worktreeId);
    if (p) this.o.clock.clearTimeout(p.timer);
    const first = Math.min(p?.first ?? now, firstAt ?? now);
    const delay = Math.max(0, Math.min(this.o.debounceMs, first + this.o.maxWaitMs - now));
    const timer = this.o.clock.setTimeout(() => this.fire(worktreeId), delay);
    this.pending.set(worktreeId, { first, timer });
  }
  private fire(worktreeId: string): void {
    const p = this.pending.get(worktreeId);
    this.pending.delete(worktreeId);
    if (this.running.has(worktreeId)) {
      const first = p?.first ?? this.o.clock.now();
      this.again.set(worktreeId, Math.min(this.again.get(worktreeId) ?? first, first));
      return;
    }
    const run = this.o.build(worktreeId).catch(() => {}).finally(() => {
      this.running.delete(worktreeId);
      const first = this.again.get(worktreeId);
      if (first !== undefined) { this.again.delete(worktreeId); this.touch(worktreeId, first); }
    });
    this.running.set(worktreeId, run);
  }
  async idle(): Promise<void> { while (this.running.size > 0) await Promise.all([...this.running.values()]); }
  stop(): void { for (const p of this.pending.values()) this.o.clock.clearTimeout(p.timer); this.pending.clear(); }
}
