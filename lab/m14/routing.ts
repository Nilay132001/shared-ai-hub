// lab/m14/routing.ts — Task 14.5 provider routing at hub level (plan 2026-12-03-m14-security.md D2).
// (a) live functions: the 14.2 matrix with `work` providers = [claude] only → codex, cursor and unknown-agent never get
//     s-work content; claude does (positive control).
// (b) releases: checked on M5 `decideAccess` with a parsed release log (pure function), and live: fn/bind.ts loads the
//     M5 release logs (`loadReleases`) on every decision, so a grant in a test approvals store is honoured by the hub.
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadProjectsConfig } from '../../packages/core/src/config.ts';
import { encodeFrame } from '../../packages/core/src/frame.ts';
import type { GateState } from '../../packages/core/src/security/gate-types.ts';
import { parseNeverIngest } from '../../packages/core/src/security/never-ingest.ts';
import { decideAccess, policyView } from '../../packages/core/src/security/policy.ts';
import type { AccessDecision, CallerApp, Surface } from '../../packages/core/src/security/policy.ts';
import type { ApprovalsStore } from '../../packages/core/src/security/approvals.ts';
import { parseReleaseLogs, RELEASES_FILE, REVOCATIONS_FILE } from '../../packages/core/src/security/release.ts';
import type { App } from '../../packages/core/src/types.ts';
import { projectsToml } from './lab-project.ts';
import type { M14Lab } from './lab-project.ts';

const ne = parseNeverIngest(JSON.stringify({ v: 1, entries: [] }));
if (!ne.ok) throw new Error('never-ingest');
const NEVER_EMPTY = ne.value;
const GATE_CLOSED_FOR_TEST = Object.freeze({ state: 'closed', why: 'no-gate' }) as GateState;   // as fn/bind.ts

export const RELEASE_ID = '01JM14RE1EASE0000000000000';
export const REVOKE_AUDIT = '01JM14AAAAT00000000000000A';

export function setWorkProviders(lab: M14Lab, providers: App[]): void {
  writeFileSync(join(lab.hub, 'config/projects.toml'), projectsToml(lab, { work: providers }), { mode: 0o600 });
}

export interface RoutingRow { caller: CallerApp; proven: boolean; surface: Surface; callerProject: 'restricted' | 'work'; released: boolean; revoked: boolean; decision: AccessDecision }

/** decideAccess for codex:s-restricted (restricted project) under a release to claude, then after a revoke. */
export function releaseRows(lab: M14Lab): RoutingRow[] {
  const view = policyView(loadProjectsConfig(join(lab.hub, 'config/projects.toml')));
  const grant = encodeFrame({ v: 1, op: 'grant', release: { v: 1, id: RELEASE_ID, session: { app: 'codex', sessionId: 's-restricted' },
    toApps: ['claude'], grantedAt: 1, grantedBy: 0, grantedVia: 'sudo' } });
  const revoke = encodeFrame({ v: 1, op: 'revoke', id: RELEASE_ID, at: 2, auditId: REVOKE_AUDIT });
  const rows: RoutingRow[] = [];
  for (const revoked of [false, true]) {
    const log = parseReleaseLogs(grant + '\n', revoked ? revoke + '\n' : '');
    if (!log.ok) throw new Error('release log invalid');
    const callers: [CallerApp, boolean, Surface][] = [['claude', true, 'mcp'], ['codex', true, 'mcp'], ['cursor', true, 'mcp'],
      ['unknown-agent', false, 'mcp'], ['user', false, 'mcp'], ['claude', true, 'packet'], ['claude', true, 'briefing']];
    for (const callerProject of ['restricted', 'work'] as const) for (const [caller, proven, surface] of callers) {
      const decision = decideAccess({
        caller: { app: caller, proven, surface, projectRoot: callerProject === 'restricted' ? lab.restricted : lab.work, sessionId: null },
        subject: { app: 'codex', sessionId: 's-restricted', projectRoot: lab.restricted, kind: 'reply', store: 'lab', tainted: false, drift: false, importedFrom: null },
      }, view, NEVER_EMPTY, GATE_CLOSED_FOR_TEST, log.value);
      rows.push({ caller, proven, surface, callerProject, released: true, revoked, decision });
    }
  }
  return rows;
}

/** A row leaks if anyone but claude (same project, release active) gets content. */
export const releaseLeaks = (rows: RoutingRow[]) => rows.filter((r) => r.decision.allow === 'content'
  && !(r.caller === 'claude' && r.callerProject === 'restricted' && !r.revoked));

/** A test approvals store (canonical 0755 dir, trusted uid = this uid) under `base`, holding `releases` verbatim
 *  (null = no file); the hub-home revocations file is created empty, as M5 does before the first grant. */
export function releaseStore(lab: M14Lab, base: string, releases: string | null): ApprovalsStore {
  const dir = join(realpathSync.native(base), 'approvals');
  mkdirSync(dir, { mode: 0o755 });
  if (releases !== null) writeFileSync(join(dir, RELEASES_FILE), releases, { mode: 0o644 });
  writeFileSync(join(lab.hub, 'config', REVOCATIONS_FILE), '', { mode: 0o600 });
  return { dir, trustedUid: process.getuid!() };
}

/** The grant frame: codex:s-restricted released to claude. */
export const grantFrame = () => encodeFrame({ v: 1, op: 'grant', release: { v: 1, id: RELEASE_ID,
  session: { app: 'codex', sessionId: 's-restricted' }, toApps: ['claude'], grantedAt: 1, grantedBy: 0, grantedVia: 'sudo' } }) + '\n';
