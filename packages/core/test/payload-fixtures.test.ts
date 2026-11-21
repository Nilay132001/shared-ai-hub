// packages/core/test/payload-fixtures.test.ts — testdata/payloads is exactly what scripts/gen-payloads.ts builds from the
// M0 shapes, and holds only fake values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PAYLOAD_DIR, buildFixtures, observedShapes } from '../../../scripts/gen-payloads.ts';
import { shapeOf } from '../../../lab/lib/extract.ts';

const committed = (): string[] =>
  readdirSync(PAYLOAD_DIR).flatMap((app) => readdirSync(join(PAYLOAD_DIR, app)).map((f) => `${app}/${f}`)).sort();

test('committed fixtures equal a fresh generation (run: node scripts/gen-payloads.ts --write)', () => {
  const fresh = buildFixtures();
  assert.deepEqual(committed(), Object.keys(fresh).sort());
  for (const [name, text] of Object.entries(fresh)) assert.equal(readFileSync(join(PAYLOAD_DIR, name), 'utf8'), text, name);
});

test('every M0-observed event has a fixture, per tool for tool events', () => {
  const names = committed();
  for (const [key, o] of observedShapes()) {
    const [app, event] = key.split('/');
    if (/^(pre|post)ToolUse$/i.test(event)) for (const t of o.tools) assert.ok(names.includes(`${app}/${event}.${t}.json`), `${key} ${t}`);
    else assert.ok(names.includes(`${app}/${event}.json`), key);
  }
  for (const must of ['claude/PreToolUse.Bash.json', 'claude/PreToolUse.Edit.json', 'claude/SessionStart.json',
    'codex/PreToolUse.Bash.json', 'codex/SessionStart.json', 'codex/PostModelRequest.json']) assert.ok(names.includes(must), must);
});

test('each fixture uses only keys M0 observed for that event (no invented keys)', () => {
  const shapes = observedShapes();
  for (const name of committed()) {
    const [app, file] = name.split('/');
    const event = file.split('.')[0];
    const allowed = shapes.get(`${app}/${event}`)!.shape;
    for (const s of shapeOf(JSON.parse(readFileSync(join(PAYLOAD_DIR, name), 'utf8')))) {
      assert.ok(allowed.has(s), `${name}: ${s} not in the M0 shape`);
    }
  }
});

test('values are fake: no real home, no canary, no token-shaped string', () => {
  for (const name of committed()) {
    const text = readFileSync(join(PAYLOAD_DIR, name), 'utf8');
    assert.doesNotMatch(text, /\/Users\/(?!fake\/)/, name);
    assert.doesNotMatch(text, /LAB_CANARY|gh[pousr]_|sk-|AKIA|xox[abprse]-/, name);
  }
});
