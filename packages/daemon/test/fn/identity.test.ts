import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveIdentity, parseClaimed, terminalUserEvidence } from '../../src/fn/identity.ts';
import type { PeerInfo } from '../../src/fn/identity.ts';
import { detectAgentContext } from '../../../core/src/security/approval.ts';

const ON = { detect: detectAgentContext, userEnabled: true };          // M5's real detector (one agent list)
const OFF = { detect: detectAgentContext, userEnabled: false };
const claim = (o: Partial<{ client: 'claude' | 'codex' | 'cursor' | 'user' | null; cwd: string | null }> = {}) =>
  ({ surface: 'cli' as const, client: o.client ?? null, sessionId: null, cwd: o.cwd ?? null });
const peer = (comms: string[], o: Partial<PeerInfo> = {}): PeerInfo => ({ pid: 100, command: 'node /hub/packages/cli/src/main.ts status',
  hasTty: true, env: [], cwd: '/fake/P', exe: null, ancestors: comms.map((comm, i) => ({ pid: 99 - i, comm, cwd: `/fake/${comm}`, startMs: i })), ...o });

test('no peer credentials → unknown-agent, unproven, no cwd — whatever is claimed', () => {
  const id = deriveIdentity({ surface: 'app', client: 'user', sessionId: null, cwd: '/fake/B' }, null, ON);
  assert.deepEqual([id.app, id.proven, id.cwd], ['unknown-agent', false, null]);
});

test('agent ancestor (M5 detector) → that app; cwd is the AGENT process cwd, never the claim', () => {
  const id = deriveIdentity(claim({ client: 'codex', cwd: '/fake/B' }), peer(['node', 'zsh', 'codex', 'Terminal']), ON);
  assert.deepEqual([id.app, id.proven, id.cwd], ['codex', true, '/fake/codex']);
});

test('agent env marker wins even with a terminal ancestry; env-only agent: cwd of the nearest non-shell ancestor (R5)', () => {
  const id = deriveIdentity(claim(), peer(['zsh', 'Terminal'], { env: ['CODEX_HOME'] }), ON);
  assert.equal(id.app, 'codex');
  const npm = deriveIdentity(claim(), peer(['zsh', 'node', 'zsh', 'Terminal'], { env: ['CLAUDECODE'] }), ON);
  assert.deepEqual([npm.app, npm.cwd, npm.agent], ['claude', '/fake/node', { pid: 98, startMs: 1 }]);
});

test('re-review R1: more than one distinct agent app in env or ancestry → unknown-agent, nested — in both orders', () => {
  for (const tree of [['zsh', 'codex', 'node', 'claude'], ['zsh', 'claude', 'zsh', 'codex'], ['Cursor Helper (Plugin)', 'codex']]) {
    const id = deriveIdentity(claim(), peer(tree), ON);
    assert.deepEqual([id.app, id.proven, id.nested, id.cwd, id.agent], ['unknown-agent', false, true, null, null], tree.join('>'));
  }
  const envMix = deriveIdentity(claim(), peer(['zsh', 'codex'], { env: ['CLAUDECODE'] }), ON);
  assert.deepEqual([envMix.app, envMix.nested], ['unknown-agent', true]);
  // re-review N1: two env-only agents (both running as node) are nested too
  const envOnly = deriveIdentity(claim(), peer(['node', 'zsh', 'node'], { env: ['CLAUDECODE', 'CODEX_HOME'] }), ON);
  assert.deepEqual([envOnly.app, envOnly.nested], ['unknown-agent', true]);
  const same = deriveIdentity(claim(), peer(['zsh', 'codex', 'zsh', 'codex']), ON);   // the same app twice is one agent
  assert.deepEqual([same.app, same.agent], ['codex', { pid: 98, startMs: 1 }]);
});

test('review C1 probe: unrecognised agent (node) under a terminal with a TTY is NOT user', () => {
  assert.equal(deriveIdentity(claim(), peer(['zsh', 'node', 'zsh', 'Terminal']), ON).app, 'unknown-agent');
  assert.equal(deriveIdentity(claim(), peer(['cursor']), ON).app, 'cursor');          // `cursor` CLI is an agent (M5 list)
  assert.equal(deriveIdentity(claim(), peer(['python3', 'Terminal']), ON).app, 'unknown-agent');
});

test('user needs positive evidence: aihub CLI, shells only, allow-listed terminal, TTY, env known — and the switch on', () => {
  const good = peer(['zsh', 'login', 'Terminal']);
  assert.equal(terminalUserEvidence(good), true);
  assert.deepEqual([deriveIdentity(claim(), good, ON).app, deriveIdentity(claim(), good, ON).cwd], ['user', '/fake/P']);
  assert.equal(deriveIdentity(claim(), good, OFF).app, 'unknown-agent');                    // disabled until M14
  assert.equal(deriveIdentity(claim(), { ...good, hasTty: false }, ON).app, 'unknown-agent');
  assert.equal(deriveIdentity(claim(), { ...good, env: null }, ON).app, 'unknown-agent');     // env unknown → no evidence
  assert.equal(deriveIdentity(claim(), { ...good, command: 'python3 x.py' }, ON).app, 'unknown-agent');
  assert.equal(deriveIdentity(claim(), peer(['zsh', 'launchd']), ON).app, 'unknown-agent');
});

test('a claim can only narrow: Codex claiming claude, or a user claiming codex → unknown-agent', () => {
  const a = deriveIdentity(claim({ client: 'claude' }), peer(['zsh', 'codex']), ON);
  assert.deepEqual([a.app, a.proven, a.mismatch, a.cwd], ['unknown-agent', false, true, null]);
  assert.equal(deriveIdentity(claim({ client: 'codex' }), peer(['zsh', 'Terminal']), ON).app, 'unknown-agent');
});

test('review I3: surface comes from the peer command; an aihub-mcp peer claiming cli → unknown-agent, mismatch', () => {
  const mcp = peer(['codex'], { command: 'node /hub/packages/mcp/src/main.ts --client codex' });
  assert.equal(deriveIdentity(claim(), mcp, ON).surface, 'mcp');                                  // implicit claim: derived
  const id = deriveIdentity({ ...claim(), surfaceClaimed: true }, mcp, ON);                        // explicit cli claim
  assert.deepEqual([id.app, id.proven, id.mismatch, id.surface], ['unknown-agent', false, true, 'mcp']);
  assert.equal(deriveIdentity({ ...claim(), surface: 'app', surfaceClaimed: true }, peer(['codex']), ON).app, 'unknown-agent');
});

test('parseClaimed is strict', () => {
  assert.deepEqual(parseClaimed(undefined), { surface: 'cli', client: null, sessionId: null, cwd: null });
  assert.equal(parseClaimed({ surface: 'mcp' })!.surfaceClaimed, true);
  for (const bad of [{ surface: 'web' }, { client: 'gpt' }, { cwd: 'relative' }, { sessionId: 'a b' }, { extra: 1 }, []]) {
    assert.equal(parseClaimed(bad), null, JSON.stringify(bad));
  }
});
