// packages/daemon/test/takeover/rpc-handlers.test.ts — identity-checked M9 functions (m10 v3 binding, "needs m3 v6"
// handler ctx). Identity and caller project come from M10's derivation (here: literal M9FnContext values); a claim
// only narrows; M9 registers no socket method.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  identityInput, SOCKET_METHODS, takeoverFunctions, takeoverSocketMethods, type M9FnContext, type MakeError,
} from '../../src/takeover/rpc-handlers.ts';
import { validateHealth, validateTakeoverResult, type TakeoverResultV1 } from '../../../core/src/contracts/takeover.ts';
import { leaseFile, verifiedFile } from '../../../core/src/paths.ts';
import { sessionKey } from '../../../core/src/ids.ts';
import { fakePorts, PROJECT, W, world } from './fake-ports.ts';

class FnError extends Error { code: string; constructor(code: string, m: string) { super(m); this.code = code; } }
const err: MakeError = (c, m) => new FnError(c, m);
const ctx = (identity: Partial<M9FnContext['identity']> = {}, callerProjectRoot: string | null = PROJECT): M9FnContext => ({
  identity: { app: 'codex', proven: true, sessionId: 's-9', cwd: join(W.worktree, 'src'), mismatch: false, ...identity }, callerProjectRoot, surface: 'mcp' });
const unknown = ctx({ app: 'unknown-agent', proven: false, sessionId: null, cwd: null }, null);

test('the only M9 socket method is the wrapped agent-read takeover.healthCheck (m10 v5 §5a)', async () => {
  assert.deepEqual([...SOCKET_METHODS], ['healthCheck']);
  const wd = world();
  const m = takeoverSocketMethods(fakePorts(wd), err, () => ctx());
  assert.deepEqual(Object.keys(m), ['healthCheck']);
  assert.ok(validateHealth(await m.healthCheck({ worktreePath: W.worktree, app: 'codex' }, {}, {})).ok);
  const anon = takeoverSocketMethods(fakePorts(wd), err, () => unknown);   // no ctx → unknown-agent → hidden
  await assert.rejects(anon.healthCheck({ worktreePath: W.worktree }), (e: FnError) => e.code === 'worktree-unknown');
  assert.equal(wd.handoffs.length + wd.audits.length, 0);                  // no writes, no content
});

test('identityInput: a claim only narrows; mismatch/unproven → unknown with no session and no project', () => {
  assert.deepEqual(identityInput(ctx(), undefined, err), { app: 'codex', sessionId: 's-9',
    identity: { kind: 'agent', proven: true, cwd: join(W.worktree, 'src'), projectRoot: PROJECT } });
  assert.throws(() => identityInput(ctx(), 'claude', err), (e: FnError) => e.code === 'identity-mismatch');
  assert.equal(identityInput(ctx({ mismatch: true }), undefined, err).identity.kind, 'unknown');
  assert.equal(identityInput(ctx({ app: 'user', sessionId: null }), 'codex', err).sessionId, null);
  assert.deepEqual(identityInput(unknown, 'codex', err).identity, { kind: 'unknown', proven: false, cwd: null, projectRoot: null });
});

test('takeover_task for a proven agent session is complete; `worktree` defaults to the DERIVED cwd; maxBytes narrows', async () => {
  const f = takeoverFunctions(fakePorts(world()), err);
  const r = await f.takeover_task({ worktree: W.worktree, maxBytes: 1024 }, ctx()) as TakeoverResultV1;
  assert.ok(validateTakeoverResult(r).ok);
  assert.equal(r.status, 'complete');
  assert.ok(r.briefing!.bytes <= 1024);
  const byCwd = await takeoverFunctions(fakePorts(world()), err).takeover_task({}, ctx({ cwd: W.worktree })) as TakeoverResultV1;
  assert.equal(byCwd.status, 'complete');
});

test('an unknown caller, or one from another project, gets worktree-unknown (no oracle) and nothing is written', async () => {
  for (const c of [unknown, ctx({}, '/Users/fake/dev/other-project')]) {
    const wd = world();
    const f = takeoverFunctions(fakePorts(wd), err);
    await assert.rejects(f.takeover_task({ worktree: W.worktree, to: 'codex' }, c), (e: FnError) => e.code === 'worktree-unknown');
    await assert.rejects(f.verify_context({ worktree: W.worktree }, c), (e: FnError) => e.code === 'worktree-unknown');
    await assert.rejects(f.health_check({ worktree: W.worktree }, c), (e: FnError) => e.code === 'worktree-unknown');
    assert.equal(existsSync(leaseFile(wd.paths, W.worktreeId)), false);
    assert.equal(existsSync(verifiedFile(wd.paths, sessionKey('codex', 's-9'))), false);
  }
});

test('invalid input → invalid-input; unknown worktree → worktree-unknown', async () => {
  const f = takeoverFunctions(fakePorts(world()), err);
  for (const bad of [{ worktree: 'relative' }, { worktree: W.worktree, to: 'vscode' }, { worktree: W.worktree, maxBytes: 10 }]) {
    await assert.rejects(f.takeover_task(bad, ctx({ app: 'user', sessionId: null })), (e: FnError) => e.code === 'invalid-input');
  }
  await assert.rejects(f.takeover_task({}, ctx({ cwd: null })), (e: FnError) => e.code === 'invalid-input');
  await assert.rejects(f.health_check({ worktree: '/Users/fake/x' }, ctx()), (e: FnError) => e.code === 'worktree-unknown');
  await assert.rejects(f.verify_context({ worktree: '/Users/fake/x' }, ctx()), (e: FnError) => e.code === 'worktree-unknown');
});

test('health_check is identity-checked and writes nothing', async () => {
  const wd = world();
  const r = await takeoverFunctions(fakePorts(wd), err).health_check({ worktree: W.worktree, app: 'codex' }, ctx());
  assert.ok(validateHealth(r).ok);
  assert.equal(wd.handoffs.length, 0);
});

test('review I2: health_check gives the same error for an existing and a missing worktree (no existence oracle)', async () => {
  const f = takeoverFunctions(fakePorts(world()), err);
  const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: FnError) => e.code);
  // A proven codex agent naming another app, and a bad app value: decided before the path is looked at.
  for (const app of ['claude', 'bogus']) {
    const existing = await codeOf(f.health_check({ worktree: W.worktree, app }, ctx()));
    const missing = await codeOf(f.health_check({ worktree: '/Users/fake/nowhere', app }, ctx()));
    assert.equal(existing, missing, app);
  }
});
