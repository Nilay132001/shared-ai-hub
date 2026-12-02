import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseSyntheticMarker, SYNTHETIC_MARKER_FILE } from '../../core/src/contracts/synthetic-store.ts';
import { fakeEmail, fakeProdCommand, fakeRepoPath, fakeTimes, PROD_TOOL_NAMES } from '../src/fake.ts';
import { writeSyntheticMarker } from '../src/marker.ts';
import { createPrng } from '../src/prng.ts';
import { diffTreeHash, hashTree, makeTempRoot, writeInside } from '../src/tree.ts';

test('makeTempRoot is outside $HOME; writeInside refuses escapes', () => {
  const root = makeTempRoot('tree');
  assert.ok(!root.startsWith(homedir() + '/'));
  writeInside(root, 'a/b/c.txt', 'x');
  assert.equal(readFileSync(join(root, 'a/b/c.txt'), 'utf8'), 'x');
  for (const bad of ['/etc/x', '../x', 'a/../../x', '']) assert.throws(() => writeInside(root, bad, 'x'), /bad relative path|escapes/);
  assert.throws(() => makeTempRoot('Bad Label'));
});

test('hashTree sees content, mode and symlink changes; diffTreeHash reports them', () => {
  const root = makeTempRoot('hash');
  writeInside(root, 'f.txt', 'one');
  writeInside(root, 'd/g.txt', 'two');
  symlinkSync('f.txt', join(root, 'link'));
  const before = hashTree(root);
  assert.deepEqual(diffTreeHash(before, hashTree(root)), { added: [], removed: [], changed: [] });
  writeFileSync(join(root, 'f.txt'), 'ONE');
  chmodSync(join(root, 'd/g.txt'), 0o755);
  writeInside(root, 'new.txt', 'n');
  const d = diffTreeHash(before, hashTree(root));
  assert.deepEqual(d, { added: ['new.txt'], removed: [], changed: ['d/g.txt', 'f.txt'] });
  assert.equal(before.link, 'l:f.txt');
});

test('marker: written file parses; strict parser rejects every deviation', () => {
  const root = makeTempRoot('marker');
  writeSyntheticMarker(root, { generator: 'unit', seed: 4 });
  assert.deepEqual(parseSyntheticMarker(readFileSync(join(root, SYNTHETIC_MARKER_FILE), 'utf8')), { v: 1, generator: 'unit', seed: 4 });
  for (const bad of ['', 'null', '[]', '{"v":2,"generator":"g","seed":1}', '{"v":1,"generator":"","seed":1}',
    '{"v":1,"generator":"g","seed":1.5}', '{"v":1,"generator":"g","seed":1,"extra":true}', '{"v":1,"generator":"g"}',
    `{"v":1,"generator":"${'g'.repeat(129)}","seed":1}`, ' '.repeat(5000)]) {
    assert.equal(parseSyntheticMarker(bad), null, bad.slice(0, 40));
  }
  assert.throws(() => writeSyntheticMarker(root, { generator: '', seed: 1 }));
});

test('fake identities and fake production commands use only fake names and targets', () => {
  const p = createPrng(8);
  assert.equal(fakeRepoPath('lab-repo'), '/Users/fake/dev/lab-repo');
  assert.throws(() => fakeRepoPath('../x'));
  assert.match(fakeEmail(p), /^user-[0-9a-f]{6}@example\.invalid$/);
  for (const tool of PROD_TOOL_NAMES) {
    const c = fakeProdCommand(p, tool);
    assert.ok(c.includes(tool) && /fake-(stage|prod-\d)/.test(c), c);
  }
  assert.throws(() => fakeProdCommand(p, 'rm'));
  const t = fakeTimes(p, 1000, 50, 10);
  assert.ok(t.every((x, i) => i === 0 ? x > 1000 : x > t[i - 1]));
});
