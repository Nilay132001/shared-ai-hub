// packages/daemon/src/takeover/health.ts — Task 9.9: Connection Health Check, run first by every takeover
// (contracts/m9-takeover.md §4). Five checks, always in the same order; any failed REQUIRED check → `degraded`.
// Probes are gathered by `gatherHealth` (async, every throw becomes `probe-error`); `evaluateHealth` is pure.
import type { App } from '../../../core/src/types.ts';
import type {
  FreshnessResultV1, HealthCheck, HealthCheckId, HealthFailReason, HealthReportV1, IsolationLabel,
} from '../../../core/src/contracts/takeover.ts';

export const HEALTH_DEFAULTS = Object.freeze({ hookFreshMs: 600_000, packetLagMs: 5_000 });

export type Got<T> = { ok: true; value: T } | { ok: false; error: string };
export interface HookEvidence { sessionEvents: number; lastSessionEventAt: number | null; lastAppEventInWorktreeAt: number | null;
  sessionEventsInWorktree?: number }   // hook events of THIS session in THIS worktree: proof the caller works here
export type PacketState = { kind: 'missing' } | { kind: 'invalid'; why: string } | { kind: 'ok'; verifiedAt: number; commit: string };
export interface HealthInputs {
  app: App; worktreeId: string; sessionId: string | null;
  hooks: Got<HookEvidence>;                                  // M3 `events` for this session / app+worktree
  socket: Got<{ pong: boolean }>;                            // ping over run/aihubd.sock
  mcp: { available: false } | { available: true; ping: Got<boolean> };   // M10 provides the aihub-mcp ping
  packet: Got<PacketState>;
  priorContext: Got<boolean>;                                // any ledger/packet state for this worktree before now
  /** Ingest time (M3 `events.ingested_at`) of the OLDEST event of the worktree whose `seq` is newer than the seq the
   *  packet was built from (M9 `packet_builds`), or null when the packet includes everything ingested (review I2). */
  pendingSince: Got<number | null>;
  spoolBacklog?: boolean;                                    // M3 status ingest.backlog (evidence only, best effort)
  head: Got<string | null>;
  freshness: FreshnessResultV1 | null;                       // live result (takeover) or null (health_check alone)
  isolation: Got<IsolationLabel>;                            // M5 isolationLabel
  options?: { hookFreshMs?: number; packetLagMs?: number };
}

const ok = (id: HealthCheckId, evidence: string, required = true): HealthCheck => ({ id, required, status: 'ok', evidence, reason: null });
const failed = (id: HealthCheckId, reason: HealthFailReason, evidence: string, required = true): HealthCheck =>
  ({ id, required, status: 'failed', evidence, reason });

function hookCheck(i: HealthInputs, now: number, freshMs: number): HealthCheck {
  const id = 'hook-availability';
  if (i.app === 'cursor') return failed(id, 'cursor-blocked', 'Cursor hooks write no spool events until the Cursor M0 main phase runs (BLOCKED)');
  if (!i.hooks.ok) return failed(id, 'probe-error', `hook evidence unavailable: ${i.hooks.error}`);
  const h = i.hooks.value;
  if (i.sessionId !== null && h.sessionEvents > 0) {
    // Review M1: an old event does not prove the hooks still run (Codex trust is bound to the hook's hash).
    if (h.lastSessionEventAt !== null && now - h.lastSessionEventAt <= freshMs) {
      return ok(id, `${h.sessionEvents} hook event(s) from this ${i.app} session, last at ${h.lastSessionEventAt}`);
    }
    return failed(id, 'hook-event-stale', `last hook event of this ${i.app} session at ${h.lastSessionEventAt}, older than ${freshMs} ms`);
  }
  if (i.sessionId === null && h.lastAppEventInWorktreeAt !== null) {
    if (now - h.lastAppEventInWorktreeAt <= freshMs) return ok(id, `${i.app} hook heartbeat in this worktree at ${h.lastAppEventInWorktreeAt}`);
    return failed(id, 'hook-event-stale', `last ${i.app} hook event in this worktree at ${h.lastAppEventInWorktreeAt}, older than ${freshMs} ms`);
  }
  if (i.app === 'codex') {
    return failed(id, 'codex-hooks-untrusted-or-missing', 'no hook event from this Codex session: hooks are missing or not trusted '
      + '(Codex skips untrusted hooks silently); review them in Codex with /hooks - no bypass is used');
  }
  return failed(id, 'no-hook-event', `no hook event from this ${i.app} session${i.sessionId === null ? ' (no session id given)' : ''}`);
}

function socketCheck(i: HealthInputs): HealthCheck {
  if (!i.socket.ok) return failed('daemon-socket', 'socket-down', `daemon socket did not answer: ${i.socket.error}`);
  if (i.socket.value.pong !== true) return failed('daemon-socket', 'socket-unexpected-reply', 'daemon socket replied without pong');
  return ok('daemon-socket', 'daemon socket answered ping');
}

function mcpCheck(i: HealthInputs): HealthCheck {
  if (!i.mcp.available) return { id: 'mcp-connectivity', required: true, status: 'not-applicable', evidence: 'cli-fallback: daemon-socket (MCP server arrives in M10)', reason: null };
  const p = i.mcp.ping;
  if (p.ok && p.value === true) return ok('mcp-connectivity', `aihub-mcp ping ok for ${i.app}`);
  return failed('mcp-connectivity', 'mcp-ping-failed', `aihub-mcp ping failed for ${i.app}${p.ok ? '' : `: ${p.error}`}`);
}

function freshnessCheck(i: HealthInputs, lagMs: number, now: number): HealthCheck {
  const id = 'context-freshness';
  for (const g of [i.packet, i.priorContext, i.pendingSince, i.head] as Got<unknown>[]) {
    if (!g.ok) return failed(id, 'probe-error', `context probe failed: ${g.error}`);
  }
  const packet = (i.packet as { value: PacketState }).value;
  const prior = (i.priorContext as { value: boolean }).value;
  const pending = (i.pendingSince as { value: number | null }).value;
  const head = (i.head as { value: string | null }).value;
  if (packet.kind === 'missing') {
    return prior ? failed(id, 'packet-missing', 'no Take Over packet for this worktree')
      : failed(id, 'no-prior-context', 'first takeover in this worktree: there is no earlier task state to hand over');
  }
  if (packet.kind === 'invalid') return failed(id, 'packet-invalid', `packet invalid: ${packet.why}`);
  // Ingest ORDER, not event time: an event ingested after the build is missing from the packet whatever its `at`.
  if (pending !== null && now - pending > lagMs) {
    return failed(id, 'packet-behind-events', `events ingested since ${pending} are not in the packet (verified at ${packet.verifiedAt}; > ${lagMs} ms)`);
  }
  if (head === null || packet.commit.toLowerCase() !== head.toLowerCase()) {
    return failed(id, 'packet-commit-not-head', `packet commit ${packet.commit.slice(0, 12)} vs HEAD ${head === null ? '(none)' : head.slice(0, 12)}`);
  }
  if (i.freshness !== null) {
    if (i.freshness.status === 'conflicting') {
      return failed(id, 'freshness-conflicting', `live freshness conflicting: ${i.freshness.conflicts.map((c) => c.kind).join(', ')}`);
    }
    if (i.freshness.checksNotRun.length > 0) {
      return failed(id, 'freshness-incomplete', `not checked: ${i.freshness.checksNotRun.map((c) => `${c.check} (${c.reason})`).join(', ')}`);
    }
  }
  return ok(id, `packet verified at ${packet.verifiedAt} against HEAD ${head.slice(0, 12)}${i.freshness ? `; live freshness ${i.freshness.status}` : ''}`
    + `${i.spoolBacklog ? '; note: the spool has events not yet ingested (best effort)' : ''}`);
}

function isolationCheck(i: HealthInputs): HealthCheck {
  if (!i.isolation.ok) return { id: 'isolation-layers', required: false, status: 'failed', evidence: `layer status unavailable: ${i.isolation.error}`, reason: 'probe-error' };
  return { id: 'isolation-layers', required: false, status: 'ok', evidence: i.isolation.value, reason: null };
}

export function evaluateHealth(i: HealthInputs, now: number): HealthReportV1 {
  const freshMs = i.options?.hookFreshMs ?? HEALTH_DEFAULTS.hookFreshMs;
  const lagMs = i.options?.packetLagMs ?? HEALTH_DEFAULTS.packetLagMs;
  const checks = [hookCheck(i, now, freshMs), socketCheck(i), mcpCheck(i), freshnessCheck(i, lagMs, now), isolationCheck(i)];
  const failedIds = checks.filter((c) => c.required && c.status === 'failed').map((c) => c.id);
  return { v: 1, app: i.app, worktreeId: i.worktreeId, overall: failedIds.length > 0 ? 'degraded' : 'ok', checks, failed: failedIds, checkedAt: now };
}

/** Runs probe functions; any throw or rejection becomes a `Got` error, never an exception out of the health check. */
export async function got<T>(f: () => T | Promise<T>): Promise<Got<T>> {
  try { return { ok: true, value: await f() }; } catch (e) { return { ok: false, error: (e as Error).message || 'error' }; }
}
