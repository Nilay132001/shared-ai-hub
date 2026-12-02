// packages/daemon/test/attribution/revert-conflict.test.ts — M7 Tasks 7.3 and 7.4 (pure parts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttributionSource } from '../../../core/src/contracts/attribution.ts';
import { detectRevert } from '../../src/attribution/revert.ts';
import { detectConflict } from '../../src/attribution/conflict.ts';

const E = 'e'.repeat(64) as never;
const claude: AttributionSource = { kind: 'agent-edit-tool', app: 'claude', sessionId: 's-1', spoolEventId: E, tool: 'Edit' };
const codex: AttributionSource = { kind: 'agent-shell-window', app: 'codex', sessionId: 'c-1', spoolEventId: E, tool: 'exec_command' };
const unknown: AttributionSource = { kind: 'unknown' };
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const snap = (at: number, blob: string) => ({ at, blob, snapshot: `01ARZ3NDEKTSV4RRFFQ69G5F${String(at).padStart(2, '0')}`, snapshotAt: at, source: null });
const att = (at: number, blob: string | null, source: AttributionSource) => ({ at, blob, snapshot: null, snapshotAt: null, source });

test('editor undo / Claude rewind: content back to an older snapshot after an agent changed it → revert alert', () => {
  const r = detectRevert({ at: 30, blob: A, source: unknown }, [snap(10, A), att(20, B, claude)]);
  assert.deepEqual(r, { snapshot: snap(10, A).snapshot, snapshotAt: 10, overwrote: claude });
});

test('an agent undoing someone else\'s change (Codex undo of a Claude edit) → revert', () => {
  assert.equal(detectRevert({ at: 30, blob: A, source: codex }, [snap(10, A), att(20, B, claude)])?.overwrote, claude);
});

test('an agent reverting its own change, or the user undoing their own edit, is not an alert', () => {
  assert.equal(detectRevert({ at: 30, blob: A, source: claude }, [snap(10, A), att(20, B, claude)]), null);
  assert.equal(detectRevert({ at: 30, blob: A, source: unknown }, [snap(10, A), att(20, B, unknown)]), null);
});

test('no older snapshot with that content, removed files, or no intervening change → no revert', () => {
  assert.equal(detectRevert({ at: 30, blob: C, source: unknown }, [snap(10, A), att(20, B, claude)]), null);
  assert.equal(detectRevert({ at: 30, blob: null, source: unknown }, [snap(10, A), att(20, B, claude)]), null);
  assert.equal(detectRevert({ at: 30, blob: A, source: unknown }, [snap(10, A)]), null);
  assert.equal(detectRevert({ at: 30, blob: A, source: unknown }, [snap(10, A), att(40, B, claude)]), null);   // future ignored
});

test('the newest matching snapshot is reported', () => {
  const r = detectRevert({ at: 50, blob: A, source: unknown }, [snap(10, A), att(20, B, claude), snap(30, A), att(40, C, codex)]);
  assert.equal(r?.snapshotAt, 30);
  assert.equal(r?.overwrote, codex);
});

test('conflict: two distinct sources on one path within the window', () => {
  assert.deepEqual(detectConflict({ at: 100_000, source: codex }, [{ at: 60_000, source: claude }], 60_000), { otherSources: [claude], windowMs: 60_000 });
  assert.equal(detectConflict({ at: 100_000, source: codex }, [{ at: 39_999, source: claude }], 60_000), null);
});

test('conflict: same session twice, or two unknowns, is not a conflict; distinct sources are listed once', () => {
  const claude2: AttributionSource = { ...claude, tool: 'Write' };
  assert.equal(detectConflict({ at: 10, source: claude }, [{ at: 5, source: claude2 }]), null);
  assert.equal(detectConflict({ at: 10, source: unknown }, [{ at: 5, source: unknown }]), null);
  const r = detectConflict({ at: 10, source: unknown }, [{ at: 9, source: claude }, { at: 8, source: claude2 }, { at: 7, source: codex }]);
  assert.deepEqual(r?.otherSources, [claude, codex]);
});
