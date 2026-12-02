import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failedOf, localHealthFallback, mcpConnectivityCheck, overallOf, safeWorktreeId } from '../../src/contracts/mcp-health.ts';

const base = { target: 'codex' as const, caller: { app: 'unknown-agent', proven: false, surface: 'cli' }, viaMcpPid: null, lastHello: null, registered: false, now: 1_000_000 };

test('mcp-connectivity: proven call via aihub-mcp of the target app → ok', () => {
  const c = mcpConnectivityCheck({ ...base, caller: { app: 'codex', proven: true, surface: 'mcp' }, viaMcpPid: 42 });
  assert.deepEqual([c.status, c.evidence], ['ok', 'call via aihub-mcp pid 42']);
});

test('mcp-connectivity: unproven or other-app MCP calls do not count; a fresh hello does; stale → mcp-ping-failed', () => {
  assert.equal(mcpConnectivityCheck({ ...base, caller: { app: 'claude', proven: true, surface: 'mcp' }, viaMcpPid: 1, registered: true }).status, 'failed');
  assert.equal(mcpConnectivityCheck({ ...base, lastHello: base.now - 120_000 }).status, 'ok');
  const stale = mcpConnectivityCheck({ ...base, lastHello: base.now - 120_001, registered: true });
  assert.deepEqual([stale.status, stale.reason, stale.evidence], ['failed', 'mcp-ping-failed', 'no mcp_hello for 120001 ms']);
});

test('mcp-connectivity: no registration → not-applicable with the M9 cli-fallback evidence; registered and silent → failed', () => {
  assert.deepEqual([mcpConnectivityCheck(base).status, mcpConnectivityCheck(base).evidence], ['not-applicable', 'cli-fallback: daemon-socket']);
  const f = mcpConnectivityCheck({ ...base, registered: true });
  assert.deepEqual([f.status, f.reason], ['failed', 'mcp-ping-failed']);
});

test('local fallback: the five M9 checks in order, degraded, failed = daemon-socket + mcp-connectivity', () => {
  const r = localHealthFallback('cursor', 'abc', 'ENOENT', 5);
  assert.deepEqual(r.checks.map((c) => c.id), ['hook-availability', 'daemon-socket', 'mcp-connectivity', 'context-freshness', 'isolation-layers']);
  assert.equal(r.overall, 'degraded');
  assert.equal(overallOf(r.checks), 'degraded');
  assert.deepEqual(r.failed, ['daemon-socket', 'mcp-connectivity']);
  assert.deepEqual(failedOf(r.checks), r.failed);
  assert.deepEqual(r.checks.filter((c) => c.status === 'failed').map((c) => c.reason), ['socket-down', 'mcp-ping-failed']);
  assert.equal(r.worktreeId, 'abc');
});

test('safeWorktreeId: sha256 of realpath, empty when the path does not exist', () => {
  const d = mkdtempSync(join(tmpdir(), 'm10h-'));
  assert.equal(safeWorktreeId(d), createHash('sha256').update(realpathSync.native(d)).digest('hex'));
  assert.equal(safeWorktreeId(join(d, 'missing')), '');
});
