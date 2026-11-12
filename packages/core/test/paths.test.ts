// packages/core/test/paths.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_HUB_HOME, HUB_DIRS, hubHome, hubPaths } from '../src/paths.ts';

test('default hub home is ~/Library/Application Support/AIHub', () => {
  assert.equal(DEFAULT_HUB_HOME, join(homedir(), 'Library', 'Application Support', 'AIHub'));
  assert.equal(hubHome({}), DEFAULT_HUB_HOME);
});

test('AIHUB_HOME overrides, and must be absolute', () => {
  assert.equal(hubHome({ AIHUB_HOME: '/tmp/hub-x' }), '/tmp/hub-x');
  assert.throws(() => hubHome({ AIHUB_HOME: 'rel/hub' }), /absolute/);
});

test('hubPaths lays out the spec §5 tree and creates nothing', () => {
  const p = hubPaths('/tmp/never-created-hub');
  assert.equal(p.projectsFile, '/tmp/never-created-hub/config/projects.toml');
  assert.equal(p.dbFile, '/tmp/never-created-hub/db/aihub.sqlite');
  assert.deepEqual([...HUB_DIRS], ['config', 'spool', 'db', 'snapshots', 'clones', 'packets', 'audit', 'logs']);
  assert.throws(() => hubPaths('relative'), /absolute/);
});
