// packages/daemon/test/spool-fixtures.ts — synthetic spool lines in the M2 spool record v1 shape, and a deterministic
// stub adapter for the crash harness (fake data only).
import { encodeFrame } from '../../core/src/frame.ts';
import { eventId } from '../../core/src/ids.ts';
import type { App } from '../../core/src/types.ts';
import { StubAdapter } from '../src/adapter.ts';

export interface FakeEvent { app?: App; sessionId?: string; event?: string; seq: number; at?: number; cwd?: string }

export function spoolRecord(e: FakeEvent): Record<string, unknown> {
  const app = e.app ?? 'claude';
  const sessionId = e.sessionId ?? 'fake-session-1';
  const event = e.event ?? 'PreToolUse';
  return {
    v: 1, id: eventId(app, sessionId, event, { recordId: `ulid:fake-${e.seq}` }), at: e.at ?? 1_700_000_000_000 + e.seq,
    app, session: { app, sessionId, transcriptPath: null }, event, worktree: null, cwd: e.cwd ?? '/Users/fake/dev/lab-repo',
    tool: event === 'PreToolUse' ? 'Edit' : null, shape: ['tool_name:string'], decision: 'allow', reason: null, paths: [],
    clone: null, flags: [], hook: { pid: 4242, durMs: 3 },
  };
}

export const spoolLine = (e: FakeEvent): string => encodeFrame(spoolRecord(e));
export const idOf = (e: FakeEvent): string => spoolRecord(e).id as string;

/** Deterministic stub adapter for the reconcile crash workload: `sessions` × `records` synthetic records. */
export function seedCrashStub(storeRoot: string, sessions = 50, records = 2000): StubAdapter {
  const stub = new StubAdapter('claude', storeRoot);
  for (let s = 0; s < sessions; s++) {
    stub.addSession(`fake-crash-${s}`, { cwd: '/Users/fake/dev/lab-repo' });
    for (let r = 1; r <= records; r++) stub.addRecord(`fake-crash-${s}`, { recordId: `r${r}`, at: 1_700_000_000_000 + r, kind: 'user', text: null });
  }
  return stub;
}
