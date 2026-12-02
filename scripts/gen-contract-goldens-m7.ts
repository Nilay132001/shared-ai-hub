// scripts/gen-contract-goldens-m7.ts — writes testdata/contracts/fswatch/v1/messages.json (M7 Task 7.0).
// Re-run only when the contract version changes: node scripts/gen-contract-goldens-m7.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { encodeFrame } from '../packages/core/src/frame.ts';

const W = '990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad';
const valid: [string, object][] = [
  ['hello', { v: 1, t: 'hello', helperVersion: '0.7.0', pid: 4242 }],
  ['watching', { v: 1, t: 'watching', worktree: W, deviceUuid: '6B29FC40-CA47-1067-B31D-00DD010662DA', currentEventId: '18446744073709551000' }],
  ['batch', { v: 1, t: 'batch', worktree: W, seq: 1, eventIdFrom: '18446744073709551000', eventIdTo: '18446744073709551615', at: 1700000000000,
    changes: [{ path: '.git/HEAD', flags: ['modified', 'is-file', 'git-meta'] }, { path: 'src/ünïcode "q".ts', flags: ['created', 'modified', 'is-file'] }],
    coalesced: 7, part: 1, parts: 1 }],
  ['must-rescan-overflow', { v: 1, t: 'must-rescan', worktree: W, seq: 2, path: '', reason: 'overflow', eventIdTo: '99' }],
  ['must-rescan-subdir', { v: 1, t: 'must-rescan', worktree: W, seq: 3, path: 'build/out', reason: 'must-scan-subdirs', eventIdTo: null }],
  ['error', { v: 1, t: 'error', worktree: null, code: 'bad-command', message: 'unknown t' }],
  ['heartbeat', { v: 1, t: 'heartbeat', at: 1700000010000 }],
  ['bye', { v: 1, t: 'bye' }],
];
const commands: [string, object][] = [
  ['watch', { v: 1, t: 'watch', worktree: W, root: '/Users/fake/dev/lab-repo', sinceEventId: '123456789012345678' }],
  ['watch-now', { v: 1, t: 'watch', worktree: W, root: '/Users/fake/dev/lab-repo', sinceEventId: null }],
  ['unwatch', { v: 1, t: 'unwatch', worktree: W }],
  ['shutdown', { v: 1, t: 'shutdown' }],
];
const out = {
  messages: valid.map(([name, value]) => ({ name, value, line: encodeFrame(value) })),
  commands: commands.map(([name, value]) => ({ name, value, line: encodeFrame(value) })),
};
mkdirSync(new URL('../testdata/contracts/fswatch/v1/', import.meta.url), { recursive: true });
writeFileSync(new URL('../testdata/contracts/fswatch/v1/messages.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${out.messages.length} messages, ${out.commands.length} commands`);
