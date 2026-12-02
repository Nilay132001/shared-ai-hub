// packages/daemon/src/fswatch/client.ts — owns the aihub-fswatch process (contract m7-attribution.md §1): framed
// commands out, validated messages in, per-worktree seq check (gap/repeat → rescan), heartbeat watchdog, restart with
// backoff and a crash-loop guard (5 unclean exits in 10 min → tripped, no more restarts until the daemon restarts).
// The resume point advances only after the LAST part of a flush was handled (all parts carry the flush's eventIdTo),
// and every unclean helper restart asks for a rescan: a gap is always flagged, never silently skipped.
import type { ChildProcess } from 'node:child_process';
import { decodeFrame, encodeFrame } from '../../../core/src/frame.ts';
import { MAX_LINE_BYTES, parseFsMessage } from '../../../core/src/contracts/fswatch.ts';
import type { FsCommand, FsMessage } from '../../../core/src/contracts/fswatch.ts';

export type BatchMessage = Extract<FsMessage, { t: 'batch' }>;
export type WatchingMessage = Extract<FsMessage, { t: 'watching' }>;
export type ClientRescanReason = Extract<FsMessage, { t: 'must-rescan' }>['reason'] | 'seq-gap' | 'helper-restart' | 'too-long';
export interface FsWatchHandlers {
  onBatch(m: BatchMessage): Promise<void> | void;
  onRescan(worktree: string, path: string, reason: ClientRescanReason): Promise<void> | void;
  onError?(m: Extract<FsMessage, { t: 'error' }>): void;
  onWatching?(m: WatchingMessage): Promise<void> | void;
  log?(msg: string, fields: Record<string, unknown>): void;
}
export interface FsWatchOptions {
  spawn: () => ChildProcess;
  silenceMs?: number;          // default 30 000: no message for this long → kill and restart
  backoffMs?: number;          // default 1 000, doubling, capped at 60 000
  guardLimit?: number;         // default 5 unclean exits …
  guardWindowMs?: number;      // … within 600 000 ms
  now?: () => number;
}
export type FsWatchState = 'starting' | 'running' | 'restarting' | 'tripped' | 'stopped';

export class FsWatchClient {
  private readonly h: FsWatchHandlers;
  private readonly o: Required<Omit<FsWatchOptions, 'spawn'>> & Pick<FsWatchOptions, 'spawn'>;
  private child: ChildProcess | null = null;
  private buf = '';
  private chain: Promise<void> = Promise.resolve();
  private watches = new Map<string, { root: string; lastEventId: string | null; seq: number }>();
  private exits: number[] = [];
  private restartTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;
  private stopping = false;
  private attempt = 0;
  state: FsWatchState = 'stopped';
  readonly counters = { badLines: 0, seqGaps: 0, restarts: 0, uncleanExits: 0 };

  constructor(handlers: FsWatchHandlers, opts: FsWatchOptions) {
    this.h = handlers;
    this.o = { silenceMs: 30_000, backoffMs: 1_000, guardLimit: 5, guardWindowMs: 600_000, now: Date.now, ...opts };
  }

  start(): void {
    if (this.state !== 'stopped' && this.state !== 'restarting') return;
    const restart = this.state === 'restarting';
    this.stopping = false;
    this.state = 'starting';
    const c = this.o.spawn();
    this.child = c;
    this.buf = '';
    this.lastMessageAt = this.o.now();
    c.stdout!.setEncoding('utf8');
    c.stdout!.on('data', (d: string) => this.onData(d));
    c.stdin!.on('error', () => { /* EPIPE when the helper died; the exit handler restarts it */ });
    c.on('exit', (code, signal) => this.onExit(c, code, signal));
    this.watchdog = setInterval(() => {
      if (this.o.now() - this.lastMessageAt > this.o.silenceMs) { this.log('fswatch silent; killing', {}); c.kill('SIGKILL'); }
    }, Math.max(10, Math.floor(this.o.silenceMs / 3)));
    this.watchdog.unref?.();
    for (const [w, s] of this.watches) {
      s.seq = 0;
      if (restart) this.enqueue(() => this.h.onRescan(w, '', 'helper-restart'));
      this.send({ v: 1, t: 'watch', worktree: w as never, root: s.root, sinceEventId: s.lastEventId });
    }
  }

  watch(worktree: string, root: string, sinceEventId: string | null): void {
    const prev = this.watches.get(worktree);
    // Review M5: the helper flushes the old stream and continues the same seq on a re-watch, so keep ours.
    this.watches.set(worktree, { root, lastEventId: sinceEventId, seq: prev && this.child ? prev.seq : 0 });
    if (this.child) this.send({ v: 1, t: 'watch', worktree: worktree as never, root, sinceEventId });
  }

  unwatch(worktree: string): void {
    if (this.watches.delete(worktree) && this.child) this.send({ v: 1, t: 'unwatch', worktree: worktree as never });
  }

  /** Last event id fully processed for a worktree (the resume point after a restart). */
  resumePoint(worktree: string): string | null { return this.watches.get(worktree)?.lastEventId ?? null; }

  /** Ask the helper to flush and exit; resolves when it has exited (or after `timeoutMs`, then SIGKILL). */
  async stop(timeoutMs = 5_000): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const c = this.child;
    if (!c) { this.state = 'stopped'; return; }
    const exited = new Promise<void>((res) => c.once('exit', () => res()));
    this.send({ v: 1, t: 'shutdown' });
    c.stdin!.end();
    const t = setTimeout(() => c.kill('SIGKILL'), timeoutMs);
    await exited;
    clearTimeout(t);
    await this.chain;
    this.state = 'stopped';
  }

  /** Resolves when every message received so far has been handled. */
  idle(): Promise<void> { return this.chain; }

  private send(cmd: FsCommand): void {
    const c = this.child;
    if (c && c.stdin && !c.stdin.destroyed) c.stdin.write(encodeFrame(cmd));
  }

  private log(msg: string, fields: Record<string, unknown>): void { this.h.log?.(msg, fields); }

  private enqueue(f: () => Promise<void> | void): void {
    this.chain = this.chain.then(f).catch((e) => this.log('fswatch handler failed', { error: String((e as Error)?.message ?? e) }));
  }

  private onData(d: string): void {
    this.lastMessageAt = this.o.now();
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl + 1);
      this.buf = this.buf.slice(nl + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) { this.counters.badLines++; this.rescanAll('too-long'); continue; }
      const f = decodeFrame(line);
      const p = f.ok ? parseFsMessage(f.value) : null;
      if (!p || !p.ok) { this.counters.badLines++; continue; }
      this.onMessage(p.value);
    }
    if (Buffer.byteLength(this.buf) > MAX_LINE_BYTES) { this.buf = ''; this.counters.badLines++; this.rescanAll('too-long'); }
  }

  private rescanAll(reason: ClientRescanReason): void {
    for (const w of this.watches.keys()) this.enqueue(() => this.h.onRescan(w, '', reason));
  }

  private onMessage(m: FsMessage): void {
    if (m.t === 'hello') { this.state = 'running'; this.attempt = 0; return; }
    if (m.t === 'heartbeat' || m.t === 'bye') return;
    if (m.t === 'error') { this.h.onError?.(m); return; }
    if (m.t === 'watching') { if (this.watches.has(m.worktree)) this.enqueue(() => this.h.onWatching?.(m)); return; }
    const w = this.watches.get(m.worktree);
    if (!w) return;                                        // an unwatched worktree's late message
    if (m.seq !== w.seq + 1) {
      this.counters.seqGaps++;
      this.enqueue(() => this.h.onRescan(m.worktree, '', 'seq-gap'));
    }
    w.seq = m.seq;
    if (m.t === 'batch') {
      this.enqueue(async () => {
        await this.h.onBatch(m);
        if (m.part === m.parts && this.watches.get(m.worktree) === w) w.lastEventId = m.eventIdTo;   // only after the last part
      });
    } else {
      this.enqueue(async () => {
        await this.h.onRescan(m.worktree, m.path, m.reason);
        if (m.eventIdTo !== null && this.watches.get(m.worktree) === w) w.lastEventId = m.eventIdTo;
      });
    }
  }

  private onExit(c: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== c) return;
    this.child = null;
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    if (this.stopping) { this.state = 'stopped'; return; }
    const now = this.o.now();
    this.counters.uncleanExits++;
    this.exits = [...this.exits.filter((t) => now - t < this.o.guardWindowMs), now];
    this.log('fswatch exited', { code, signal });
    if (this.exits.length >= this.o.guardLimit) {
      this.state = 'tripped';
      this.log('fswatch restart guard tripped', { exits: this.exits.length });
      this.rescanAll('helper-restart');        // review I2: nothing is observed from now on; every worktree is a gap
      return;
    }
    this.state = 'restarting';
    const delay = Math.min(60_000, this.o.backoffMs * 2 ** this.attempt++);
    this.restartTimer = setTimeout(() => { this.restartTimer = null; this.counters.restarts++; this.start(); }, delay);
  }
}
