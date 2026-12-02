// packages/core/test/security/helpers.ts — shared test helpers for the M5 suites. Temp dirs are left in place (nothing in
// the M5 tests deletes files). Fake data only: home /Users/fake, repos /Users/fake/dev/<name>.
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProjectsToml } from '../../src/config.ts';
import type { ApprovalContext } from '../../src/security/approval.ts';
import type { ApprovalsStore } from '../../src/security/approvals.ts';
import { policyView } from '../../src/security/policy.ts';
import type { PolicyView } from '../../src/security/policy.ts';

export const tmp = (label: string) => mkdtempSync(join(tmpdir(), `aihub-m5-${label}-`));

export const LAB = '/Users/fake/dev/lab-repo';
export const SECRET = '/Users/fake/dev/secret-project';
export const OPEN = '/Users/fake/dev/open-repo';
export const SHARE = '/Users/fake/dev/share-repo';

export const PROJECTS_TOML = [
  `[projects."${LAB}"]`, 'access = "internal"', 'providers = ["claude", "codex"]', '',
  `[projects."${SECRET}"]`, 'access = "restricted"', '',
  `[projects."${OPEN}"]`, 'access = "open"', 'providers = ["claude", "codex", "cursor"]', '',
  `[projects."${SHARE}"]`, 'access = "open"', 'providers = ["claude", "codex", "cursor"]', 'cross_project_reads = true', '',
].join('\n');

export const view = (): PolicyView => policyView(parseProjectsToml(PROJECTS_TOML));

/** Canonical, root-owned system binaries (present on every supported macOS). */
export const ZSH = '/bin/zsh';
export const TERMINAL_APP = '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal';

/** A human in Terminal.app who types exactly what the prompt asks for. */
export function humanApproval(over: Partial<ApprovalContext> = {}): ApprovalContext {
  return {
    surface: 'cli', stdinIsTTY: true, stdoutIsTTY: true, env: { HOME: '/Users/fake', TERM: 'xterm' },
    ancestors: [ZSH, '/usr/bin/login', TERMINAL_APP, '/sbin/launchd'],
    prompt: (q) => /"([^"]+)"/.exec(q)?.[1] ?? null,
    ...over,
  };
}

/** Deterministic clock for audit/ULID-based tests. */
export function clock(start = 1_700_000_000_000) {
  let t = start;
  return () => (t += 1000);
}

/** A stand-in for the root-owned approvals store: a canonical temp dir (0755) whose trusted uid is the test's own uid.
 *  The production store (uid 0) is never built by a test (structural test). */
export function testStore(label = 'approvals'): ApprovalsStore {
  const dir = join(realpathSync.native(tmp(label)), 'approvals');
  mkdirSync(dir, { mode: 0o755 });
  return { dir, trustedUid: process.getuid!() };
}
