// packages/cli/src/security-cli.ts — `aihub history …`, `aihub release …` and `aihub policy compile` (M5 tasks 5.1, 5.4,
// 5.7; interfaces Q11: M5 ships the minimal CLI, M10 generates the rest without changing these behaviours). Never MCP, never
// a socket method (m10-functions v3 §5). Opening the gate and granting a release need the root helper through sudo.
// Exit codes: 0 done, 1 refused/failed, 2 dry run or usage.
import { join } from 'node:path';
import { loadProjectsConfig } from '../../core/src/config.ts';
import { ulid } from '../../core/src/ids.ts';
import type { App } from '../../core/src/types.ts';
import { isApp } from '../../core/src/types.ts';
import type { Approve } from '../../core/src/security/approval.ts';
import { consumeHumanApproval } from '../../core/src/security/approval.ts';
import type { ApprovalsStore } from '../../core/src/security/approvals.ts';
import { appendAudit } from '../../core/src/security/audit.ts';
import type { Result } from '../../core/src/security/common.ts';
import { readRegular } from '../../core/src/security/common.ts';
import type { ChecklistResult, Elevate, PurgeReport } from '../../core/src/security/gate.ts';
import { historyDisable, historyEnable, readGate } from '../../core/src/security/gate.ts';
import { loadNeverIngest } from '../../core/src/security/never-ingest.ts';
import { compilePolicy, DEFAULT_SETTINGS, parsePolicySettings, weakenings, writeCompiledPolicy } from '../../core/src/security/policy.ts';
import { grantRelease, loadReleases, revokeRelease } from '../../core/src/security/release.ts';

export interface SecurityCliDeps {
  configDir: string; auditDir: string; store: ApprovalsStore; now(): number;
  approve: Approve;
  runChecklist(): ChecklistResult[];
  purgeContent(): Result<PurgeReport, 'busy' | 'io-error'>;
  elevate: Elevate;
  out(line: string): void;
}

const USAGE = [
  'usage: aihub history status',
  '       aihub history enable [--apps claude,codex,cursor] [--approve]   (without --approve: dry run, exit 2; with it: sudo)',
  '       aihub history disable',
  '       aihub release list',
  '       aihub release grant <app> <sessionId> --to <app|user>[,…]        (sudo)',
  '       aihub release revoke <releaseId>',
  '       aihub policy compile',
].join('\n');

function opt(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

/** `aihub policy compile`: projects.toml + policy-settings.json → policy.compiled.json, audited (review I10). Weakening
 *  settings need the human pre-check. A changed file invalidates an open gate (its policy hash no longer matches), which
 *  closes it until it is re-opened through sudo — said on the output; an unchanged one (same bytes) leaves it open. */
function policyCompile(d: SecurityCliDeps): number {
  const projects = loadProjectsConfig(join(d.configDir, 'projects.toml'));
  let settingsText: string | null;
  try { settingsText = readRegular(join(d.configDir, 'policy-settings.json')); } catch { d.out('policy-settings.json unreadable'); return 1; }
  const settings = settingsText === null ? { ok: true as const, value: DEFAULT_SETTINGS } : parsePolicySettings(settingsText);
  if (!settings.ok) { d.out('policy compile refused: policy-settings.json is invalid'); return 1; }
  const weak = weakenings(settings.value);
  if (weak.length > 0) {
    const a = d.approve('weaken policy');
    if (!a.ok) { d.out(`policy compile refused: weakening settings need approval (${a.error})`); return 1; }
    if (!consumeHumanApproval(a.value, 'weaken policy')) { d.out('policy compile refused: approval token not valid'); return 1; }
  }
  const wasOpen = readGate(d).state === 'open';
  const w = writeCompiledPolicy(d.configDir, compilePolicy({ projects: projects, settings: settings.value }));
  if (!w.ok) { d.out(`policy compile failed: ${w.error}`); return 1; }
  const closedNow = wasOpen && readGate(d).state !== 'open';     // identical bytes keep the gate's policy hash valid
  const at = d.now();
  const a = appendAudit(d.auditDir, { v: 1, id: ulid(at), at, kind: 'policy-written', caller: { surface: 'cli', app: 'user', sessionId: null },
    operation: 'policy_compile', items: [], bytes: 0, note: weak.length > 0 ? weak.join(',') : closedNow ? 'gate-invalidated' : null });
  if (!a.ok) { d.out('policy written but not audited'); return 1; }
  if (projects.errors.length > 0) d.out(`projects.toml has ${projects.errors.length} error(s): every project compiled as restricted`);
  d.out(`policy.compiled.json written (sha256 ${w.value.sha256.slice(0, 12)})${weak.length > 0 ? `; weakened: ${weak.join(', ')}` : ''}`);
  if (closedNow) d.out('the history gate is now invalid (closed): re-open it with sudo through aihub history enable --approve');
  return 0;
}

export function runSecurityCli(argv: string[], d: SecurityCliDeps): number {
  const [group, cmd, ...rest] = argv;
  if (group === 'policy' && cmd === 'compile') return policyCompile(d);
  if (group === 'history' && cmd === 'status') {
    const g = readGate(d);
    d.out(`history gate: ${g.state}${g.state === 'invalid' ? ` (${g.reason}; treated as closed)` : g.state === 'open' ? ` for ${g.file.apps.join(',')}` : ''}`);
    return 0;
  }
  if (group === 'history' && cmd === 'enable') {
    const appsArg = opt(rest, '--apps') ?? 'claude,codex,cursor';
    const apps = appsArg.split(',');
    if (!apps.every(isApp)) { d.out(USAGE); return 2; }
    const dryRun = !rest.includes('--approve');
    const r = historyEnable(d, { apps: apps as App[], via: 'sudo', dryRun });
    if (!r.ok) {
      d.out(r.error === 'helper-not-installed'
        ? 'history enable refused: the approvals helper is not installed root-owned at /Library/PrivilegedHelperTools/aihub-approvals (installing it is Nilay\'s step, M12); nothing was elevated'
        : `history enable refused: ${r.error}${r.detail ? ` (${r.detail})` : ''}`);
      return 1;
    }
    for (const c of r.value.checklist) d.out(`${c.ok ? 'ok  ' : 'FAIL'} ${c.id}: ${c.evidence}`);
    if (dryRun) {
      d.out('dry run: nothing written. Opening the gate is Nilay\'s step: rerun with --approve in Terminal.app; sudo asks for your password, then the helper shows exactly what it will write and asks you to type a confirmation.');
      return 2;
    }
    d.out(`history gate: open for ${apps.join(',')} (first pass is metadata-only for every project not marked internal or open)`);
    return 0;
  }
  if (group === 'history' && cmd === 'disable') {
    const r = historyDisable({ ...d, surface: 'cli' });
    if (!r.ok) {
      d.out(r.error === 'purge-busy' ? 'history gate: closed, but the purge is NOT complete (database busy): run aihub history disable again'
        : `history disable failed: ${r.error}`);
      return 1;
    }
    d.out(`history gate: closed; purged content of ${r.value.rows} record(s) in ${r.value.sessions} session(s)`);
    if (!r.value.rootRetired) d.out('the root gate file was not retired (sudo declined): the gate stays closed by the user marker only');
    return 0;
  }
  if (group === 'release' && cmd === 'list') {
    const l = loadReleases(d.store, d.configDir);
    if (!l.ok) { d.out('release logs invalid: nothing is released until they are repaired'); return 1; }
    for (const r of l.value.all()) {
      d.out(`${r.id} ${r.session.app}:${r.session.sessionId} → ${r.toApps.join(',')} ${l.value.revoked(r.id) ? 'revoked' : 'active'}`);
    }
    return 0;
  }
  if (group === 'release' && cmd === 'grant') {
    const [app, sessionId] = rest;
    const to = (opt(rest, '--to') ?? '').split(',').filter((x) => x !== '');
    if (!isApp(app) || sessionId === undefined || to.length === 0 || !to.every((a) => isApp(a) || a === 'user')) { d.out(USAGE); return 2; }
    const never = loadNeverIngest(join(d.configDir, 'never-ingest.json'));
    const r = grantRelease({ ...d, never: never.ok ? never.value : null },
      { app, sessionId, toApps: to as (App | 'user')[], via: 'sudo' });
    if (!r.ok) {
      d.out(r.error === 'helper-not-installed' ? 'release refused: the approvals helper is not installed (Nilay\'s step, M12); nothing was granted'
        : `release refused: ${r.error}`);
      return 1;
    }
    d.out(`released ${app}:${sessionId} to ${r.value.toApps.join(',')} as ${r.value.id}`);
    return 0;
  }
  if (group === 'release' && cmd === 'revoke') {
    const r = revokeRelease(d, rest[0] ?? '', 'cli');
    if (!r.ok) { d.out(`revoke failed: ${r.error}`); return 1; }
    d.out(`revoked ${rest[0]}`);
    if (!r.value.durable) d.out('the revocation is in effect, but not yet durable (sudo declined or helper missing): a same-uid process could undo it by editing the revocations file; run aihub release revoke again to retire it through sudo');
    return 0;
  }
  d.out(USAGE);
  return 2;
}
