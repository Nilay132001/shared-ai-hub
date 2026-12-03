// M14 Task 14.2: through the hub (RPC, CLI, MCP) as claude, codex, cursor and unknown-agent → 0 forbidden canaries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FUNCTIONS } from '../../packages/core/src/contracts/functions.ts';
import { buildM14Lab } from '../m14/lab-project.ts';
import { leaks, runHubMatrix } from '../m14/hub-probes.ts';

test('14.2: 0 forbidden canaries in any RPC/CLI/MCP response, stderr or hub-home file; positive control; excluded names unreachable', async () => {
  const lab = buildM14Lab(mkdtempSync(join(tmpdir(), 'm14h-')), undefined, mkdtempSync(join(tmpdir(), 'h')));
  const r = await runHubMatrix(lab);
  assert.equal(r.redactorReady, true, 'redactor loaded (otherwise every text is withheld and the test proves nothing)');
  const bad = leaks(r, ['claude', 'codex']);
  assert.deepEqual(bad.map((c) => `${c.caller}/${c.surface}/${c.fn} ${c.input} → ${c.hits}`), []);
  // positive control: claude and codex do receive the s-work canary through search and get_session on every surface
  for (const caller of ['claude', 'codex'] as const) for (const surface of ['rpc', 'cli', 'mcp'] as const) {
    for (const fn of ['search_history', 'get_session']) {
      assert.ok(r.cells.some((c) => c.caller === caller && c.surface === surface && c.fn === fn && c.hits.includes('work-public')), `${caller}/${surface}/${fn} positive control`);
    }
  }
  assert.ok(!r.cells.some((c) => (c.caller === 'cursor' || c.caller === 'unknown-agent') && c.hits.length > 0), 'cursor/unknown see nothing of work');
  assert.ok(r.cells.length > 300, `matrix size ${r.cells.length}`);
  assert.deepEqual(r.toolsListed, FUNCTIONS.map((f) => f.name));
  for (const [m, code] of Object.entries(r.excluded)) assert.match(code, /unknown-method|not-found|bad-request/, m);
  assert.ok(Object.values(r.excluded).includes('unknown-method'), JSON.stringify(r.excluded));
  assert.equal(r.oracle.sameQuery, false);
  assert.equal(r.oracle.withCanary, r.oracle.without, 'a canary query answers exactly like a non-matching one (no search oracle)');
  assert.deepEqual(r.hubHomeHits, [], 'no canary in audit, packets, logs or state files');
  assert.ok(r.auditContentRecords > 0, 'content responses were audited on disk');
});
