// hook-crosscheck.test.ts — 11.2 against the real M2 fast path: a lease written by LeaseService makes the built
// `aihub-hook` deny the second agent's edit with the M2 message, and not the holder's. Skips until M2's binary exists
// (swift build). Temp HOME and AIHUB_HOME only; no app is launched, no model is called.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { denyMessage, LeaseService } from '../../src/worktree/lease.ts';
import { labRepo, tempLab } from './helpers.ts';

const ROOT = new URL('../../../../', import.meta.url).pathname;
const BIN = ['swift/.build/release/aihub-hook', 'swift/.build/debug/aihub-hook'].map((p) => join(ROOT, p)).find(existsSync);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('M2 aihub-hook honours the lease M11 writes', { skip: BIN === undefined ? 'aihub-hook not built (M2)' : false }, () => {
  const lab = tempLab();
  const repo = realpathSync(labRepo(lab));
  const home = mkdtempSync(join(tmpdir(), 'aihub-home-'));
  const hub = join(home, 'hub');
  const leases = new LeaseService({ hubHome: hub, idleMs: 15 * 60 * 1000, now: Date.now, holderState: () => ({ lifecycle: 'active', interrupt: null }), suggest: () => null });
  assert.ok(leases.acquire(sha(repo), repo, { app: 'claude', sessionId: 'holder' }, 'session-start').granted);
  const edit = (app: string, session: string) => spawnSync(BIN!, ['--app', app, '--event', 'PreToolUse'], {
    env: { HOME: home, AIHUB_HOME: hub, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
    input: JSON.stringify({ session_id: session, cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Write',
      tool_input: { file_path: join(repo, 'new.txt'), content: 'x' } }),
  });
  const second = edit('codex', 'other');
  assert.equal(second.status, 2);
  assert.ok(second.stderr.includes(denyMessage('claude')), second.stderr);
  const holder = edit('claude', 'holder');
  assert.ok(!holder.stderr.includes('in use by'), holder.stderr);
});
