// packages/daemon/src/snapshots/secret-match.ts — secret-pattern matching for snapshot exclusion (spec §5.1).
// Patterns are M2 policy `secretPatterns` (m2-formats §3): basename globs; a pattern containing '/' matches the whole
// path. Matching is case-insensitive (excludes more, never less). The built-in floor list is always included.
export const DEFAULT_SECRET_PATTERNS: readonly string[] = Object.freeze([
  '.env*', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', 'credentials',
  'credentials.*', '.netrc', '.pgpass', '.npmrc', '.pypirc', '.git-credentials', '**/.docker/config.json',
  '**/.kube/config', 'terraform.tfstate*', '*.keystore', '*.jks', '*.ppk', '.htpasswd', '**/.config/gh/hosts.yml',
  'service-account*.json',
]);

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'is');
}

export interface SecretMatcher { (relPath: string, absPath: string): boolean }

export function secretMatcher(patterns: readonly string[] = []): SecretMatcher {
  const all = [...new Set([...DEFAULT_SECRET_PATTERNS, ...patterns])];
  const base = all.filter((p) => !p.includes('/')).map(globToRegExp);
  const whole = all.filter((p) => p.includes('/')).map(globToRegExp);
  return (rel, abs) => {
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    if (base.some((r) => r.test(name))) return true;
    return whole.some((r) => r.test(rel) || r.test(abs) || r.test(abs.replace(/^\//, '')));
  };
}
