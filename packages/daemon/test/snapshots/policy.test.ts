// packages/daemon/test/snapshots/policy.test.ts — review C2: the policy's `secretPatterns` reach the engine in aihubd
// (createSnapshotService) and in the CLI (engineForCli); an invalid policy refuses captures (no silent floor-only run).
// `standInValidate` mirrors only what M6 needs from M5's `validateCompiledPolicy` (the real one is injected in Task 6.11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { worktreeId } from '../../../core/src/ids.ts';
import { initRepo, testGitEnv } from '../../../fixtures/src/git-trees.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import { repoInfo } from '../../src/snapshots/store.ts';
import { engineForCli } from '../../src/snapshots/human.ts';
import { policySecretPatterns } from '../../src/snapshots/policy.ts';
import type { CompiledPolicyValidator } from '../../src/snapshots/policy.ts';
import { createSnapshotService } from '../../src/snapshots/service.ts';
import { storeGit } from '../../src/snapshots/store.ts';
import { M6_MIGRATIONS, makeEngine, must, trig } from './helpers.ts';

const standInValidate: CompiledPolicyValidator = (x) => {
  const o = x as { version?: unknown; secretPatterns?: unknown };
  return o && o.version === 1 && Array.isArray(o.secretPatterns) && o.secretPatterns.every((p) => typeof p === 'string')
    ? { ok: true, value: { secretPatterns: o.secretPatterns as string[] } } : { ok: false, error: 'invalid' };
};
const canary = 'LAB_CANARY_61_1';

function hubWithPolicy(body: string | null) {
  const made = makeEngine();
  mkdirSync(join(made.hub, 'config'), { recursive: true });
  if (body !== null) writeFileSync(join(made.hub, 'config', 'policy.compiled.json'), body);
  return made;
}

test('policy patterns: a custom pattern is excluded through the daemon service; its canary is in no store object', async () => {
  const cfg = makeTempRoot('polcfg');                    // the hub's config dir with a policy that adds one pattern
  writeFileSync(join(cfg, 'policy.compiled.json'), JSON.stringify({ version: 1, secretPatterns: ['*.lab-secret'] }));
  const { engine: eng } = makeEngine({ secretPatterns: policySecretPatterns(cfg, standInValidate) });
  const root = realpathSync.native(initRepo('pol-svc'));
  writeFileSync(join(root, 'token.lab-secret'), `${canary}\n`);
  writeFileSync(join(root, 'ok.txt'), 'fine\n');
  eng.catalog.db.prepare(`INSERT INTO events (id, at, app, session_id, event, worktree, tool, payload, source, source_offset, ingested_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('e'.repeat(64), 1, 'claude', 's', 'SessionStart', worktreeId(root), null, '{}', 'spool:events.ndjson', 0, 1);
  const svc = createSnapshotService({ engine: eng, db: eng.catalog.db });
  const caller = { identity: { app: 'claude', proven: true, sessionId: null }, callerProject: repoInfo(root).repoId };
  const res = { result: await svc.rpc['snapshots.capture']({ worktreePath: root }, { peer: null, connectionId: 1 }, caller) as { snapshot: string } };
  const report = (await eng.report(res.result.snapshot))!;
  assert.deepEqual(report.entries.find((e) => e.path === 'token.lab-secret')?.reasons, ['secret-pattern']);
  const row = eng.catalog.get(res.result.snapshot)!;
  assert.equal(storeGit(eng.storeDir(row.repoId), ['cat-file', '--batch-all-objects', '--batch']).includes(canary), false);
});

test('policy patterns: the CLI engine applies them too; an invalid policy refuses captures; a missing one means floors only', async () => {
  const { hub, engine } = hubWithPolicy(JSON.stringify({ version: 1, secretPatterns: ['*.lab-secret'] }));
  engine.catalog.db.close();
  const cli = engineForCli(hub, { migrations: M6_MIGRATIONS, gitEnv: testGitEnv(), validatePolicy: standInValidate, diskMode: () => 'normal' });
  const root = initRepo('pol-cli');
  writeFileSync(join(root, 'x.lab-secret'), `${canary}\n`);
  const r = must(await cli.engine.capture({ trigger: trig(root), pin: null, deadlineMs: null }));
  assert.equal(r.report.entries.find((e) => e.path === 'x.lab-secret')?.class, 'excluded');
  writeFileSync(join(hub, 'config', 'policy.compiled.json'), '{"version": 1, "secretPatterns": "oops"}');
  writeFileSync(join(root, 'y.txt'), 'y\n');
  const bad = await cli.engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!bad.ok && bad.error, 'policy-invalid');
  writeFileSync(join(hub, 'config', 'policy.compiled.json'), 'not json');
  const bad2 = await cli.engine.capture({ trigger: trig(root), pin: null, deadlineMs: null });
  assert.equal(!bad2.ok && bad2.error, 'policy-invalid');
  const none = policySecretPatterns(join(hub, 'no-such-config'), standInValidate);
  assert.deepEqual(none(), [], 'missing policy file → M2 default = floor list only (secretMatcher adds the floors)');
});
