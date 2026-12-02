// packages/cli/test/security-cli.test.ts — `aihub history …`, `aihub release …`, `aihub policy compile` with injected
// dependencies (sudo + root helper faked against a test-owned store): dry run by default, enable needs the pre-check and
// sudo, policy compile writes and audits (review I10), output never carries content.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAudit } from '../../core/src/security/audit.ts';
import { ok } from '../../core/src/security/common.ts';
import { CHECKLIST_IDS } from '../../core/src/security/gate-types.ts';
import { DEFAULT_SETTINGS } from '../../core/src/security/policy.ts';
import { testStore } from '../../core/test/security/helpers.ts';
import { approver, fakeSudo } from '../../core/test/security/sudo-helpers.ts';
import { runSecurityCli } from '../src/security-cli.ts';
import { purgeAllContent } from '../src/security-deps.ts';
import { openDb } from '../../daemon/src/db.ts';
import { contentSinks } from '../../daemon/src/security/sinks.ts';
import type { ContentSink } from '../../daemon/src/security/store.ts';
import { scanDbFiles } from '../../daemon/test/security/scan.ts';
import { canary } from '../../fixtures/src/secrets.ts';
import type { SecurityCliDeps } from '../src/security-cli.ts';

function deps(over: Partial<SecurityCliDeps> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'aihub-m5-cli-'));
  const configDir = join(home, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'projects.toml'), '[projects."/Users/fake/dev/lab-repo"]\naccess = "internal"\nproviders = ["claude"]\n');
  writeFileSync(join(configDir, 'never-ingest.json'), JSON.stringify({ v: 1, entries: [] }));
  const store = testStore('cli-approvals');
  const lines: string[] = [];
  let t = 1_700_000_000_000;
  const now = () => (t += 1000);
  const sudo = fakeSudo(store, { now });
  const d: SecurityCliDeps = {
    configDir, auditDir: join(home, 'audit'), store, now, approve: approver(),
    runChecklist: () => CHECKLIST_IDS.filter((id) => id !== 'never-ingest-loaded' && id !== 'policy-file-present')
      .map((id) => ({ id, ok: true, evidence: '10 pass / 0 fail (1 files)' })),
    purgeContent: () => ok({ rows: 0, sessions: 0, durable: true }), elevate: sudo.elevate, out: (l) => lines.push(l), ...over,
  };
  return { d, lines, sudo };
}

test('policy compile: writes the compiled policy from projects.toml, audits it; weakening needs the pre-check (review I10)', () => {
  const { d, lines } = deps();
  assert.equal(runSecurityCli(['policy', 'compile'], d), 0);
  const p = JSON.parse(readFileSync(join(d.configDir, 'policy.compiled.json'), 'utf8'));
  assert.deepEqual(p.projects, [{ root: '/Users/fake/dev/lab-repo', access: 'internal', providers: ['claude'] }]);
  assert.deepEqual(readAudit(d.auditDir).records.map((r) => [r.kind, r.operation, r.note]), [['policy-written', 'policy_compile', null]]);
  writeFileSync(join(d.configDir, 'policy-settings.json'), JSON.stringify({ ...DEFAULT_SETTINGS, riskyAction: 'allow' }));
  const agent = deps({ approve: approver({ env: { CLAUDECODE: '1' } }) });
  writeFileSync(join(agent.d.configDir, 'policy-settings.json'), JSON.stringify({ ...DEFAULT_SETTINGS, riskyAction: 'allow' }));
  assert.equal(runSecurityCli(['policy', 'compile'], agent.d), 1);
  assert.match(agent.lines.at(-1)!, /weakening settings need approval/);
  assert.equal(runSecurityCli(['policy', 'compile'], d), 0);
  assert.match(lines.at(-1)!, /weakened: riskyAction=allow/);
  assert.equal(readAudit(d.auditDir).records.at(-1)!.note, 'riskyAction=allow');
  writeFileSync(join(d.configDir, 'policy-settings.json'), '{"v":1}');
  assert.equal(runSecurityCli(['policy', 'compile'], d), 1, 'invalid settings are refused, never defaulted silently');
});

test('history enable without --approve is a dry run (exit 2): nothing written, sudo not asked', () => {
  const { d, lines, sudo } = deps();
  runSecurityCli(['policy', 'compile'], d);
  assert.equal(runSecurityCli(['history', 'enable'], d), 2);
  assert.ok(lines.some((l) => l.startsWith('ok   taint-tests')));
  assert.ok(lines.some((l) => /dry run: nothing written/.test(l)));
  assert.deepEqual(sudo.calls, []);
  runSecurityCli(['history', 'status'], d);
  assert.equal(lines.at(-1), 'history gate: closed');
});

test('history enable --approve: refused from an agent shell; from a human terminal it asks sudo and opens; compile closes it; disable', () => {
  const agent = deps({ approve: approver({ env: { CLAUDECODE: '1' } }) });
  runSecurityCli(['policy', 'compile'], agent.d);
  assert.equal(runSecurityCli(['history', 'enable', '--approve'], agent.d), 1);
  assert.match(agent.lines.at(-1)!, /refused: not-approved \(agent-context\)/);
  assert.deepEqual(agent.sudo.calls, []);
  const { d, lines, sudo } = deps();
  runSecurityCli(['policy', 'compile'], d);
  assert.equal(runSecurityCli(['history', 'enable', '--approve', '--apps', 'claude,codex'], d), 0);
  assert.deepEqual(sudo.calls, ['open-gate']);
  runSecurityCli(['history', 'status'], d);
  assert.equal(lines.at(-1), 'history gate: open for claude,codex');
  assert.equal(runSecurityCli(['policy', 'compile'], d), 0);
  assert.doesNotMatch(lines.at(-1)!, /invalid/, 'recompiling an unchanged policy keeps the gate open');
  // review R-I1: projects.toml is bound by the gate, so editing it closes the gate at once — before any compile
  writeFileSync(join(d.configDir, 'projects.toml'), '[projects."/Users/fake/dev/lab-repo"]\naccess = "open"\nproviders = ["claude"]\n');
  runSecurityCli(['history', 'status'], d);
  assert.match(lines.at(-1)!, /history gate: invalid \(projects-hash-mismatch; treated as closed\)/);
  assert.equal(runSecurityCli(['policy', 'compile'], d), 0);
  runSecurityCli(['history', 'status'], d);
  assert.match(lines.at(-1)!, /history gate: invalid \((?:policy|projects)-hash-mismatch; treated as closed\)/);
  assert.equal(runSecurityCli(['history', 'disable'], d), 0);
  runSecurityCli(['history', 'status'], d);
  assert.equal(lines.at(-1), 'history gate: closed');
});

test('release grant (sudo) / list / revoke; a declined sudo grants nothing', () => {
  const { d, lines } = deps();
  assert.equal(runSecurityCli(['release', 'grant', 'codex', 's-9', '--to', 'claude'], d), 0);
  const id = /as ([0-9A-Z]{26})$/.exec(lines.at(-1)!)?.[1];
  assert.ok(id);
  runSecurityCli(['release', 'list'], d);
  assert.match(lines.at(-1)!, /codex:s-9 → claude active$/);
  assert.equal(runSecurityCli(['release', 'revoke', id!], d), 0);
  runSecurityCli(['release', 'list'], d);
  assert.match(lines.at(-1)!, /revoked$/);
  const declined = deps({ elevate: () => 'declined' });
  assert.equal(runSecurityCli(['release', 'grant', 'codex', 's-9', '--to', 'claude'], declined.d), 1);
  assert.match(declined.lines.at(-1)!, /not-elevated/);
  assert.equal(runSecurityCli(['release', 'grant', 'vscode', 's-9', '--to', 'claude'], d), 2);
  assert.equal(runSecurityCli(['nonsense'], d), 2);
});

test('helper not installed: enable and grant say so, nothing is elevated or written', () => {
  const { d, lines } = deps({ elevate: () => 'helper-not-installed' });
  runSecurityCli(['policy', 'compile'], d);
  assert.equal(runSecurityCli(['history', 'enable', '--approve'], d), 1);
  assert.match(lines.at(-1)!, /approvals helper is not installed root-owned at \/Library\/PrivilegedHelperTools\/aihub-approvals/);
  assert.equal(runSecurityCli(['release', 'grant', 'codex', 's-9', '--to', 'claude'], d), 1);
  assert.match(lines.at(-1)!, /helper is not installed/);
});

test('revoke without sudo: in effect at once, and the CLI says it is not yet durable', () => {
  const { d, lines } = deps();
  assert.equal(runSecurityCli(['release', 'grant', 'codex', 's-9', '--to', 'claude'], d), 0);
  const id = /as ([0-9A-Z]{26})$/.exec(lines.at(-1)!)![1];
  d.elevate = () => 'declined';
  assert.equal(runSecurityCli(['release', 'revoke', id], d), 0);
  assert.match(lines.at(-1)!, /not yet durable/);
});

test('review R-I4: the CLI disable purge passes the shared content sinks (ledger text bytes gone too)', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'aihub-m5-cli-db-')), 'db', 'aihub.sqlite');
  const db = openDb(file);
  db.exec('CREATE TABLE fake_item_text (app TEXT, session_id TEXT, text TEXT)');
  db.prepare("INSERT INTO fake_item_text VALUES ('claude', 's', ?)").run(`ledger ${canary(7311, 1)}`);
  db.close();
  const calls: string[] = [];
  const sink: ContentSink = { name: 'm8-ledger', retroTaint: () => 0,
    purge: (d2, scope) => { calls.push(`${scope === 'all' ? 'all' : 'one'} in-tx=${d2.isTransaction}`); return Number(d2.prepare('DELETE FROM fake_item_text').run().changes); } };
  const r = purgeAllContent(file, [sink]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(calls, ['all in-tx=true']);
  assert.deepEqual(scanDbFiles(file, 7311), []);
  assert.deepEqual(contentSinks().map((s) => s.name), ['m8-ledger'], 'M5 shipped the shared list empty; M8 added its ledger sink (M9 adds its own)');
});
