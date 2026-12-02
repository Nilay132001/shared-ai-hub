// packages/daemon/test/takeover/live-fixture.ts — shared fixture for the live-ports and component tests: a real temp hub
// home and worktree root, a temp SQLite opened with M3's real `openDb` + MIGRATIONS, and STUB upstreams (M5 policy/redact/audit,
// M6, M7, M8, M4, git) shaped like their contracts. No model call, no git run, no real transcript.
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLivePorts, type LedgerView, type Upstream } from '../../src/takeover/ports-live.ts';
import { openDb } from '../../src/db.ts';
import { hubPaths } from '../../../core/src/paths.ts';
import { worktreeIdOfCanonical } from '../../../core/src/ids.ts';
import type { App, WorkItemState } from '../../../core/src/types.ts';
import type { AuditRequest } from '../../src/takeover/ports.ts';
import type { CallerIdentityInput } from '../../../core/src/contracts/takeover.ts';

// The DB is M3's real `openDb` + MIGRATIONS (M3 is merged; M9's tables are migration 6).

export const HEAD = '0123456789abcdef0123456789abcdef01234567';
export type Ev = { state: WorkItemState };

export function setup(opts: { taintedRequest?: boolean; releasedToClaude?: boolean; realTime?: boolean; unknownChange?: string; access?: 'internal' | 'restricted' } = {}) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m9-repo-')));
  mkdirSync(join(repo, '.git'));                                  // a worktree root for ids.worktreeRoot (no git run)
  const w = { worktree: repo, worktreeId: worktreeIdOfCanonical(repo) };
  const paths = hubPaths(realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m9-'))));
  const db = openDb(join(realpathSync(mkdtempSync(join(tmpdir(), 'aihub-m9-db-'))), 'aihub.sqlite'));
  let fixed = 1_700_000_000_000;
  const now = () => (opts.realTime ? Date.now() : fixed);
  let seq = 0;
  const event = (app: App, sessionId: string, name: string, at: number) => {
    seq++;
    db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'spool:events.ndjson', ?, ?)`).run(`ev${seq}`, at, app, sessionId, name, w.worktreeId,
      JSON.stringify({ decision: name === 'SessionStart' ? 'context' : 'allow', shape: [], flags: [] }), seq * 10, at);
  };
  const audits: AuditRequest[] = [];
  const seenProjects: (string | null)[] = [];
  const subj = (kind: 'prompt' | 'plan', tainted = false) => ({ app: 'claude' as const, sessionId: 's-1', kind, tainted });
  const t0 = now();
  const ledger: LedgerView<Ev> = {
    updatedAt: t0 - 10_000, openedAt: t0 - 60_000,
    request: { id: 'R1', text: 'Add retry with exponential backoff (contact user-1a2b3c@example.invalid)', provenance: 'recorded',
      subject: subj('prompt', opts.taintedRequest), verifiedAgainst: { commit: HEAD, at: t0 - 10_000 } },
    plan: [{ id: 'P1', text: 'write src/retry.ts', provenance: 'recorded', subject: subj('plan'), verifiedAgainst: null }],
    workItems: [{ id: 'I1', title: 'retry helper written', provenance: 'recorded', evidence: { state: 'probably-done' }, subject: subj('plan'),
      sourceRefs: [], filesDiffer: null, verifiedAgainst: { commit: HEAD, at: t0 - 10_000 }, resolution: null },
    { id: 'I2', title: 'released-only note', provenance: 'declared', evidence: { state: 'done' }, subject: { ...subj('plan'), sessionId: 's-rel' },
      sourceRefs: [], filesDiffer: null, verifiedAgainst: null, resolution: null }],
    decisions: [], lastTest: null, questions: [],
  };
  const up: Upstream<Ev> = {
    db, paths, now, newId: () => `01J0000000000000000000${String(++seq).padStart(4, '0')}`,
    git: { head: async () => HEAD, branch: async () => 'feature/lab-1', isAncestor: async () => true, dirty: async () => false },
    policy: { project: () => ({ access: opts.access ?? 'internal', known: true, providers: ['claude', 'codex'], root: repo }), packetMaxBytes: () => 16_384,
      leaseIdleMs: () => 900_000, editGate: () => false },
    // STUB of M5 decideAccess: tainted → metadata-only; session s-rel released to claude only (never on the packet surface).
    // STUB of M5 v3 decideAccess, in its order: cross-project (caller project ≠ subject project, null = other) → none,
    // metadata kind → metadata-only, tainted → metadata-only, release, provider; records the caller projects it saw.
    decideAccess: (caller, subjectWorktree, s) => {
      seenProjects.push(caller.projectRoot);
      if (caller.projectRoot !== subjectWorktree) return { allow: 'none', reason: 'cross-project-read-off' };
      if (s.kind === 'metadata') return { allow: 'metadata-only', reason: 'metadata' };
      if (s.tainted) return { allow: 'metadata-only', reason: 'tainted-session' };
      if (s.sessionId === 's-rel') return caller.app === 'claude' && opts.releasedToClaude && caller.surface !== 'packet'
        ? { allow: 'content', reason: 'released' } : { allow: 'metadata-only', reason: 'provider-not-allowed' };
      return { allow: 'content', reason: 'internal-project' };
    },
    redact: (t) => t.replace(/[a-z0-9-]+@example\.invalid/g, '[REDACTED:email]'),     // STUB of M5 redactForRelease
    isolation: () => 'not-restricted',
    audit: (a) => { audits.push(a); return { ok: true, id: `AUD${audits.length}` }; },
    tasks: { resolve: async () => ({ kind: 'resolved', task: { id: 'T1', title: 'Retry logic', ticket: 'LAB-12', branch: 'feature/lab-1' } }),
      ledger: async () => ledger, classify: (e) => ({ state: e.state, because: ['stub'] }), halfDoneResolutions: async () => ({}) },
    snapshots: { lastHandoff: async () => '01J000000000000000000SNAP1', changedSince: async () => [],
      capturePinned: async () => ({ ok: true, id: '01J000000000000000000PIN01' }) },
    attributions: { since: async () => (opts.unknownChange ? [{ path: opts.unknownChange, source: { kind: 'unknown' as const, app: null, sessionId: null } }] : []) },
    records: { tail: async () => null, tools: async () => ({ calls: [], results: [] }), newSince: async () => [] },
    socketPing: async () => true, mcpPing: null, lookbackMs: 86_400_000,
    sessionTainted: (_app, sessionId) => sessionId === 's-taint',
  };
  const ports = createLivePorts(up, { leaseTtlMs: 3_600_000, maxBytes: 16_384, snapshotDeadlineMs: 1_500 });
  /** M10 v3 derived identity of a proven agent running in the worktree (fake). */
  const agent = (cwd: string = repo): CallerIdentityInput => ({ kind: 'agent', proven: true, cwd, projectRoot: repo });
  return { w, paths, db, audits, ports, event, agent, seenProjects, setNow: (t: number) => { fixed = t; }, getNow: now };
}
