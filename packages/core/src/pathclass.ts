// packages/core/src/pathclass.ts — secret-file patterns (spec §5.1) and restricted paths (spec §7.4). Pure and lexical:
// no filesystem access. The Swift fast path implements the same rules; testdata/vectors/pathclass.json keeps them equal.
//
// Glob language (both sides, over UTF-8 bytes, ASCII case-insensitive because APFS is case-insensitive by default):
//   `**` any run of bytes including '/'; `*` any run of bytes except '/'; `?` one byte except '/'; anything else literal.
// A pattern without '/' is matched against the basename; a pattern with '/' against the whole normalised path.
// Restricted patterns may start with `~/` (user home) or `$AIHUB_HOME` (hub home); a restricted pattern matches the path
// itself or anything below it.

// Fix round 1 (security review I7, minor 6): more stores and their SQLite side files, more secret files.
export const DEFAULT_SECRET_PATTERNS: readonly string[] = Object.freeze([
  '.env*', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*',
  'credentials', 'credentials.*', '.netrc', '.pgpass', '.npmrc', '.pypirc',
  '.git-credentials', '**/.docker/config.json', '**/.kube/config', 'terraform.tfstate*', '*.keystore', '*.jks', '*.ppk',
  '.htpasswd', '**/.config/gh/hosts.yml', 'service-account*.json',
]);

export const DEFAULT_RESTRICTED_PATHS: readonly string[] = Object.freeze([
  '~/.claude/projects', '~/.codex/sessions', '~/.codex/*.sqlite*', '~/.cursor/projects/*/agent-transcripts', '$AIHUB_HOME',
  '~/.codex/archived_sessions', '~/.codex/history.jsonl', '~/.claude/history.jsonl', '~/.claude.json',
  '~/.cursor/projects/*/terminals', '~/.cursor/plans', '~/Library/Application Support/Cursor/User/globalStorage/state.vscdb*',
]);

const lower = (b: Uint8Array): Uint8Array => b.map((c) => (c >= 65 && c <= 90 ? c + 32 : c));
const bytes = (s: string): Uint8Array => lower(new TextEncoder().encode(s));
const SLASH = 47, STAR = 42, QUESTION = 63;

function matchAt(p: Uint8Array, i: number, s: Uint8Array, j: number): boolean {
  while (i < p.length) {
    if (p[i] === STAR && p[i + 1] === STAR) {
      for (let k = j; k <= s.length; k++) if (matchAt(p, i + 2, s, k)) return true;
      return false;
    }
    if (p[i] === STAR) {
      for (let k = j; k <= s.length; k++) {
        if (matchAt(p, i + 1, s, k)) return true;
        if (k < s.length && s[k] === SLASH) return false;
      }
      return false;
    }
    if (j >= s.length) return false;
    if (p[i] === QUESTION) { if (s[j] === SLASH) return false; }
    else if (p[i] !== s[j]) return false;
    i++; j++;
  }
  return j === s.length;
}

export const globMatch = (pattern: string, subject: string): boolean => matchAt(bytes(pattern), 0, bytes(subject), 0);

/** Lexical absolute path: relative paths join `cwd`; `.`, `..` and repeated slashes are resolved; no trailing slash. */
export function normalizePath(path: string, cwd: string): string {
  const full = path.startsWith('/') ? path : `${cwd}/${path}`;
  const out: string[] = [];
  for (const part of full.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return '/' + out.join('/');
}

/** `~` and `~/x` → home; anything else unchanged. */
export function expandTilde(path: string, home: string): string {
  if (path === '~') return home;
  if (path.startsWith('~/')) return home + path.slice(1);
  return path;
}

export const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

export function isSecretPath(normalized: string, patterns: readonly string[] = DEFAULT_SECRET_PATTERNS): boolean {
  const base = basename(normalized);
  return patterns.some((p) => (p.includes('/') ? globMatch(p, normalized) : globMatch(p, base)));
}

export function expandRestricted(pattern: string, home: string, hubHome: string): string {
  if (pattern === '$AIHUB_HOME' || pattern.startsWith('$AIHUB_HOME/')) return hubHome + pattern.slice('$AIHUB_HOME'.length);
  return expandTilde(pattern, home);
}

export function isRestrictedStorePath(normalized: string, home: string, hubHome: string,
  patterns: readonly string[] = DEFAULT_RESTRICTED_PATHS): boolean {
  return patterns.some((p) => {
    const e = normalizePath(expandRestricted(p, home, hubHome), '/');
    return globMatch(e, normalized) || globMatch(`${e}/**`, normalized);
  });
}

export type PathClass = 'store' | 'secret' | 'none';

/** 'store' (another app's history or the hub's own store) wins over 'secret'. */
export function classifyPath(path: string, cwd: string, home: string, hubHome: string,
  restricted: readonly string[] = DEFAULT_RESTRICTED_PATHS, secrets: readonly string[] = DEFAULT_SECRET_PATTERNS): PathClass {
  const n = normalizePath(expandTilde(path, home), cwd);
  if (isRestrictedStorePath(n, home, hubHome, restricted)) return 'store';
  if (isSecretPath(n, secrets)) return 'secret';
  return 'none';
}
