// packages/daemon/test/fswatch/fake-helper.ts — scripted stand-in for aihub-fswatch (SCENARIO env var).
// echo:   on each watch → batch seq 1, garbage line, batch seq 3 (gap), must-rescan seq 4; on shutdown → bye, exit 0
// crash:  hello, then exit 1
// silent: hello, then nothing (until killed)
// parts:  first process: part 1 of 2 of a flush (eventIdTo 50), then exit 1; later processes behave like echo
import { encodeFrame, decodeFrame } from '../../../core/src/frame.ts';

const out = (o: object) => process.stdout.write(encodeFrame(o));
const scenario = process.env.SCENARIO ?? 'echo';
out({ v: 1, t: 'hello', helperVersion: 'fake', pid: process.pid });
if (scenario === 'crash') process.exit(1);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d: string) => {
  buf += d;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i + 1); buf = buf.slice(i + 1);
    const f = decodeFrame<{ t: string; worktree: string; sinceEventId: string | null }>(line);
    if (!f.ok) continue;
    const c = f.value;
    if (scenario === 'silent') continue;
    if (c.t === 'watch' && scenario === 'parts' && process.env.FIRST === '1') {
      out({ v: 1, t: 'batch', worktree: c.worktree, seq: 1, eventIdFrom: '40', eventIdTo: '50', at: 1, changes: [{ path: 'a.txt', flags: ['modified'] }], coalesced: 2, part: 1, parts: 2 });
      setTimeout(() => process.exit(1), 50);
      continue;
    }
    if (c.t === 'watch') {
      const w = c.worktree;
      out({ v: 1, t: 'watching', worktree: w, deviceUuid: '6B29FC40-CA47-1067-B31D-00DD010662DA', currentEventId: '100' });
      out({ v: 1, t: 'batch', worktree: w, seq: 1, eventIdFrom: '10', eventIdTo: '11', at: 1, changes: [{ path: 'a.txt', flags: ['modified'] }], coalesced: 2, part: 1, parts: 1 });
      process.stdout.write('garbage-line\n');
      out({ v: 1, t: 'batch', worktree: w, seq: 3, eventIdFrom: '12', eventIdTo: '13', at: 2, changes: [{ path: 'b.txt', flags: ['created'] }], coalesced: 1, part: 1, parts: 1 });
      out({ v: 1, t: 'must-rescan', worktree: w, seq: 4, path: '', reason: 'overflow', eventIdTo: '20' });
      out({ v: 1, t: 'heartbeat', at: 3 });
      if (c.sinceEventId) out({ v: 1, t: 'error', worktree: w, code: 'stream-failed', message: `resumed from ${c.sinceEventId}` });
    }
    if (c.t === 'shutdown') { out({ v: 1, t: 'bye' }); process.exit(0); }
  }
});
process.stdin.on('end', () => process.exit(0));
