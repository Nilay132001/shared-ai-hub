// packages/daemon/test/ledger/fixtures.ts — synthetic normalised records per app (fake data only), a temp DB and
// a deterministic clock for M8 tests.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db.ts';
import { LedgerStore } from '../../src/ledger/store.ts';
import type { ExtractContext, ExtractRecord } from '../../src/ledger/extract.ts';
import type { TaskId, Ulid } from '../../../core/src/types.ts';

export const R = 'r'.repeat(64), W = 'w'.repeat(64);
let n = 0;
export const newId = (): Ulid => `01JC${String(++n).padStart(22, '0')}` as Ulid;
export function clock(start = 1_700_000_000_000) { let t = start; return { now: () => ++t, newId }; }

export function db() {
  const base = mkdtempSync(join(tmpdir(), 'aihub-m8-'));
  const file = join(base, 'aihub.sqlite');
  const d = openDb(file);
  const released: [string, number][] = [];
  const store = new LedgerStore(d, { releaseTaskPins: (t, at) => { released.push([t, at]); } });
  return { d, file, store, released, done: () => { d.close(); rmSync(base, { recursive: true, force: true }); } };
}

export function ctx(task: TaskId, over: Partial<ExtractContext> = {}): ExtractContext {
  return { task, now: 1_700_000_100_000, newId, redact: (s) => s.replace(/LAB_FAKE_TOKEN_[A-Z0-9]+/g, '[REDACTED]'), contentAllowed: true, ...over };
}

const r = (p: Partial<ExtractRecord> & Pick<ExtractRecord, 'id' | 'app' | 'kind'>): ExtractRecord =>
  ({ sessionId: p.app === 'claude' ? 's-1' : p.app === 'codex' ? 'c-1' : 'u-1', at: 1_700_000_000_000, text: null, tool: null, result: null, plan: null, tainted: false, output: null, ...p });

/** Claude: prompt, ExitPlanMode plan, Edit, Bash `npm test` with exit code 1. */
export const claudeRecords: ExtractRecord[] = [
  r({ id: 'c1', app: 'claude', kind: 'user_prompt', text: 'Fix the login retry for LAB-123. Token LAB_FAKE_TOKEN_ABC1 is fake.' }),
  r({ id: 'c2', app: 'claude', kind: 'plan', plan: { format: 'claude-exitplan', path: null, steps: [{ text: 'Add retry', status: null }, { text: 'Run tests', status: null }] } }),
  r({ id: 'c3', app: 'claude', kind: 'tool_call', tool: { toolUseId: 'tu1', name: 'Edit', command: null, paths: ['/Users/fake/dev/lab-repo/src/app.ts'] } }),
  r({ id: 'c4', app: 'claude', kind: 'tool_result', result: { toolUseId: 'tu1', exitCode: null, isError: false, interrupted: false, testSummary: null } }),
  r({ id: 'c5', app: 'claude', kind: 'tool_call', tool: { toolUseId: 'tu2', name: 'Bash', command: 'npm test', paths: [] } }),
  r({ id: 'c6', app: 'claude', kind: 'tool_result', result: { toolUseId: 'tu2', exitCode: 1, isError: true, interrupted: false, testSummary: null },
    output: '> lab@1.0.0 test\n> mocha\n\n  12 passing (40ms)\n  1 failing\n\n  1) login retry:\n     AssertionError: expected 3\n' }),
  r({ id: 'c7', app: 'claude', kind: 'assistant_text', text: 'Done.' }),
];
/** Codex: prompt, update_plan with statuses, exec_command `pytest -q` exit 0, apply_patch. */
export const codexRecords: ExtractRecord[] = [
  r({ id: 'x1', app: 'codex', kind: 'user_prompt', text: 'Continue LAB-123 where Claude stopped.' }),
  r({ id: 'x2', app: 'codex', kind: 'plan', plan: { format: 'codex-update_plan', path: null, steps: [{ text: 'Add retry', status: 'completed' }, { text: 'Run tests', status: 'in_progress' }, { text: 'Docs', status: 'pending' }] } }),
  r({ id: 'x3', app: 'codex', kind: 'tool_call', tool: { toolUseId: 'cx1', name: 'exec_command', command: 'cd lab && python3 -m pytest -q', paths: [] } }),
  r({ id: 'x4', app: 'codex', kind: 'tool_result', result: { toolUseId: 'cx1', exitCode: 0, isError: false, interrupted: false, testSummary: null },
    output: '..............                                   [100%]\n14 passed in 0.12s\n' }),
];
/** Cursor: `.plan.md` plan, run_terminal_cmd test with no output recorded (Cursor transcripts lack tool output). */
export const cursorRecords: ExtractRecord[] = [
  r({ id: 'u1', app: 'cursor', kind: 'user_prompt', text: 'Finish the docs step.' }),
  r({ id: 'u2', app: 'cursor', kind: 'plan', plan: { format: 'cursor-plan-md', path: '/Users/fake/.cursor-fake/plans/x.plan.md', steps: [{ text: 'Docs', status: null }] } }),
  r({ id: 'u3', app: 'cursor', kind: 'tool_call', tool: { toolUseId: 'k1', name: 'run_terminal_cmd', command: 'npx vitest run', paths: [] } }),
];
