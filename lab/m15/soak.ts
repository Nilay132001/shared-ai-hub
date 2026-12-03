// lab/m15/soak.ts — M15 Task 15.5/15.6 soak harness, NO MODELS (plan 2026-12-03-m15-e2e.md). Drives a real aihubd
// (packages/daemon/src/main.ts) in a temp hub home with: replayed synthetic hook events appended to the spool at a
// seeded rate, synthetic file changes in a lab worktree, scheduled daemon kills (SIGKILL / SIGTERM) with a
// launchd-like restart, and one torn spool line. Samples RSS; at the end checks event loss (spool ids vs DB ids) and
// SQLite integrity. The 7-day run is the same function with `durationMs` = 7 days: GATED (not run on this branch).
import { spawn, execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { encodeFrame } from '../../packages/core/src/frame.ts';
import { eventId } from '../../packages/core/src/ids.ts';
import { rpcCall } from '../../packages/daemon/src/client.ts';
import { daemonPaths } from '../../packages/daemon/src/daemon-paths.ts';
import { DAEMON_NODE_FLAGS } from '../../packages/daemon/src/peercred.ts';

const MAIN = fileURLToPath(new URL('../../packages/daemon/src/main.ts', import.meta.url));
export const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;

export interface SoakOptions { durationMs: number; seed: number; eventsPerSec: number; killEveryMs: number; changeEveryMs: number; sampleEveryMs: number }
export interface SoakVerdict {
  pass: boolean; events: number; lostEvents: number; integrityErrors: number; kills: number; restarts: number; tornLines: number;
  quarantined: number; rssKb: number[]; rssGrowthPct: number | null; fileChanges: number; reasons: string[]; unexpectedExits?: number;
}

/** mulberry32: deterministic PRNG (seeded). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'] as const;

/** One synthetic spool record (M2 shape; fake ids and lab cwd). */
export function syntheticEvent(seq: number, rand: () => number, cwd: string, at: number): { id: string; line: string } {
  const app = rand() < 0.6 ? 'claude' : 'codex';
  const sessionId = `soak-${app}-${Math.floor(seq / 40)}`;
  const event = EVENTS[seq % 40 === 0 ? 0 : seq % 40 === 39 ? 5 : 2 + (seq % 2)];
  const id = eventId(app, sessionId, event, { recordId: `ulid:soak-${seq}` });
  const rec = { v: 1, id, at, app, session: { app, sessionId, transcriptPath: null }, event, worktree: null, cwd,
    tool: event === 'PreToolUse' ? 'Edit' : null, shape: ['tool_name:string'], decision: 'allow', reason: null, paths: [],
    clone: null, flags: [], hook: { pid: 4242, durMs: 3 } };
  return { id, line: encodeFrame(rec) + '\n' };
}

/** Kill schedule: every `everyMs`, 3 of 4 kills are SIGKILL. */
export const killSignal = (n: number): NodeJS.Signals => (n % 4 === 3 ? 'SIGTERM' : 'SIGKILL');

const rssOf = (pid: number): number | null => { try { return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) || null; } catch { return null; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runSoak(o: SoakOptions): Promise<SoakVerdict & { home: string }> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'soak-')));
  const fakeHome = join(home, 'fake-home');
  const work = join(home, 'lab-work');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(work, { recursive: true });
  const p = daemonPaths(home);
  mkdirSync(p.spool, { recursive: true });
  const rand = prng(o.seed);
  const ids = new Set<string>();
  let child: ChildProcess | null = null;
  let exited: Promise<void> = Promise.resolve();
  let killPending = false, unexpectedExits = 0, life = 0;
  const lifeRss: number[][] = [];          // review I4: RSS per daemon lifetime (a restart resets memory)
  const start = () => {
    lifeRss[life++] = [];
    const c = spawn(process.execPath, [...DAEMON_NODE_FLAGS, MAIN], { env: { ...process.env, AIHUB_HOME: home, HOME: fakeHome }, stdio: 'ignore' });
    child = c;
    exited = new Promise((r) => c.on('exit', () => { if (!killPending) unexpectedExits++; r(); }));
  };
  const ping = async (ms: number) => { const until = Date.now() + ms; for (;;) { try { await rpcCall(p.socket, 'ping', {}, 500); return true; } catch { if (Date.now() > until) return false; await sleep(50); } } };
  start();
  const reasons: string[] = [];
  if (!(await ping(20_000))) reasons.push('daemon did not start');
  const t0 = Date.now();
  let seq = 0, kills = 0, restarts = 0, fileChanges = 0, tornLines = 0;
  let nextKill = t0 + o.killEveryMs, nextChange = t0, nextSample = t0;
  const rssKb: number[] = [];
  while (Date.now() - t0 < o.durationMs) {
    const now = Date.now();
    const due = Math.floor(((now - t0) / 1000) * o.eventsPerSec);
    let batch = '';
    while (seq < due) { const e = syntheticEvent(seq++, rand, work, now); ids.add(e.id); batch += e.line; }
    if (batch) appendFileSync(p.spoolFile, batch);
    if (tornLines === 0 && now - t0 > o.durationMs / 2) { appendFileSync(p.spoolFile, '{"v":1,"id":"torn-soak-line\n'); tornLines++; }
    if (now >= nextChange) {
      const f = join(work, `f${Math.floor(rand() * 20)}.txt`);
      writeFileSync(f, `change ${fileChanges}\n`);
      if (rand() < 0.1) renameSync(f, join(work, `r${fileChanges}.txt`));
      fileChanges++; nextChange = now + o.changeEveryMs;
    }
    if (now >= nextSample && child) { const r = rssOf((child as ChildProcess).pid!); if (r) { rssKb.push(r); lifeRss[life - 1].push(r); } nextSample = now + o.sampleEveryMs; }
    if (now >= nextKill && child) {
      killPending = true;
      (child as ChildProcess).kill(killSignal(kills++));
      await exited;
      killPending = false;
      await sleep(200);                      // launchd-like throttle (shortened for the short run)
      start(); restarts++;
      if (!(await ping(20_000))) reasons.push(`no restart after kill ${kills}`);
      nextKill = Date.now() + o.killEveryMs;
    }
    await sleep(50);
  }
  // catch-up: wait until the DB holds every spooled id (or time out), then stop cleanly
  const dbIds = (): Set<string> => {
    try { const db = new DatabaseSync(p.dbFile, { readOnly: true }); try { return new Set((db.prepare('SELECT id FROM events').all() as { id: string }[]).map((r) => r.id)); } finally { db.close(); } } catch { return new Set(); }
  };
  const until = Date.now() + 30_000;
  let have = dbIds();
  while ([...ids].some((i) => !have.has(i)) && Date.now() < until) { await sleep(250); have = dbIds(); }
  let quarantined = 0;   // durable count (the status counter restarts with each daemon process)
  try { const db = new DatabaseSync(p.dbFile, { readOnly: true }); try { quarantined = (db.prepare('SELECT count(*) AS n FROM quarantine').get() as { n: number }).n; } finally { db.close(); } } catch { reasons.push('quarantine read failed'); }
  killPending = true;
  (child as ChildProcess | null)?.kill('SIGTERM');
  await exited;
  if (unexpectedExits > 0) reasons.push(`${unexpectedExits} unexpected daemon exits`);   // review I3
  const lostEvents = [...ids].filter((i) => !have.has(i)).length;
  let integrityErrors = 0;
  try { const db = new DatabaseSync(p.dbFile, { readOnly: true }); try { const r = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]; integrityErrors = r.filter((x) => x.integrity_check !== 'ok').length; } finally { db.close(); } } catch { integrityErrors = 1; }
  // RSS growth within each lifetime (review I4): median of the last third vs the second third (first third = warm-up);
  // the verdict is the worst lifetime with at least 6 samples. null when no lifetime is long enough.
  const med = (a: number[]) => { const x = [...a].sort((p1, p2) => p1 - p2); return x[Math.floor(x.length / 2)]; };
  const growth = lifeRss.filter((l) => l.length >= 6).map((l) => { const t = Math.floor(l.length / 3); const base = med(l.slice(t, 2 * t)); return Math.round(((med(l.slice(2 * t)) - base) / base) * 1000) / 10; });
  const rssGrowthPct = growth.length ? Math.max(...growth) : null;
  if (lostEvents > 0) reasons.push(`${lostEvents} lost events`);
  if (integrityErrors > 0) reasons.push('integrity errors');
  return { home, pass: reasons.length === 0, events: ids.size, lostEvents, integrityErrors, kills, restarts, tornLines, quarantined, rssKb, rssGrowthPct, fileChanges, reasons, unexpectedExits };
}

/** Acceptance of a full soak (master plan M15): 7 days, 0 lost, 0 integrity errors, RSS growth < 20 %. */
export const fullSoakAccepts = (v: SoakVerdict, durationMs: number) =>
  durationMs >= SEVEN_DAYS_MS && v.lostEvents === 0 && v.integrityErrors === 0 && v.rssGrowthPct !== null && v.rssGrowthPct < 20;
