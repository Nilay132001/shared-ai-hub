// packages/core/test/policy-fixture.test.ts — the golden compiled-policy fixture (read by the Swift hook tests) uses the
// same secret and restricted patterns as packages/core/src/pathclass.ts. The TypeScript writer arrives in M3/M5.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RESTRICTED_PATHS, DEFAULT_SECRET_PATTERNS } from '../src/pathclass.ts';

const golden = JSON.parse(readFileSync(fileURLToPath(new URL('../../../testdata/policy/golden.json', import.meta.url)), 'utf8'));

test('golden policy: schema keys and version', () => {
  assert.deepEqual(Object.keys(golden).sort(), ['denyClasses', 'editGate', 'leaseIdleMs', 'packetMaxBytes', 'productionTools',
    'projects', 'protectedBranches', 'restrictedPaths', 'riskyAction', 'riskyClasses', 'secretPatterns', 'staleCheck', 'staleMaxBytes', 'version']);
  assert.equal(golden.version, 1);
  assert.equal(golden.riskyAction, 'deny', 'decision 1: risky commands denied until snapshots/recovery exist');
  assert.equal(golden.editGate, false, 'decision 2: edit-gate enforcement stays off until M9 Take Over is verified');
  assert.equal(golden.staleCheck, true, 'decision 3: edits need a recorded read of the current version');
  assert.ok(golden.packetMaxBytes >= 1024 && golden.packetMaxBytes <= 65536, 'decision 6: packets ≤ 64 KB');
  assert.ok(!golden.denyClasses.includes('production-tool') && !golden.riskyClasses.includes('production-tool'),
    'decision 4: production tools are flagged, never denied for that reason');
});

test('golden policy patterns equal the TypeScript defaults', () => {
  assert.deepEqual(golden.secretPatterns, [...DEFAULT_SECRET_PATTERNS]);
  assert.deepEqual(golden.restrictedPaths, [...DEFAULT_RESTRICTED_PATHS]);
});
