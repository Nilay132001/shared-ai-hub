// packages/daemon/test/takeover/fake-ports.ts — TEST FAKES for TakeoverPorts (stand-ins for M3/M4/M5/M6/M7/M8/M10;
// the real adapters are ports-live.ts, Task 9.10). Real file I/O for the M2 lease/verified files in a temp hub home;
// the worktree is a real temp dir so M9's cwd-inside-worktree check (contract §4a) runs for real.
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { App, WorkItemState } from '../../../core/src/types.ts';
import type { CallerIdentityInput } from '../../../core/src/contracts/takeover.ts';
import { hubPaths, leaseFile, verifiedFile, type HubPaths } from '../../../core/src/paths.ts';
import { sessionKey } from '../../../core/src/ids.ts';
import type { HealthInputs } from '../../src/takeover/health.ts';
import type { AuditRequest, HandoffRow, TakeoverPorts, TaskLookup } from '../../src/takeover/ports.ts';
import type { Entry, BriefingModel } from '../../src/takeover/briefing.ts';
import type { LedgerWorkItemView, SessionInput } from '../../src/takeover/recovery.ts';
import type { FreshnessBaseline, FreshnessObserved } from '../../src/takeover/freshness.ts';

export const NOW = 1_700_000_100_000;
export const HEAD = '0123456789abcdef0123456789abcdef01234567';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m9-wt-')));
mkdirSync(join(root, '.git'));
mkdirSync(join(root, 'src'));
export const W = { worktree: root, worktreeId: '9'.repeat(64) };
export const PROJECT = '/Users/fake/dev/lab-project';            // the M5 project root of W (fake)
/** A proven agent whose own process runs inside W, in W's project (M10 v3 derived identity, fake). */
export const agentIdentity = (cwd = join(W.worktree, 'src')): CallerIdentityInput => ({ kind: 'agent', proven: true, cwd, projectRoot: PROJECT });
export const userIdentity = (): CallerIdentityInput => ({ kind: 'user', proven: true, cwd: W.worktree, projectRoot: PROJECT });

export interface FakeItem { id: string; title: string; state: WorkItemState; refs?: string[]; resolution?: { kind: 'resolved' | 'deferred'; at: number } | null;
  /** which calling apps may see this item's content: 'all', a list (release), or 'none' (tainted) */ visibleTo: 'all' | App[] | 'none' }
export interface FakeWorld {
  paths: HubPaths;
  health: (caller: { app: App; sessionId: string | null }) => HealthInputs;
  task: TaskLookup;
  items: FakeItem[];
  sessions: SessionInput[];
  /** Non-ended sessions per app with a recent hook event in W (M3 events; the C2 trust check). */
  recent: Partial<Record<App, string[]>>;
  freshness?: (o: FreshnessObserved) => void;
  request: string;
  pin: { ok: true; id: string } | { ok: false; error: string };
  auditOk: boolean;
  audits: AuditRequest[];
  handoffs: HandoffRow[];
  mirrored: number;
  editGate: boolean;
  isolation: 'not-restricted' | 'isolated' | 'hooks-only (not isolated)';
  now: number;
}

export function healthyHealth(app: App, sessionId: string | null): HealthInputs {
  return { app, worktreeId: W.worktreeId, sessionId,
    hooks: { ok: true, value: { sessionEvents: 2, lastSessionEventAt: NOW - 100, lastAppEventInWorktreeAt: NOW - 100, sessionEventsInWorktree: 2 } },
    socket: { ok: true, value: { pong: true } }, mcp: { available: false },
    packet: { ok: true, value: { kind: 'ok', verifiedAt: NOW - 1_000, commit: HEAD } }, priorContext: { ok: true, value: true },
    pendingSince: { ok: true, value: null }, head: { ok: true, value: HEAD }, freshness: null,
    isolation: { ok: true, value: 'not-restricted' } };
}

export function world(over: Partial<FakeWorld> = {}): FakeWorld {
  return { paths: hubPaths(mkdtempSync(join(tmpdir(), 'aihub-m9-'))), health: (c) => healthyHealth(c.app, c.sessionId),
    task: { kind: 'resolved', task: { id: 'T1', title: 'Retry logic for the fetcher', ticket: 'LAB-12' } },
    items: [{ id: 'i1', title: 'retry helper written', state: 'done', visibleTo: 'all' }],
    sessions: [], recent: { claude: ['s-1'], codex: ['s-9'], cursor: ['c-1'] },
    request: 'Add retry with exponential backoff to the fetcher', pin: { ok: true, id: '01J0000000000000000000PIN0' },
    auditOk: true, audits: [], handoffs: [], mirrored: 0, editGate: false, isolation: 'not-restricted', now: NOW, ...over };
}

const access = (it: FakeItem, app: App): Entry['access'] =>
  it.visibleTo === 'all' ? 'content' : it.visibleTo === 'none' ? 'none' : it.visibleTo.includes(app) ? 'content' : 'metadata';

export function fakePorts(wd: FakeWorld): TakeoverPorts<{ state: WorkItemState }> {
  let n = 0;
  return {
    now: () => wd.now,
    newId: () => `01J00000000000000000000${String(++n).padStart(3, '0')}`,
    resolveWorktree: (p) => (p === W.worktree ? W : null),
    project: () => ({ access: 'internal', known: true, providers: ['claude', 'codex'], root: PROJECT }),
    recentSessions: (_w, app) => wd.recent[app] ?? [],
    healthInputs: async (_w, c) => wd.health(c),
    resolveTask: async () => wd.task,
    freshnessInputs: async (_w, _t, caller) => {
      const baseline: FreshnessBaseline = { head: HEAD, branch: 'feature/lab-1', snapshot: '01J0000000000000000000SNAP', ledgerAt: NOW - 5_000,
        callerVerifiedAt: null, lease: null };
      const observed: FreshnessObserved = { caller, head: { ok: true, value: HEAD }, branch: { ok: true, value: 'feature/lab-1' }, dirty: false,
        headDescendsFromBaseline: true, treeVsSnapshot: { ok: true, value: [] }, filesSinceLedger: { ok: true, value: [] },
        newRecords: { ok: true, value: [] }, lease: { ok: true, value: null }, leaseIdleMs: 900_000 };
      wd.freshness?.(observed);
      return { baseline, observed };
    },
    recoveryInput: async (_w, task) => ({
      task: task?.id ?? null, now: wd.now, sessions: wd.sessions, editMismatches: [],
      items: wd.items.map((it): LedgerWorkItemView<{ state: WorkItemState }> => ({ id: it.id, title: it.title, provenance: 'recorded',
        evidence: { state: it.state }, sourceRefs: it.refs ?? [], verifiedAgainst: { commit: HEAD, at: NOW - 2_000 }, resolution: it.resolution ?? null })),
      classify: (e) => ({ state: e.state, because: ['stub'] }),      // STUB of M8 classifyWorkItem
    }),
    // STUB of the live briefing model: per-caller access mirrors M5 for agent/user, shareable-only for unknown.
    briefingModel: async (w, task, recovery, freshness, caller): Promise<BriefingModel> => ({
      worktree: w.worktree, branch: 'feature/lab-1', head: HEAD, task, health: null, freshness,
      request: { ref: 'item:req', text: wd.request, provenance: 'recorded', verified: { commit: HEAD, at: NOW - 3_000 }, access: 'content' },
      plan: [], decisions: [], changes: [], tests: null, questions: [], sources: [], lease: null, isolation: null,
      items: recovery.items.map((ri) => {
        const it = wd.items.find((x) => x.id === ri.item);
        return { ref: `item:${ri.item}`, text: ri.title, provenance: ri.provenance, state: ri.state, verified: ri.verifiedAgainst,
          access: it ? (caller.trust === 'agent' || caller.trust === 'user' ? access(it, caller.app) : it.visibleTo === 'all' ? 'content' : 'metadata') : 'content', withheldBecause: 'provider-not-allowed' };
      }),
    }),
    leaseFile: (w) => leaseFile(wd.paths, w.worktreeId),
    verifiedFile: (app, s) => verifiedFile(wd.paths, sessionKey(app, s)),
    mirrorLease: () => { wd.mirrored++; },
    pinSnapshot: async () => wd.pin,
    isolation: () => wd.isolation,
    editGateEnforced: () => wd.editGate,
    audit: (a) => { if (!wd.auditOk) return { ok: false, error: 'io-error' }; wd.audits.push(a); return { ok: true, id: `01J0000000000000000000AUD${wd.audits.length}` }; },
    logHandoff: (r) => { wd.handoffs.push(r); },
    config: { leaseIdleMs: 900_000, leaseTtlMs: 3_600_000, maxBytes: 16_384, snapshotDeadlineMs: 1_500 },
  };
}
