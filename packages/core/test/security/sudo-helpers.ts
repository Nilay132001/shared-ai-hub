// packages/core/test/security/sudo-helpers.ts — a test double for `sudo -k -- /Library/PrivilegedHelperTools/aihub-approvals`
// (swift-approvals/). It mirrors the Swift helper byte for byte — same inputs read from the hub home, same canonical JSON
// and CRC frames (pinned by testdata/approvals/*.v1.* in both test suites) — and writes a test store whose trusted uid is
// the test's own uid. Production TypeScript never writes the store; real sudo and the real helper are never run by a test.
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { encodeFrame } from '../../src/frame.ts';
import { ulid } from '../../src/ids.ts';
import type { ApprovalsStore } from '../../src/security/approvals.ts';
import { dirChainTrusted, readTrusted } from '../../src/security/approvals.ts';
import type { Elevate, ElevateResult } from '../../src/security/gate.ts';
import type { ApprovalContext, Approve } from '../../src/security/approval.ts';
import { requireHumanApprovalForTest } from '../../src/security/approval.ts';
import { humanApproval } from './helpers.ts';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
/** Canonical JSON as the Swift helper writes it: keys sorted, no spaces, slashes unescaped. */
export function canonical(v: unknown): string {
  const sort = (x: unknown): unknown => Array.isArray(x) ? x.map(sort)
    : x !== null && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])])) : x;
  return JSON.stringify(sort(v));
}
const frameOf = (v: object) => encodeFrame(JSON.parse(canonical(v)));

function readInput(home: string, name: string): Buffer | null {
  try { return readFileSync(join(home, 'config', name)); } catch { return null; }
}
const inputHash = (b: Buffer | null) => (b === null ? 'absent' : sha(b));

/** The gate document the helper writes for these inputs (same bytes as Swift `gateDocument`). */
export function gateDocument(home: string, apps: string[], checklist: unknown[], openedAt: number, openedBy: number): string | null {
  const policy = readInput(home, 'policy.compiled.json');
  const never = readInput(home, 'never-ingest.json');
  if (policy === null || never === null) return null;
  return canonical({ v: 1, openedAt, openedBy, openedVia: 'sudo', checklist, policySha256: sha(policy), neverIngestSha256: sha(never),
    projectsSha256: inputHash(readInput(home, 'projects.toml')), settingsSha256: inputHash(readInput(home, 'policy-settings.json')),
    layersSha256: inputHash(readInput(home, 'layers.json')), firstPass: 'metadata-only', apps }) + '\n';
}

function prepare(s: ApprovalsStore): void {
  mkdirSync(s.dir, { recursive: true, mode: 0o755 });
  if (!dirChainTrusted(s.dir, s.trustedUid)) throw new Error('test store not trusted');
}
export function writeStore(s: ApprovalsStore, name: string, text: string): void {
  prepare(s);
  const tmp = join(s.dir, `.${process.pid}-${Date.now()}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, join(s.dir, name));
}
export function appendStore(s: ApprovalsStore, name: string, line: string): void {
  prepare(s);
  const fd = openSync(join(s.dir, name), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o644);
  try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
}

const opt = (a: string[], n: string) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };

/** What `sudo` + the helper do, minus sudo. `declined` models a refused password or a mistyped confirmation;
 *  `notInstalled` a missing helper. Records every call. */
export function fakeSudo(store: ApprovalsStore, opts: { declined?: boolean; notInstalled?: boolean; now?: () => number } = {}) {
  const calls: string[] = [];
  const elevate: Elevate = (op, args): ElevateResult => {
    calls.push(op);
    if (opts.notInstalled) return 'helper-not-installed';
    if (opts.declined) return 'declined';
    const at = (opts.now ?? (() => Date.now()))();
    if (op === 'open-gate') {
      const doc = gateDocument(opt(args, '--home')!, opt(args, '--apps')!.split(','),
        JSON.parse(Buffer.from(opt(args, '--checklist')!, 'base64').toString('utf8')), at, 501);
      if (doc === null) return 'declined';
      writeStore(store, 'history-gate.json', doc);
    } else if (op === 'retire-gate') {
      try { renameSync(join(store.dir, 'history-gate.json'), join(store.dir, `history-gate.json.retired-${at}`)); } catch { /* none */ }
    } else if (op === 'grant-release') {
      const never = readInput(opt(args, '--home')!, 'never-ingest.json');
      const session = opt(args, '--session')!;
      if (never === null || (JSON.parse(never.toString()) as { entries: { sessionId: string }[] }).entries
        .some((e) => e.sessionId.toLowerCase() === session.toLowerCase())) return 'declined';
      const cur = readTrusted(store, 'releases.ndjson', 1 << 26);
      if (!cur.ok && cur.error !== 'missing') return 'declined';
      appendStore(store, 'releases.ndjson', frameOf({ v: 1, op: 'grant', release: { v: 1, id: ulid(at), session: { app: opt(args, '--app')!, sessionId: session },
        toApps: opt(args, '--to')!.split(','), grantedAt: at, grantedBy: 501, grantedVia: 'sudo' } }));
    } else if (op === 'retire-release') {
      appendStore(store, 'releases.ndjson', frameOf({ v: 1, op: 'retire', id: opt(args, '--id')!, at }));
    }
    return 'ok';
  };
  return { elevate, calls };
}

/** An approver on an injected context (the test-only path; production uses `processApprove`, built from the process). */
export const approver = (over: Partial<ApprovalContext> = {}): Approve => (action, subject) =>
  requireHumanApprovalForTest(humanApproval(over), action, 'NONCE1', subject);
