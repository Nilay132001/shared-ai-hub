// lease.test.ts — 11.2: M11's LeaseService over M9's lease module (the only lease writer; m9-takeover v4 §5, merged
// (merged, main @bc1ca50): the holder's lifecycle wins over the file's clock), the parallel policy, and acquire-on-edit. Temp hub homes only.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InterruptReason, Lifecycle } from '../../../core/src/contracts/takeover.ts';
import { leaseVerdict, readLeaseFile } from '../../src/takeover/lease-file.ts';
import { denyMessage, LeaseService, type LeaseDeps, type SessionRef } from '../../src/worktree/lease.ts';
import { editDecision, worktreeSuggestion } from '../../src/worktree/parallel.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const IDLE = 15 * 60 * 1000;
const NOW = 1_700_000_000_000;
const WT = '/Users/fake/dev/lab-repo';
const W = sha(WT);
const A: SessionRef = { app: 'claude', sessionId: 's-1' };
const B: SessionRef = { app: 'codex', sessionId: 'c-1' };
const D: SessionRef = { app: 'cursor', sessionId: 'u-1' };

type Life = Lifecycle | { lifecycle: Lifecycle; interrupt: InterruptReason } | null;
/** Sessions are `active` unless the test says otherwise (realistic: a live holder sends hook events). */
function service(over: Partial<LeaseDeps> = {}, life: Record<string, Life> = {}) {
  const hub = mkdtempSync(join(tmpdir(), 'aihub-hub-'));
  let now = NOW;
  const mirror: string[] = [];
  const s = new LeaseService({
    hubHome: hub, idleMs: IDLE, now: () => now,
    holderState: (r) => {
      const v = `${r.app}:${r.sessionId}` in life ? life[`${r.app}:${r.sessionId}`] : 'active';
      return v === null ? null : typeof v === 'string' ? { lifecycle: v, interrupt: null } : v;
    },
    suggest: () => 'claude --worktree claude-x',
    mirror: (w) => { mirror.push(w); },
    ...over,
  });
  return { s, hub, mirror, life, tick: (ms: number) => { now += ms; }, at: () => now };
}
const hookVerdict = (s: LeaseService, who: SessionRef, now: number) => leaseVerdict(s.read(W), who, now, IDLE);

test('acquire writes the exact M2 lease file through M9 (keys, order, 0600) and mirrors it', () => {
  const { s, hub, mirror } = service();
  const r = s.acquire(W, WT, A, 'session-start');
  assert.ok(r.granted && r.via === 'missing');
  const f = s.file(W);
  assert.equal(f, join(hub, 'state', 'leases', `${W}.json`));
  assert.equal(readFileSync(f, 'utf8'), `{"v":1,"worktree":"${WT}","worktreeId":"${W}","app":"claude","sessionId":"s-1",`
    + `"acquiredAt":${NOW},"heartbeatAt":${NOW},"expiresAt":${NOW + 3_600_000}}`);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(mirror, [W]);
});

test('two agents, one worktree: the second is refused while the first is active, and the hook verdict denies its edit', () => {
  const { s } = service();
  assert.ok(s.acquire(W, WT, A, 'session-start').granted);
  const r = s.acquire(W, WT, B, 'session-start');
  assert.equal(r.granted, false);
  assert.equal(!r.granted && r.reason, 'held-by-active');
  assert.equal(!r.granted && r.suggestion, 'this worktree is in use by another active session; continue in a separate worktree: claude --worktree claude-x');
  assert.equal(hookVerdict(s, B, NOW + 60_000), 'held');
  const d = editDecision('held', 'claude', 'claude --worktree claude-x');
  assert.equal(!d.allow && d.message, denyMessage('claude'));
  assert.equal(denyMessage('claude'), 'AI Hub: this worktree is in use by claude; continue in a separate worktree.');
});

test('M11-I1 acquire-on-edit: after the holder ends, the first editor takes the lease and a third editor is refused', () => {
  const { s, tick, at, life } = service();
  s.acquire(W, WT, A, 'session-start');
  assert.equal(s.acquire(W, WT, B, 'session-start').granted, false, 'B refused at SessionStart');
  tick(60_000);
  s.release(W, A, 'session-end');                                  // A ends: expired lease written, M9.2 says `ended`
  life['claude:s-1'] = 'ended';
  tick(60_000);
  const b = s.onEdit(W, WT, B);                                   // B edits (the hook allows: expired) → B holds
  assert.ok(b.granted && b.via === 'holder-ended' && b.previous?.app === 'claude');
  const dd = s.onEdit(W, WT, D);                                  // D edits too → refused; the hook denies D from now on
  assert.equal(dd.granted, false);
  assert.equal(hookVerdict(s, D, at() + 60_000), 'held');
  for (let k = 1; k <= 3; k++) { tick(60_000); assert.ok(s.onEdit(W, WT, B).granted, `B keeps it at t+${k}m`); assert.equal(hookVerdict(s, D, at()), 'held'); }
  // coordinator ruling: an idle holder (M9.2 `idle`: alive, no SessionEnd) keeps the lease even with an idle heartbeat
  const x = service({}, { 'claude:s-1': 'idle' });
  x.s.acquire(W, WT, A, 'session-start'); x.tick(IDLE);
  const g = x.s.onEdit(W, WT, B);
  assert.ok(!g.granted && g.reason === 'held-by-active');
});

test('M9 v4 transfer rules through M11: lifecycle wins over the lease clock; an active holder never hands over', () => {
  const via = (life: Life, advance: number): string => {
    const x = service({}, { 'claude:s-1': life });
    x.s.acquire(W, WT, A, 'session-start'); x.tick(advance);
    const r = x.s.acquire(W, WT, B, 'request_lease');
    return r.granted ? r.via : r.reason;
  };
  assert.equal(via('active', IDLE), 'held-by-active', 'active + idle heartbeat → refused');
  assert.equal(via('active', 3_600_000), 'held-by-active', 'active + expired lease → refused');
  assert.equal(via('idle', IDLE), 'held-by-active', 'coordinator ruling: idle = alive → never displaced');
  assert.equal(via('idle', 3_600_000), 'held-by-active', 'coordinator ruling: idle holder, lease past TTL → refused');
  assert.equal(via('idle', 1000), 'held-by-active', 'idle lifecycle but fresh heartbeat → M2 says held');
  assert.equal(via('ended', 1000), 'holder-ended');
  assert.equal(via({ lifecycle: 'interrupted', interrupt: 'claude-session-end-without-stop' }, 1000), 'holder-interrupted');
  assert.equal(via({ lifecycle: 'interrupted', interrupt: 'idle-timeout' }, IDLE), 'held-by-active', 'idle-timeout only via an expired lease');
  assert.equal(via({ lifecycle: 'interrupted', interrupt: 'idle-timeout' }, 3_600_000), 'expired');
  assert.equal(via(null, IDLE), 'idle', 'no lifecycle evidence → M2 verdict');
  assert.equal(via(null, 3_600_000), 'expired');
  assert.equal(via(null, 1000), 'held-by-active');
});

test('heartbeat, release and no-session go through M9: only the holder refreshes (≤ 1/min); non-holders change nothing', () => {
  { const { s, tick } = service(); s.acquire(W, WT, A, 'session-start');
    assert.equal(s.heartbeat(W, A), 'too-soon');
    tick(60_000); assert.equal(s.heartbeat(W, A), 'refreshed');
    const before = readFileSync(s.file(W), 'utf8');
    assert.equal(s.heartbeat(W, B), 'not-holder'); s.release(W, B, 'user');
    assert.equal(readFileSync(s.file(W), 'utf8'), before, 'non-holders change nothing'); }
  { const { s, tick } = service(); s.acquire(W, WT, A, 'session-start'); tick(1000); s.release(W, A, 'session-end');
    assert.equal(hookVerdict(s, B, NOW + 1000), 'expired', 'release writes an expired lease, file kept'); }
  { const { s } = service(); assert.deepEqual(s.acquire(W, WT, { app: 'codex', sessionId: '' }, 'request_lease'),
    { granted: false, reason: 'no-session', holder: null, suggestion: 'call takeover_task from the agent session that will edit' }); }
});

test('expire lists expired leases without writing', () => {
  const { s, tick, at } = service();
  s.acquire(W, WT, A, 'session-start');
  assert.deepEqual(s.expire(at()), []);
  tick(3_600_000);
  const before = readFileSync(s.file(W), 'utf8');
  assert.deepEqual(s.expire(at()), [W]);
  assert.equal(readFileSync(s.file(W), 'utf8'), before);
});

test('invalid or foreign lease files are replaced on acquire; a planted symlink is never followed', () => {
  const { s, hub } = service();
  mkdirSync(join(hub, 'state', 'leases'), { recursive: true });
  writeFileSync(s.file(W), '{"v":2}');
  assert.equal(s.read(W).kind, 'invalid');
  const r = s.acquire(W, WT, D, 'request_lease');
  assert.ok(r.granted && r.previous === null && r.via === 'invalid-replaced');
  const victim = join(hub, 'victim.txt');
  writeFileSync(victim, 'keep');
  const W2 = sha('/other');
  symlinkSync(victim, s.file(W2));
  assert.equal(s.read(W2).kind, 'invalid');
  s.acquire(W2, '/other', A, 'request_lease');
  assert.equal(readFileSync(victim, 'utf8'), 'keep', 'rename replaced the link, the target is untouched');
  assert.ok(lstatSync(s.file(W2)).isFile());
});

test('TS verdict twin matches the M2 Swift LeaseTests cases (copied; shared testdata vectors requested from M2)', () => {
  const hub = mkdtempSync(join(tmpdir(), 'aihub-hub-'));
  const f = join(hub, 'l.json');
  const base = { v: 1, worktree: WT, worktreeId: W, app: 'codex', sessionId: 'other', acquiredAt: NOW - 3_600_000 };
  const me = { app: 'claude' as const, sessionId: 'me' };
  const v = (o: object) => { writeFileSync(f, JSON.stringify(o)); return leaseVerdict(readLeaseFile(f, W), me, NOW, IDLE); };
  assert.equal(v({ ...base, heartbeatAt: NOW - 60_000, expiresAt: NOW + 3_600_000 }), 'held');
  assert.equal(v({ ...base, heartbeatAt: NOW - IDLE, expiresAt: NOW + 3_600_000 }), 'idle');
  assert.equal(v({ ...base, heartbeatAt: NOW - 1000, expiresAt: NOW }), 'expired');
  assert.equal(leaseVerdict({ kind: 'missing' }, me, NOW, IDLE), 'missing');
  assert.equal(v({ ...base, app: 'claude', sessionId: 'me', heartbeatAt: NOW, expiresAt: NOW + 1 }), 'own');
  assert.equal(v({ ...base, worktreeId: sha('/x'), heartbeatAt: NOW, expiresAt: NOW + 1 }), 'invalid');
  assert.deepEqual(editDecision('idle', 'codex', ''), { allow: true, flag: 'lease-idle:codex' });
  assert.deepEqual(editDecision('invalid', null, ''), { allow: true, flag: 'note:lease-invalid' });
});

test('suggestions: lab repos get the lab helper; others only the native command text', () => {
  assert.equal(worktreeSuggestion({ app: 'codex', repoRoot: '/L/aihub-lab/e2e', labRoot: '/L/aihub-lab', name: 'codex-1' }),
    'aihub worktree create --repo /L/aihub-lab/e2e --name codex-1');
  assert.equal(worktreeSuggestion({ app: 'claude', repoRoot: '/Users/fake/dev/ai-callbot', labRoot: '/L/aihub-lab', name: 'fix-1' }), 'claude --worktree fix-1');
  assert.equal(worktreeSuggestion({ app: 'cursor', repoRoot: '/Users/fake/dev/my app', labRoot: '/L/aihub-lab', name: 'c-1' }),
    "git -C '/Users/fake/dev/my app' worktree add -b c-1 '/Users/fake/dev/my app-c-1'");
  assert.throws(() => worktreeSuggestion({ app: 'claude', repoRoot: '/r', labRoot: '/L', name: '../x' }), /bad worktree name/);
});
