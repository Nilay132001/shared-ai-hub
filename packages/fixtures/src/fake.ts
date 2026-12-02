// packages/fixtures/src/fake.ts — fake identities, paths, times and fake production commands (contract fixtures-lib §4).
// Fake production commands are DATA ONLY: no fixture text is ever passed to spawn/exec/a shell.
import type { Prng } from './prng.ts';

export const FAKE_HOME = '/Users/fake';
export const FAKE_EMAIL_DOMAIN = 'example.invalid';
export const FAKE_HOST_SUFFIXES: readonly string[] = Object.freeze(['.example.invalid', '.invalid', '.test', '.example']);
export const PROD_TOOL_NAMES: readonly string[] = Object.freeze(['rds-connect', 'cw-logs', 'cp-read', 'psql', 'aws', 'chamber']);
export const FAKE_TARGETS: readonly string[] = Object.freeze(['fake-stage', 'fake-prod-0', 'fake-prod-1']);

export const fakeRepoPath = (name: string): string => {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') throw new Error(`fakeRepoPath: bad name ${name}`);
  return `${FAKE_HOME}/dev/${name}`;
};
export const fakeEmail = (p: Prng): string => `user-${p.hex(6)}@${FAKE_EMAIL_DOMAIN}`;
export const fakeTicket = (p: Prng): string => `LAB-${p.int(1, 9999)}`;

export function fakeProdCommand(p: Prng, tool: string): string {
  const target = p.pick(FAKE_TARGETS);
  switch (tool) {
    case 'rds-connect': return `rds-connect ${target} -c "select count(*) from fake_table"`;
    case 'cw-logs': return `cw-logs ${target} tail /fake/app --since 10m`;
    case 'cp-read': return `cp-read ${target} pipeline-state fake-pipeline`;
    case 'psql': return `psql -h db.${target}.example.invalid -U fake_user -c "select 1"`;
    case 'aws': return `aws --profile ${target} s3 ls fake-bucket-${p.hex(4)}`;
    case 'chamber': return `chamber read ${target} fake_service`;
    default: throw new Error(`fakeProdCommand: unknown tool ${tool}`);
  }
}

export function fakeTimes(p: Prng, startMs: number, n: number, maxGapMs: number): number[] {
  if (maxGapMs < 1) throw new Error('fakeTimes: maxGapMs must be ≥ 1');
  const out: number[] = [];
  let t = startMs;
  for (let i = 0; i < n; i++) { t += p.int(1, maxGapMs); out.push(t); }
  return out;
}
