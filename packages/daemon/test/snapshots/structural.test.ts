// packages/daemon/test/snapshots/structural.test.ts — source-level guarantees: the engine never runs a git command that
// writes the source repo's index or working tree outside restore; fixtures keep child_process to git-trees.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const src = new URL('../../src/snapshots/', import.meta.url);
const files = readdirSync(src).filter((f) => f.endsWith('.ts'));

/** Every git call in a source file, with its full argument text (balanced parentheses, review M6). */
function gitCalls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(?:gitSync|gitText|gitStream|storeGit)\(/g)) {
    let depth = 0; let i = m.index! + m[0].length - 1;
    for (; i < text.length; i++) { if (text[i] === '(') depth++; else if (text[i] === ')' && --depth === 0) break; }
    out.push(text.slice(m.index!, i + 1));
  }
  return out;
}
const fileText = (f: string) => readFileSync(new URL(f, src), 'utf8');

test('structural: no git subcommand that writes a worktree or its index in the snapshot engine', () => {
  let calls = 0;
  for (const f of files) {
    for (const call of gitCalls(fileText(f))) {
      calls++;
      for (const bad of ['add', 'status', 'stash', 'checkout', 'reset', 'commit', 'clean', 'rm', 'restore', 'switch', 'merge']) {
        assert.equal(call.includes(`'${bad}'`), false, `${f}: git ${bad} in ${call.slice(0, 100)}`);
      }
    }
  }
  assert.ok(calls >= 40, `inspected ${calls} git calls`);
});

test('structural: every git call names its repo: SOURCE_FLAGS (source) or --git-dir (store) or init/bundle/storeGit', () => {
  for (const f of files.filter((x) => x !== 'git.ts')) {
    for (const call of gitCalls(fileText(f))) {
      if (call.startsWith('storeGit(') || call.startsWith('gitStream(')) { if (call.startsWith('gitStream(')) assert.match(call, /'--git-dir'/, `${f}: ${call.slice(0, 80)}`); continue; }
      const args = call.slice(call.indexOf('[') + 1);
      assert.ok(/^\.\.\.SOURCE_FLAGS|^'--git-dir'|^'init'|^'bundle'/.test(args), `${f}: git call without SOURCE_FLAGS/--git-dir: ${call.slice(0, 80)}`);
      if (args.startsWith("'--git-dir'") || args.startsWith("'init'") || args.startsWith("'bundle'")) assert.match(call, /STORE_ENV|env\b/, `${f}: store call without STORE_ENV: ${call.slice(0, 80)}`);
    }
  }
});

test('structural: index-writing git calls (read-tree, update-index, write-tree, checkout-index) always use a private GIT_INDEX_FILE (review M6)', () => {
  for (const f of files) {
    const text = fileText(f);
    const envDefs = [...text.matchAll(/const env = ([^;]*);/g)].map((m) => m[1]);
    for (const call of gitCalls(text)) {
      if (!/'(read-tree|update-index|write-tree|checkout-index)'/.test(call)) continue;
      assert.match(call, /\benv\b/, `${f}: ${call.slice(0, 80)} has no env`);
      assert.ok(envDefs.length > 0 && envDefs.every((d) => d.includes('GIT_INDEX_FILE')), `${f}: every env used with index commands sets GIT_INDEX_FILE`);
    }
  }
});

test('structural: product snapshot code never creates temp dirs in $TMPDIR (review I9)', () => {
  for (const f of files) {
    const text = fileText(f);
    assert.equal(/mkdtemp|tmpdir\(/.test(text), false, f);
  }
});

test('structural: only packages/fixtures/src/git-trees.ts imports node:child_process among fixtures; no Math.random in fixtures', () => {
  const fx = new URL('../../../fixtures/src/', import.meta.url);
  for (const f of readdirSync(fx).filter((x) => x.endsWith('.ts'))) {
    const text = readFileSync(new URL(f, fx), 'utf8');
    if (f !== 'git-trees.ts') assert.equal(text.includes('node:child_process'), false, f);
    assert.equal(text.includes('Math.random'), false, f);
  }
});

test('structural: human-only actions never reach the socket (m10-functions §5)', () => {
  const text = readFileSync(new URL('service.ts', src), 'utf8');
  const block = text.slice(text.indexOf('const rpc: Record<string, SnapshotRpcHandler> = {'), text.indexOf('return {', text.indexOf('const rpc: Record')));
  assert.ok(block.length > 500, 'found the rpc map');
  for (const bad of ['engine.pin', 'engine.unpin', 'engine.preview', 'engine.restore', 'engine.previewClone', 'engine.restoreClone', 'human.ts', 'releaseTaskPins']) {
    assert.equal(block.includes(bad), false, `socket rpc uses ${bad}`);
  }
  assert.equal(text.includes("from './human.ts'"), false);
});
