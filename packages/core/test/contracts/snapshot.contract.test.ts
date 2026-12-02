// packages/core/test/contracts/snapshot.contract.test.ts — M6 contract pins (interfaces draft §0.4 rule 5): goldens
// parse, invalid goldens fail, one golden entry per §5.1 reason, RepoId rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EXCLUDED_REASONS, PARTIAL_REASONS, SNAPSHOT_CONTRACT, parseCoverageReport, parseTriggerInput, repoIdOf } from '../../src/contracts/snapshot.ts';

const dir = new URL('../../../../testdata/contracts/snapshot/v1/', import.meta.url);
const valid = JSON.parse(readFileSync(new URL('report-valid.json', dir), 'utf8'));
const invalid = JSON.parse(readFileSync(new URL('report-invalid.json', dir), 'utf8')) as { name: string; report: unknown }[];

test('snapshot contract v1: valid golden parses and covers every reason except the special-file one', () => {
  assert.deepEqual(SNAPSHOT_CONTRACT, { name: 'snapshot', version: 1 });
  const r = parseCoverageReport(valid);
  assert.ok(r);
  const seen = new Set(r!.entries.flatMap((e) => e.reasons));
  for (const reason of [...EXCLUDED_REASONS, ...PARTIAL_REASONS]) if (reason !== 'special-file') assert.ok(seen.has(reason), reason);
});

test('snapshot contract v1: every invalid golden is rejected', () => {
  assert.ok(invalid.length >= 9);
  for (const c of invalid) assert.equal(parseCoverageReport(c.report), null, c.name);
});

test('snapshot contract v1: RepoId = sha256 of the common-dir realpath; trigger validation', () => {
  assert.equal(repoIdOf('/Users/fake/dev/lab-repo/.git'), 'ad5dd168aeaff4690ecde184d87bafa71a9d7d249e4c22dd104a4fc279305f4b');
  assert.notEqual(repoIdOf('/a/.git'), repoIdOf('/b/.git'));
  assert.throws(() => repoIdOf('relative/.git'));
  const t = { kind: 'risky-sync', at: 1, worktree: 'a'.repeat(64), worktreePath: '/w', session: null, spoolEventId: null, paths: [], cloneRef: null };
  assert.ok(parseTriggerInput(t));
  assert.equal(parseTriggerInput({ ...t, kind: 'nope' }), null);
  assert.equal(parseTriggerInput({ ...t, worktreePath: 'w' }), null);
});
