// packages/core/test/security/layers.test.ts — Task 5.8: layer declarations and the isolation label truth table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { App } from '../../src/types.ts';
import type { Layer, LayerStatus, ProjectLayersV1 } from '../../src/security/layers.ts';
import { isolationLabel, layerReport, LAYERS, parseLayersFile } from '../../src/security/layers.ts';
import { SECRET } from './helpers.ts';

const APPS: App[] = ['claude', 'codex', 'cursor'];
const st = (layer: Layer, app: App | null, status: LayerStatus['status'] = 'active', evidence = 'checked by 9.9'): LayerStatus =>
  ({ layer, app, status, checkedAt: 1, evidence });
const proj = (required: Layer[], observed: LayerStatus[]): ProjectLayersV1 => ({ v: 1, projectRoot: SECRET, required, observed });

test('not restricted → not-restricted, whatever the layers', () => {
  assert.equal(isolationLabel(proj([], []), 'internal', APPS), 'not-restricted');
  assert.equal(isolationLabel(proj([], []), 'open', APPS), 'not-restricted');
});

test('hooks alone (L1, L4) is never isolated', () => {
  const p = proj(['L1-hooks', 'L4-hub-controls'], [st('L1-hooks', null), st('L4-hub-controls', null)]);
  assert.equal(isolationLabel(p, 'restricted', APPS), 'hooks-only (not isolated)');
});

test('L3 OS isolation active for all apps → isolated; missing or unknown → hooks-only', () => {
  const req: Layer[] = ['L1-hooks', 'L3-os-isolation', 'L4-hub-controls'];
  const all = [st('L1-hooks', null), st('L3-os-isolation', null), st('L4-hub-controls', null)];
  assert.equal(isolationLabel(proj(req, all), 'restricted', APPS), 'isolated');
  assert.equal(isolationLabel(proj(req, [all[0], st('L3-os-isolation', null, 'missing'), all[2]]), 'restricted', APPS), 'hooks-only (not isolated)');
  assert.equal(isolationLabel(proj(req, [all[0], st('L3-os-isolation', null, 'unknown'), all[2]]), 'restricted', APPS), 'hooks-only (not isolated)');
  assert.equal(isolationLabel(proj(req, [all[0], st('L3-os-isolation', null, 'active', 'declared only'), all[2]]), 'restricted', APPS),
    'hooks-only (not isolated)', '"declared only" never counts as active');
});

test('L2 is per app; Cursor L2 is BLOCKED (always unknown), so L2 alone cannot isolate a project Cursor can open', () => {
  const req: Layer[] = ['L1-hooks', 'L2-app-controls'];
  const obs = [st('L1-hooks', null), st('L2-app-controls', 'claude'), st('L2-app-controls', 'codex'), st('L2-app-controls', 'cursor')];
  assert.equal(isolationLabel(proj(req, obs), 'restricted', ['claude', 'codex']), 'isolated');
  assert.equal(isolationLabel(proj(req, obs), 'restricted', APPS), 'hooks-only (not isolated)');
  assert.equal(isolationLabel(proj(req, obs.slice(0, 2)), 'restricted', ['claude', 'codex']), 'hooks-only (not isolated)', 'codex L2 missing');
});

test('full truth table: isolated iff every required layer active per app and an L2/L3 layer is required and active', () => {
  const statuses: LayerStatus['status'][] = ['active', 'missing', 'unknown'];
  let isolated = 0;
  for (let mask = 0; mask < 16; mask++) {
    const required = LAYERS.filter((_, i) => mask & (1 << i));
    for (const s1 of statuses) for (const s2 of statuses) for (const s3 of statuses) {
      const observed = [st('L1-hooks', null, s1), st('L2-app-controls', 'claude', s2), st('L2-app-controls', 'codex', s2),
        st('L3-os-isolation', null, s3), st('L4-hub-controls', null, 'active')];
      const label = isolationLabel(proj(required, observed), 'restricted', ['claude', 'codex']);
      const act: Record<Layer, boolean> = { 'L1-hooks': s1 === 'active', 'L2-app-controls': s2 === 'active', 'L3-os-isolation': s3 === 'active', 'L4-hub-controls': true };
      const want = required.every((l) => act[l]) && required.some((l) => (l === 'L2-app-controls' || l === 'L3-os-isolation') && act[l]);
      assert.equal(label, want ? 'isolated' : 'hooks-only (not isolated)', `${required.join('+')} ${s1}/${s2}/${s3}`);
      if (want) isolated++;
      const report = layerReport(proj(required, observed), 'restricted', APPS);
      assert.doesNotMatch(report, /protected/i);
    }
  }
  assert.ok(isolated > 0);
});

test('report: one line per layer (L2 per app), Cursor L2 marked BLOCKED, never the word "protected"', () => {
  const r = layerReport(proj(['L1-hooks'], [st('L1-hooks', null)]), 'restricted', APPS);
  assert.equal(r.split('\n').length, 1 + 3 + 1 + 1 + 1);
  assert.match(r, /L2-app-controls \[cursor\]: unknown \(optional\) \(BLOCKED/);
  assert.match(r, /isolation: hooks-only \(not isolated\)$/);
  assert.doesNotMatch(r, /protected/i);
});

test('config/layers.json is strict', () => {
  assert.ok(parseLayersFile(JSON.stringify({ v: 1, projects: [{ root: SECRET, required: ['L1-hooks', 'L3-os-isolation'] }] })).ok);
  for (const b of [{ v: 2, projects: [] }, { v: 1, projects: [{ root: 'rel', required: [] }] },
    { v: 1, projects: [{ root: SECRET, required: ['L5-magic'] }] }, { v: 1, projects: [{ root: SECRET, required: [], x: 1 }] },
    { v: 1, projects: [{ root: SECRET, required: [] }, { root: SECRET, required: [] }] }]) {
    assert.equal(parseLayersFile(JSON.stringify(b)).ok, false, JSON.stringify(b));
  }
});
