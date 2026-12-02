// FORWARD DECLARATION (types only) so tsc passes after Task 5.1, whose policy.ts and test helpers import these types.
// The owning M5 task replaces this whole file with its complete version. (Task 5.7a)
export interface ApprovalContext {
  surface: 'cli' | 'app' | 'mcp';
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  env: Record<string, string | undefined>;
  /** Canonical executable paths from the parent upwards, as `processAncestors()` returns them (ending with /sbin/launchd). */
  ancestors: string[];
  prompt(question: string): string | null;          // one line typed on the controlling terminal (/dev/tty), or null
}
