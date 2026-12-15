// packages/core/test/security/approval.test.ts — m5-policy.md §7.3: the in-process human pre-check (M10 v3 §1 rule 3,
// positive evidence), with processes identified by canonical executable path and root ownership (review R-I3). It is not
// the control for the gate or releases (sudo + the installed helper is); these tests pin what it checks, including the
// real `processAncestors` on a re-parented child (review C1 route A).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consumeHumanApproval, detectAgentContext, isHumanApproval, newNonce, processAncestors, requireHumanApproval,
  requireHumanApprovalForTest, rootOwnedBinary, terminalAncestry, unreadableAncestor } from '../../src/security/approval.ts';
import { mintAppAttestation } from '../../src/security/app-attestation.ts';
import { humanApproval, TERMINAL_APP, tmp, ZSH } from './helpers.ts';

test('a human in Terminal.app, behind root-owned system shells only, who types the phrase passes', () => {
  const r = requireHumanApprovalForTest(humanApproval(), 'enable history', 'AB12CD');
  assert.ok(r.ok && r.value.method === 'tty-phrase' && r.value.action === 'enable history');
  assert.deepEqual(terminalAncestry([ZSH, '/bin/bash', TERMINAL_APP]), { ok: true, terminal: 'Terminal' });
  assert.ok(rootOwnedBinary(TERMINAL_APP) && rootOwnedBinary(ZSH));
});

test('review R-I3: a symlink NAMED Terminal (or zsh), a user-owned copy, a name-only entry, or an unlisted path is refused', () => {
  const dir = tmp('fake-terminal');
  const link = join(dir, 'Terminal');
  symlinkSync('/usr/bin/expect', link);
  assert.deepEqual(terminalAncestry([link, '/sbin/launchd']), { ok: false, why: 'non-shell-ancestor', at: 'expect' });
  const zshLink = join(dir, 'zsh');
  symlinkSync('/usr/bin/expect', zshLink);
  assert.equal(terminalAncestry([zshLink, TERMINAL_APP]).ok, false);
  const copy = join(dir, 'Terminal-copy');
  copyFileSync(ZSH, copy);
  assert.equal(terminalAncestry([copy, TERMINAL_APP]).ok, false, 'a copy of zsh in a user directory is not /bin/zsh');
  const named = join(tmp('named-terminal'), 'Terminal');
  copyFileSync(ZSH, named);
  assert.deepEqual(terminalAncestry([named]), { ok: false, why: 'non-shell-ancestor', at: 'Terminal' },
    'a binary named Terminal outside the allow-listed path is not a terminal at all');
  assert.deepEqual(terminalAncestry(['-zsh', TERMINAL_APP]), { ok: false, why: 'no-terminal', at: 'zsh' }, 'a bare name is not evidence');
  assert.deepEqual(terminalAncestry([ZSH, TERMINAL_APP], () => false), { ok: false, why: 'untrusted-terminal', at: TERMINAL_APP },
    'a listed terminal that is not root-owned (e.g. a user-installed copy) is refused');
});

test('each check refuses on its own', () => {
  const cases: Array<[Parameters<typeof humanApproval>[0], string]> = [
    [{ surface: 'mcp' }, 'mcp-surface'],
    [{ env: { CLAUDECODE: '1' } }, 'agent-context'],
    [{ env: { CLAUDE_CODE_ENTRYPOINT: 'cli' } }, 'agent-context'],
    [{ env: { CODEX_SANDBOX: 'seatbelt' } }, 'agent-context'],
    [{ env: { CURSOR_TRACE_ID: 'x' } }, 'agent-context'],
    [{ ancestors: [ZSH, '/opt/fake/node', '/usr/local/bin/claude', TERMINAL_APP] }, 'agent-context'],
    [{ stdinIsTTY: false }, 'no-tty'],
    [{ stdoutIsTTY: false }, 'no-tty'],
    [{ ancestors: ['/usr/bin/expect', '/sbin/launchd'] }, 'non-shell-ancestor'],   // review C1 route A
    [{ ancestors: ['/sbin/launchd'] }, 'no-terminal'],
    [{ ancestors: [ZSH, '/sbin/launchd'] }, 'no-terminal'],
    [{ ancestors: [ZSH, '/usr/bin/script', ZSH, TERMINAL_APP] }, 'non-shell-ancestor'],
    [{ ancestors: [ZSH, '<unknown>'] }, 'no-terminal'],
    [{ ancestors: [] }, 'no-terminal'],
    [{ prompt: () => null }, 'phrase-mismatch'],
    [{ prompt: () => 'enable history' }, 'phrase-mismatch'],
    [{ surface: 'app' }, 'app-unattested'],
  ];
  for (const [over, want] of cases) {
    const r = requireHumanApprovalForTest(humanApproval(over), 'enable history', 'AB12CD');
    assert.equal(r.ok ? 'ok' : r.error, want, JSON.stringify(over));
  }
    const att = mintAppAttestation({ parentPid: 1234, teamId: 'FAKETEAM01', bundleId: 'local.aihub.app' });
  assert.equal(requireHumanApprovalForTest(humanApproval({ surface: 'app', appAttestation: att }), 'x', 'Y').ok, true);
  assert.equal(requireHumanApprovalForTest(humanApproval({ surface: 'app', appAttestation: att }), 'x', 'Y').ok, false, 'an attestation is single-use');
});

test('detectAgentContext names the agent; a plain shell is not an agent (and not proof of a human either)', () => {
  assert.deepEqual(detectAgentContext({ CODEX_HOME: '/x' }, []), { agent: 'codex', why: 'env CODEX_*' });
  assert.deepEqual(detectAgentContext({}, [ZSH, '/opt/x/codex']), { agent: 'codex', why: 'ancestor codex' });
  assert.deepEqual(detectAgentContext({ TERM: 'xterm-256color' }, [ZSH, '/usr/bin/login', TERMINAL_APP, '/sbin/launchd']), { agent: null, why: null });
});

test('processAncestors returns canonical executable paths; a re-parented child ends at launchd and is refused', () => {
  const self = processAncestors();
  assert.ok(self.length >= 1 && self.every((p) => p.startsWith('/') || p === '<unknown>'), JSON.stringify(self));
  const dir = tmp('reparent');
  const probe = join(dir, 'probe.mjs');
  const out = join(dir, 'out.json');
  const mod = fileURLToPath(new URL('../../src/security/approval.ts', import.meta.url));
  writeFileSync(probe, `import { processAncestors } from ${JSON.stringify(mod)};\nimport { writeFileSync } from 'node:fs';\n`
    + `setTimeout(() => writeFileSync(${JSON.stringify(out)}, JSON.stringify(processAncestors())), 300);\n`);
  // the subshell exits at once, so the node child is re-parented (to launchd, pid 1), as in route A
  const r = spawnSync('/bin/sh', ['-c', `( "${process.execPath}" "${probe}" & ) ; sleep 1.5`], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  const chain = JSON.parse(readFileSync(out, 'utf8')) as string[];
  assert.ok(['/sbin/launchd', '<unknown>'].includes(chain.at(-1)!), JSON.stringify(chain));
  assert.equal(terminalAncestry(chain).ok, false);
});

test('nonce: 6 chars from an unambiguous alphabet', () => {
  assert.match(newNonce(new Uint8Array([0, 1, 2, 3, 250, 255])), /^[A-HJKMNP-TV-Z0-9]{6}$/);
});

test('M7/M8 R4: the approval token is minted only by requireHumanApproval, bound to its action, and single-use', () => {
  const r = requireHumanApprovalForTest(humanApproval(), 'confirm', 'Q2W3E4');
  assert.ok(r.ok);
  const token = r.value;
  assert.ok(Object.isFrozen(token) && isHumanApproval(token));
  for (const forged of [{ method: 'tty-phrase', action: 'confirm', at: token.at }, { ...token }, JSON.parse(JSON.stringify(token)),
    Object.create(token), null, 'tty-phrase', undefined]) {
    assert.equal(isHumanApproval(forged), false, JSON.stringify(forged) ?? String(forged));
    assert.equal(consumeHumanApproval(forged, 'confirm'), false);
  }
  assert.equal(consumeHumanApproval(token, 'enable history'), false, 'another action');
  assert.equal(consumeHumanApproval(token, 'confirm'), true);
  assert.equal(consumeHumanApproval(token, 'confirm'), false, 'spent');
  assert.equal(isHumanApproval(token), false);
  const refused = requireHumanApprovalForTest(humanApproval({ env: { CLAUDECODE: '1' } }), 'confirm', 'Q2W3E4');
  assert.equal(refused.ok, false, 'no token without passing every check');
});

test('review R3-I2: minting depends on the real process context, never on caller-supplied fields', () => {
  // the reviewer's forged contexts: a claimed app attestation, and a claimed terminal ancestry
  const forgedApp = humanApproval({ surface: 'app', ancestors: [], prompt: () => null,
    appAttestation: Object.freeze({ parentPid: 1, teamId: 'X', bundleId: 'Y' }) as never });
  assert.equal(requireHumanApprovalForTest(forgedApp, 'confirm', 'N').ok, false, 'a plain attestation-shaped object is refused');
  assert.equal(requireHumanApprovalForTest(humanApproval({ surface: 'app', appAttestation: { appAttested: true } as never }), 'confirm', 'N').ok, false);
  // production: the only entry point builds the context from THIS process — a test runner is not a human terminal
  const real = requireHumanApproval('confirm');
  assert.equal(real.ok, false, JSON.stringify(real));
  assert.ok(['agent-context', 'no-tty', 'no-terminal', 'non-shell-ancestor'].includes((real as { error: string }).error));
});

test('M12R-I1: an approval minted for one subject cannot be consumed for another (or without one); no subject = unchanged', () => {
  const asked: string[] = [];
  const ctx = humanApproval({ prompt: (q) => { asked.push(q); return /"([^"]+)"/.exec(q)?.[1] ?? null; } });
  const r = requireHumanApprovalForTest(ctx, 'install_apply', 'AB12CD', 'home=/tmp/a hub=/tmp/h token=t1');
  assert.ok(r.ok && r.value.subject === 'home=/tmp/a hub=/tmp/h token=t1');
  assert.match(asked[0], /home=\/tmp\/a hub=\/tmp\/h token=t1/, 'the prompt names the subject');
  const phrase = /"([^"]+)"/.exec(asked[0])![1];
  assert.notEqual(phrase, 'install_apply AB12CD', 'the typed phrase carries the subject binding');
  assert.equal(consumeHumanApproval(r.value, 'install_apply', 'home=/tmp/b hub=/tmp/h token=t1'), false);
  assert.equal(consumeHumanApproval(r.value, 'install_apply'), false);
  assert.equal(consumeHumanApproval(r.value, 'install_apply', 'home=/tmp/a hub=/tmp/h token=t1'), true);
  // a phrase typed for another subject does not pass
  const other = requireHumanApprovalForTest(humanApproval({ prompt: () => phrase }), 'install_apply', 'AB12CD', 'home=/tmp/b hub=/tmp/h token=t1');
  assert.ok(!other.ok && other.error === 'phrase-mismatch');
  // no subject: phrase and consumption unchanged
  const q: string[] = [];
  const plain = requireHumanApprovalForTest(humanApproval({ prompt: (s) => { q.push(s); return /"([^"]+)"/.exec(s)?.[1] ?? null; } }), 'enable history', 'AB12CD');
  assert.ok(plain.ok && plain.value.subject === undefined);
  assert.equal(/"([^"]+)"/.exec(q[0])![1], 'enable history AB12CD');
  assert.equal(consumeHumanApproval(plain.value, 'enable history', 'x'), false);
  assert.equal(consumeHumanApproval(plain.value, 'enable history'), true);
});

test('unreadableAncestor: only a uid-0 process named login maps to /usr/bin/login (Terminal.app → root login → zsh)', () => {
  assert.equal(unreadableAncestor('0', 'login'), '/usr/bin/login');
  assert.equal(unreadableAncestor('0', '/usr/bin/login'), '/usr/bin/login');
  assert.equal(unreadableAncestor('501', 'login'), null, 'a user-owned "login" is not trusted');
  assert.equal(unreadableAncestor('0', 'sshd'), null);
  assert.equal(unreadableAncestor('0', 'node'), null);
  assert.equal(unreadableAncestor('', ''), null);
  const chain = ['/bin/zsh', unreadableAncestor('0', 'login')!, '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'];
  assert.deepEqual(terminalAncestry(chain, () => true), { ok: true, terminal: 'Terminal' });
});
