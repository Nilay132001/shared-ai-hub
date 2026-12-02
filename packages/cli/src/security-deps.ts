// packages/cli/src/security-deps.ts — real dependencies for `runSecurityCli`: hub paths, the system approvals store, the
// process-derived human pre-check (`processApprove`, R3-I2), the checklist (runs the M5 test suites with `node --test`; a record), the DB
// purge with the shared content sinks, and the sudo elevation of the INSTALLED helper (never checkout code, never `node`;
// review R-C1). Wired into `aihub` by one dispatch line in packages/cli/src/main.ts (M3 file). Unit tests inject fakes;
// only `purgeAllContent` is called by a test (with a temp DB).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hubHome, hubPaths } from '../../core/src/paths.ts';
import { processApprove } from '../../core/src/security/approval.ts';
import { APPROVALS_HELPER, helperTrusted, systemApprovalsStore } from '../../core/src/security/approvals.ts';
import { err, ok } from '../../core/src/security/common.ts';
import type { ChecklistResult, Elevate, PurgeReport } from '../../core/src/security/gate.ts';
import type { Result } from '../../core/src/security/common.ts';
import type { ChecklistId } from '../../core/src/security/gate-types.ts';
import { openDb } from '../../daemon/src/db.ts';
import { contentSinks } from '../../daemon/src/security/sinks.ts';
import { purgeContent } from '../../daemon/src/security/store.ts';
import type { ContentSink } from '../../daemon/src/security/store.ts';
import type { SecurityCliDeps } from './security-cli.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
/** Which suites are recorded for which checklist item (spec §7.5 item 1). A record, not a control: the working tree is
 *  agent-writable (review Minor 8); the control is the sudo step. */
export const CHECKLIST_SUITES: Readonly<Record<Exclude<ChecklistId, 'never-ingest-loaded' | 'policy-file-present'>, string[]>> = {
  'policy-tests': ['packages/core/test/security/policy.test.ts', 'packages/core/test/security/policy-writer.test.ts'],
  'taint-tests': ['packages/core/test/security/command-scan.test.ts', 'packages/core/test/security/taint.test.ts',
    'packages/daemon/test/security/canary-corpus.test.ts'],
  'redaction-tests': ['packages/core/test/security/redact-release.test.ts', 'packages/core/test/redact.test.ts'],
  'audit-tests': ['packages/core/test/security/audit.test.ts', 'packages/core/test/security/release.test.ts'],
  'import-vetting-tests': ['packages/core/test/security/never-ingest.test.ts'],
};

export function runChecklistSuites(): ChecklistResult[] {
  return Object.entries(CHECKLIST_SUITES).map(([id, files]) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd: REPO, env, encoding: 'utf8', timeout: 600000 });
    const n = (k: string) => Number(new RegExp(`^# ${k} (\\d+)$`, 'm').exec(r.stdout ?? '')?.[1] ?? NaN);
    const pass = n('pass'), fail = n('fail');
    const good = r.status === 0 && fail === 0 && pass > 0;
    return { id: id as ChecklistId, ok: good, evidence: `${pass} pass / ${fail} fail (${files.length} files)` };
  });
}

/** Only the installed, root-owned helper is ever elevated — checked before every call (file and every parent directory
 *  root-owned, not group/other-writable, no symlink). `sudo -k` ignores a cached ticket, so every grant asks again; the
 *  helper itself then shows what it will write and asks for a typed confirmation. */
const elevate: Elevate = (op, args) => {
  const h = helperTrusted(APPROVALS_HELPER, 0);
  if (!h.ok) return 'helper-not-installed';
  const r = spawnSync('/usr/bin/sudo', ['-k', '--', h.value, op, ...args], { stdio: 'inherit', timeout: 600000, env: {} });
  return r.status === 0 ? 'ok' : 'declined';
};

/** The CLI's `history disable` purge: the same shared sink list the daemon uses (M8 ledger, M9 packets). */
export function purgeAllContent(dbFile: string, sinks: readonly ContentSink[] = contentSinks()): Result<PurgeReport, 'busy' | 'io-error'> {
  try {
    const db = openDb(dbFile);
    try {
      const r = purgeContent(db, 'all', sinks);
      return r.ok ? ok({ rows: r.value.rows, sessions: r.value.sessions, durable: r.value.durable }) : r;
    } finally { db.close(); }
  } catch (e) {
    return err('io-error', (e as NodeJS.ErrnoException).code ?? 'purge failed');
  }
}

export function realSecurityDeps(): SecurityCliDeps {
  const p = hubPaths(hubHome());
  return {
    configDir: p.config, auditDir: p.audit, store: systemApprovalsStore(), now: () => Date.now(),
    approve: processApprove, runChecklist: runChecklistSuites, elevate,
    purgeContent: () => purgeAllContent(p.dbFile),
    out: (l) => process.stdout.write(l + '\n'),
  };
}
