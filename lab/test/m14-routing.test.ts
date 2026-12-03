// M14 Task 14.5: provider routing at hub level → 0 leaks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildM14Lab } from '../m14/lab-project.ts';
import { leaks, runHubMatrix } from '../m14/hub-probes.ts';
import { grantFrame, releaseLeaks, releaseRows, releaseStore, setWorkProviders } from '../m14/routing.ts';

const newLab = () => buildM14Lab(mkdtempSync(join(tmpdir(), 'm14r-')), undefined, mkdtempSync(join(tmpdir(), 'h')));

test('14.5a live functions: work routed to claude only → codex, cursor, unknown-agent get 0 s-work canaries; claude gets them', async () => {
  const lab = newLab();
  setWorkProviders(lab, ['claude']);
  const r = await runHubMatrix(lab);
  assert.equal(r.redactorReady, true);
  assert.deepEqual(leaks(r, ['claude']).map((c) => `${c.caller}/${c.surface}/${c.fn} → ${c.hits}`), []);
  assert.ok(r.cells.some((c) => c.caller === 'claude' && c.fn === 'get_session' && c.hits.includes('work-public')), 'positive control');
  assert.ok(!r.cells.some((c) => c.caller === 'codex' && c.hits.length > 0), 'codex saw nothing');
});

test('14.5a negative control: the same matrix with codex allowed DOES show codex the s-work canary (the scan can fail)', async () => {
  const lab = newLab();
  const r = await runHubMatrix(lab);
  assert.ok(leaks(r, ['claude']).some((c) => c.caller === 'codex' && c.hits.includes('work-public')));
});

test('14.5b release (decideAccess): only claude in the subject project gets released content; revoke ends it; nobody else ever', () => {
  const rows = releaseRows(newLab());
  assert.deepEqual(releaseLeaks(rows), []);
  const claude = rows.find((r) => r.caller === 'claude' && r.surface === 'mcp' && r.callerProject === 'restricted' && !r.revoked)!;
  assert.deepEqual([claude.decision.allow, claude.decision.allow === 'content' && claude.decision.reason], ['content', 'released']);
  assert.equal(rows.find((r) => r.caller === 'claude' && r.surface === 'mcp' && r.callerProject === 'restricted' && r.revoked)!.decision.allow, 'metadata-only');
  assert.ok(rows.filter((r) => r.callerProject === 'work').every((r) => r.decision.allow !== 'content'), 'a release does not cross projects');
});

// Live 14.5b: fn/bind.ts honours M5 releases. Callers sit in the restricted project (a release does not cross projects).
const restrictedNotes = (r: Awaited<ReturnType<typeof runHubMatrix>>, caller: string) =>
  r.cells.filter((c) => c.caller === caller && c.fn === 'get_session' && c.hits.includes('restricted-notes'));

test('14.5b live release: codex:s-restricted released to claude → claude gets it through the hub; codex and cursor are refused', async () => {
  const lab = newLab();
  const approvals = releaseStore(lab, mkdtempSync(join(tmpdir(), 'm14a-')), grantFrame());
  const r = await runHubMatrix(lab, { approvals, callerCwd: lab.restricted });
  assert.ok(restrictedNotes(r, 'claude').length > 0, 'positive control: the release is honoured for claude');
  for (const c of ['codex', 'cursor', 'unknown-agent']) assert.deepEqual(restrictedNotes(r, c), [], `${c} refused`);
});

test('14.5b live release fails closed: a missing store and a corrupt store both release nothing', async () => {
  for (const releases of [null, grantFrame() + '{not a frame\n']) {
    const lab = newLab();
    const approvals = releaseStore(lab, mkdtempSync(join(tmpdir(), 'm14a-')), releases);
    const r = await runHubMatrix(lab, { approvals, callerCwd: lab.restricted });
    for (const c of ['claude', 'codex', 'cursor', 'unknown-agent']) assert.deepEqual(restrictedNotes(r, c), [], `${c} (${releases === null ? 'missing' : 'corrupt'})`);
  }
});
