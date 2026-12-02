// packages/daemon/test/snapshots/config-secret.test.ts — secret-pattern matching (M2 §3 floor list, case-insensitive,
// '/' patterns on the whole path) and the strict config/snapshots.json reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { DEFAULT_SECRET_PATTERNS, secretMatcher } from '../../src/snapshots/secret-match.ts';
import { DEFAULT_SNAPSHOT_CONFIG, SnapshotConfigError, loadSnapshotConfig, parseSnapshotConfig } from '../../src/snapshots/config.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';

test('secret patterns: built-in floor list always applies; basename vs whole-path patterns; case-insensitive', () => {
  const m = secretMatcher(['*.secret']);
  const yes = ['.env', 'a/.env.local', '.ENV', 'k/x.pem', 'id.key', 'id_rsa', 'id_ed25519.pub', 'credentials', 'aws/credentials.json',
    '.netrc', 'terraform.tfstate.backup', 'home/.docker/config.json', '.kube/config', 'x.SECRET', 'service-account-prod.json', 'a/.git-credentials'];
  const no = ['env', 'src/environment.ts', 'pem.txt', 'keys/readme.md', 'docker/config.json', 'kube/config', 'credentialsx', 'notes.secrets'];
  for (const p of yes) assert.equal(m(p, `/Users/fake/dev/lab-repo/${p}`), true, p);
  for (const p of no) assert.equal(m(p, `/Users/fake/dev/lab-repo/${p}`), false, p);
  assert.ok(DEFAULT_SECRET_PATTERNS.length >= 25);
});

test('config/snapshots.json: missing → defaults; strict on unknown keys, types and version', () => {
  const dir = makeTempRoot('snapcfg');
  assert.deepEqual(loadSnapshotConfig(join(dir, 'none.json')), DEFAULT_SNAPSHOT_CONFIG);
  writeFileSync(join(dir, 'ok.json'), JSON.stringify({ v: 1, quotaRepoBytes: 1000, quotaTotalBytes: 4000, backupDir: '/Volumes/backup' }));
  assert.deepEqual(loadSnapshotConfig(join(dir, 'ok.json')), { quotaRepoBytes: 1000, quotaTotalBytes: 4000, backupDir: '/Volumes/backup' });
  for (const bad of ['[]', 'nope', '{"v":2}', '{"v":1,"extra":1}', '{"v":1,"quotaRepoBytes":-1}', '{"v":1,"backupDir":"rel"}',
    '{"v":1,"quotaRepoBytes":5000,"quotaTotalBytes":10}']) {
    assert.throws(() => parseSnapshotConfig(bad), SnapshotConfigError, bad);
  }
});
