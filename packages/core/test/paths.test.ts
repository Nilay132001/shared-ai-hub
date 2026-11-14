// packages/core/test/paths.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_HUB_HOME, HUB_DIRS, HUB_STATE_DIRS, cloneDir, hubHome, hubPaths, leaseFile, packetFile, seenFile, taintFile, verifiedFile,
} from '../src/paths.ts';

const W = 'a'.repeat(64);
const K = 'b'.repeat(64);

test('default hub home is ~/Library/Application Support/AIHub', () => {
  assert.equal(DEFAULT_HUB_HOME, join(homedir(), 'Library', 'Application Support', 'AIHub'));
  assert.equal(hubHome({}), DEFAULT_HUB_HOME);
  assert.equal(hubHome({ AIHUB_HOME: '' }), DEFAULT_HUB_HOME);
});

test('AIHUB_HOME overrides, and must be absolute', () => {
  assert.equal(hubHome({ AIHUB_HOME: '/tmp/hub-x' }), '/tmp/hub-x');
  assert.throws(() => hubHome({ AIHUB_HOME: 'rel/hub' }), /absolute/);
});

test('hubPaths lays out the spec §5 tree, including state/ and the compiled policy, and creates nothing', () => {
  const p = hubPaths('/tmp/never-created-hub');
  assert.equal(p.projectsFile, '/tmp/never-created-hub/config/projects.toml');
  assert.equal(p.policyCompiled, '/tmp/never-created-hub/config/policy.compiled.json');
  assert.equal(p.dbFile, '/tmp/never-created-hub/db/aihub.sqlite');
  assert.equal(p.spoolFile, '/tmp/never-created-hub/spool/events.ndjson');
  assert.equal(p.state, '/tmp/never-created-hub/state');
  assert.equal(p.leases, '/tmp/never-created-hub/state/leases');
  assert.equal(p.seen, '/tmp/never-created-hub/state/seen');
  assert.equal(p.verified, '/tmp/never-created-hub/state/verified');
  assert.equal(p.taint, '/tmp/never-created-hub/state/taint');
  assert.deepEqual([...HUB_DIRS], ['config', 'spool', 'db', 'snapshots', 'clones', 'packets', 'audit', 'logs', 'state']);
  assert.deepEqual([...HUB_STATE_DIRS], ['state/leases', 'state/seen', 'state/verified', 'state/taint']);
  assert.throws(() => hubPaths('relative'), /absolute/);
  assert.equal(existsSync('/tmp/never-created-hub'), false);
});

test('per-item files take only hex ids and ulids, never raw app values', () => {
  const p = hubPaths('/h');
  assert.equal(leaseFile(p, W), `/h/state/leases/${W}.json`);
  assert.equal(seenFile(p, K), `/h/state/seen/${K}.json`);
  assert.equal(verifiedFile(p, K), `/h/state/verified/${K}.json`);
  assert.equal(taintFile(p, K), `/h/state/taint/${K}.json`);
  assert.equal(packetFile(p, W), `/h/packets/${W}.json`);
  assert.equal(cloneDir(p, K, '01ARZ3NDEKTSV4RRFFQ69G5FAV'), `/h/clones/${K}/01ARZ3NDEKTSV4RRFFQ69G5FAV`);
  for (const bad of ['../x', 'A'.repeat(64), 'a'.repeat(63), '']) {
    assert.throws(() => leaseFile(p, bad), /64 lowercase hex/);
    assert.throws(() => seenFile(p, bad), /64 lowercase hex/);
  }
  assert.throws(() => cloneDir(p, K, '../../etc'), /not a ulid/);
});
