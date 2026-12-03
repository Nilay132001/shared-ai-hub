// install-cli.test.ts — `aihub install …`. In-process runs use the test approver (M5 test path); the child-process runs
// go through the real `aihub` entry point with HOME set to a temp dir. Note: HOME does not move the passwd home, so
// LAB_ROOT (userInfo().homedir) is unaffected by it; the lab-render refusal is therefore tested in process with the
// test-only lab root override, and the child run only checks usage (no lab path touched) — review M12R-M1.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approver } from '../../core/test/security/sudo-helpers.ts';
import { setRealHomeForTests } from '../src/install/install.ts';
import { setLabRootForTests } from '../src/install/lab-render.ts';
import { runInstallCli } from '../src/install-cli.ts';

const MAIN = new URL('../src/main.ts', import.meta.url).pathname;
const FIX = new URL('./install/fixtures/home-a', import.meta.url).pathname;

function lab() {
  const root = mkdtempSync(join(tmpdir(), 'aihub-cli-'));
  const home = join(root, 'home');
  cpSync(FIX, home, { recursive: true });
  return { root, home, base: ['--home', home, '--hub-home', join(root, 'hub')] };
}
function run(argv: string[], approve = approver()) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runInstallCli(argv, { approve, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}

test('usage: --home and --hub-home are required; unknown or repeated flags are usage errors', () => {
  const { home, root } = lab();
  assert.equal(run(['inventory']).code, 64);
  assert.equal(run(['inventory', '--hub-home', join(root, 'hub')]).code, 64);
  assert.equal(run(['inventory', '--home', home, '--home', home, '--hub-home', join(root, 'hub')]).code, 64);
  assert.equal(run(['frobnicate', '--home', home, '--hub-home', join(root, 'hub')]).code, 64);
});

test('--real-home on a temp home is refused (exit 1)', () => {
  const { base } = lab();
  const r = run(['inventory', ...base, '--real-home']);
  assert.equal(r.code, 1);
  assert.match(r.err, /not the real home/);
});

test('apply / uninstall / restore need the M5 human pre-check: an agent context is refused and nothing is written', () => {
  const { home, base } = lab();
  const before = readFileSync(join(home, '.claude', 'settings.json'));
  const plan = JSON.parse(run(['plan', ...base]).out) as { token: string };
  const agent = approver({ env: { CLAUDECODE: '1' } });
  const a = run(['apply', ...base, '--token', plan.token], agent);
  assert.equal(a.code, 1);
  assert.match(a.err, /not-approved \(agent-context\)/);
  assert.deepEqual(readFileSync(join(home, '.claude', 'settings.json')), before);
  assert.equal(run(['apply', ...base], agent).code, 64, 'apply without --token is a usage error before any approval');
});

test('plan → apply --token → uninstall through runInstallCli', () => {
  const { base } = lab();
  const plan = run(['plan', ...base]);
  assert.equal(plan.code, 0, plan.err);
  const p = JSON.parse(plan.out) as { ok: boolean; token: string; insertions: { target: string }[] };
  assert.ok(p.ok);
  assert.deepEqual(p.insertions.map((i) => i.target), ['claude-settings', 'codex-hooks', 'codex-config', 'cursor-mcp']);
  const a = run(['apply', ...base, '--token', p.token]);
  assert.equal(a.code, 0, a.err);
  const u = run(['uninstall', ...base]);
  assert.equal(u.code, 0, u.err);
  const rs = run(['restore', ...base]);
  assert.equal(rs.code, 1, 'restore after a full uninstall: no manifest');
});

test('`aihub install` through main.ts in a child with a temp HOME: plan works, apply is refused without a terminal', () => {
  const { home, base } = lab();
  const env = { HOME: home, PATH: '/usr/bin:/bin', AIHUB_HOME: join(home, 'hub-env') };
  const plan = spawnSync(process.execPath, [MAIN, 'install', 'plan', ...base], { encoding: 'utf8', env });
  assert.equal(plan.status, 0, plan.stderr);
  const { token } = JSON.parse(plan.stdout) as { token: string };
  const before = readFileSync(join(home, '.codex', 'config.toml'));
  const a = spawnSync(process.execPath, [MAIN, 'install', 'apply', ...base, '--token', token], { encoding: 'utf8', env });
  assert.equal(a.status, 1);
  assert.match(a.stderr, /not-approved/);
  assert.deepEqual(readFileSync(join(home, '.codex', 'config.toml')), before);
  assert.equal(spawnSync(process.execPath, [MAIN, 'install'], { encoding: 'utf8', env }).status, 64);
});

test('lab-render: an --out outside the (temp) lab root is refused in process; the child CLI usage error is 64', (t) => {
  t.after(() => setLabRootForTests(null));
  const labRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'aihub-lab-')));
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'aihub-out-')));
  setLabRootForTests(labRoot);
  const r = run(['lab-render', '--out', join(outside, 'x'), '--hub-home', join(outside, 'hub')]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /outside the lab root|resolves outside/);
  assert.deepEqual(readdirSync(outside), [], 'nothing written');
  assert.deepEqual(readdirSync(labRoot), []);
  const env = { HOME: outside, PATH: '/usr/bin:/bin' };
  assert.equal(spawnSync(process.execPath, [MAIN, 'install', 'lab-render', '--hub-home', join(outside, 'hub')], { encoding: 'utf8', env }).status, 64);
});

test('M12R-I1: --real-home read commands need the human pre-check first; an agent context is refused before anything is read', () => {
  const root = mkdtempSync(join(tmpdir(), 'aihub-cli-'));
  const missing = join(root, 'no-such-home');                 // any read would refuse with "cannot resolve" instead
  const agent = approver({ env: { CLAUDECODE: '1' } });
  const noTty = approver({ stdinIsTTY: false, stdoutIsTTY: false });
  for (const cmd of [['inventory'], ['plan'], ['verify'], ['restore']]) {
    for (const ap of [agent, noTty]) {
      const r = run([...cmd, '--home', missing, '--hub-home', join(root, 'hub'), '--real-home'], ap);
      assert.equal(r.code, 1, cmd[0]);
      assert.match(r.err, /not-approved \((agent-context|no-tty)\)/, cmd[0]);
      assert.match(r.err, /install_real_home_read/);
    }
  }
  assert.deepEqual(readdirSync(root), [], 'no hub home created, nothing read or written');
});

test('M12R-M2: apply with a stale token and uninstall without a manifest refuse before the human prompt', () => {
  const { base } = lab();
  let asked = 0;
  const counting = (a: string) => { asked++; return approver()(a); };
  assert.equal(run(['apply', ...base, '--token', '0000000000000000'], counting).code, 1);
  assert.equal(run(['uninstall', ...base], counting).code, 1);
  assert.equal(run(['restore', ...base, '--discard-later-changes', '--token', '0000000000000000'], counting).code, 1);
  assert.equal(asked, 0, 'no prompt for a run that would refuse');
});

test('M12R-I1 (round 1): --real-home apply / restore --discard-later-changes need install_real_home_read before ANY read', (t) => {
  t.after(() => setRealHomeForTests(null));
  const root = mkdtempSync(join(tmpdir(), 'aihub-cli-'));
  const missing = join(root, 'no-such-home');                 // any read would refuse with "cannot resolve" instead
  const agent = approver({ env: { CLAUDECODE: '1' } });
  const tok = '0000000000000000';
  for (const argv of [['apply', '--token', tok], ['restore', '--discard-later-changes', '--token', tok]]) {
    const r = run([...argv, '--home', missing, '--hub-home', join(root, 'hub'), '--real-home'], agent);
    assert.equal(r.code, 1, argv[0]);
    assert.match(r.err, /not-approved \(agent-context\)/, argv[0]);
    assert.match(r.err, /install_real_home_read/, argv[0]);
  }
  assert.deepEqual(readdirSync(root), [], 'nothing read, nothing created');
  // with a synthetic stand-in for the passwd home: the read approval is asked first, then the write approval
  const { home, base } = lab();
  setRealHomeForTests(home);
  const asked: string[] = [];
  const recording = (a: string, sub?: string) => { asked.push(a); return approver()(a, sub); };
  const plan = JSON.parse(run(['plan', ...base, '--real-home'], recording).out) as { token: string };
  assert.equal(run(['apply', ...base, '--real-home', '--token', plan.token], recording).code, 0);
  assert.deepEqual(asked, ['install_real_home_read', 'install_real_home_read', 'install_apply']);
});

test('M12R-I1 (fix round 1): approvals are bound to canonical home + hub home + token; one minted for another subject is refused', () => {
  const { home, root, base } = lab();
  const hub = join(root, 'hub');
  const canon = realpathSync.native(home);
  const subjects: string[] = [];
  const recording = (a: string, s?: string) => { subjects.push(`${a}|${s}`); return approver()(a, s); };
  const plan = JSON.parse(run(['plan', ...base]).out) as { token: string };
  // an approval for ANOTHER home (same action, same token) cannot be consumed for this run
  const wrong = (a: string, s?: string) => approver()(a, s?.replace(canon, '/tmp/other-home'));
  const before = readFileSync(join(home, '.claude', 'settings.json'));
  const w = run(['apply', ...base, '--token', plan.token], wrong);
  assert.equal(w.code, 1);
  assert.match(w.err, /approval token not valid/);
  assert.deepEqual(readFileSync(join(home, '.claude', 'settings.json')), before, 'nothing written');
  const noSubject = (a: string) => approver()(a);
  assert.equal(run(['apply', ...base, '--token', plan.token], noSubject).code, 1, 'a subject-less approval is refused too');
  assert.equal(run(['apply', ...base, '--token', plan.token], recording).code, 0);
  assert.deepEqual(subjects, [`install_apply|home=${canon} hub=${hub} token=${plan.token}`]);
  assert.equal(run(['uninstall', ...base], recording).code, 0);
  assert.match(subjects[1], new RegExp(`^install_uninstall\\|home=${canon.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} hub=.* install=\\S+$`));
});

test('M12R-M1 (fix round 1): uninstall on the real home without --real-home refuses before the human prompt', (t) => {
  t.after(() => setRealHomeForTests(null));
  const { home, base } = lab();
  assert.equal(run(['apply', ...base, '--token', (JSON.parse(run(['plan', ...base]).out) as { token: string }).token]).code, 0);
  setRealHomeForTests(home);
  let asked = 0;
  const r = run(['uninstall', ...base], (a, s) => { asked++; return approver()(a, s); });
  assert.equal(r.code, 1);
  assert.match(r.err, /real home without --real-home/);
  assert.equal(asked, 0);
});
