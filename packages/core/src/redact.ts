// packages/core/src/redact.ts — the hub's single redaction entry point (spec §7.1 step 3). Every hub module that redacts
// imports from here, never from vendor-companion directly; packages/core/test/redact.test.ts enforces that.
// Redaction is best effort: it reduces risk and never guarantees that every secret is gone (REDACTION_NOTICE).
// M5 Task 5.3 adds `redactForRelease`: the vendored rules plus connection strings, infrastructure hostnames, emails and
// home paths (contract m5-policy.md §4).
import { redact as vendoredRedact } from './vendor-companion/src/jail/redactor.ts';

export { redactToolOutput, type Redact } from './vendor-companion/src/jail/redact.ts';
export { redact, redactText, REDACTION_NOTICE, type RedactResult } from './vendor-companion/src/jail/redactor.ts';

export type RedactClass = 'token' | 'key' | 'hostname' | 'connection-string' | 'home-path' | 'email' | 'vendored';
export interface HubRedactResult { text: string; count: number; classes: Partial<Record<RedactClass, number>> }
export interface RedactContext { homeDir: string; extraHosts: readonly string[] }

const MARK = /\[REDACTED:[a-z-]+\]/g;

/** Vendored marker kind → hub class. */
const VENDORED_CLASS: Readonly<Record<string, RedactClass>> = {
  'private-key': 'key', 'aws-key-id': 'key', 'anthropic-key': 'key', 'openai-key': 'key', 'stripe-key': 'key',
  'google-api-key': 'key', jwt: 'token', 'github-token': 'token', 'slack-token': 'token', 'google-oauth': 'token',
  bearer: 'token', 'basic-auth': 'token', credentials: 'connection-string',
};

// Database and broker URLs: the whole URL goes (host, port, database, user, query), not only a password.
const CONN = /(?<![A-Za-z0-9+.-])(?:jdbc:[a-z0-9]{1,20}:\/\/|(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlserver|mssql|cockroachdb|clickhouse):\/\/)[^\s"'`<>()]{1,2048}/gi;
// Infrastructure host names. Generic public hosts (github.com) are left alone on purpose.
const INFRA_SUFFIX = String.raw`(?:amazonaws\.com|amazonaws\.com\.cn|internal|svc\.cluster\.local|cluster\.local|herokuapp\.com|fly\.dev|railway\.app|database\.windows\.net|azurewebsites\.net|cloudsql\.googleapis\.com)`;
const INFRA_HOST = new RegExp(String.raw`(?<![A-Za-z0-9.-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,10}${INFRA_SUFFIX}(?![A-Za-z0-9-])`, 'gi');
// Tokens the vendored rules miss in prose (review Minor 1): GitLab PATs, Hugging Face tokens.
const EXTRA_TOKENS = /(?<![A-Za-z0-9_-])(?:glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,})/g;
// Percent-encoded connection URLs (`postgres%3A%2F%2F…`).
const CONN_PCT = /(?<![A-Za-z0-9+.-])(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?)%3A%2F%2F[^\s"'`<>()]{1,2048}/gi;
// Local-network names.
const LAN_HOST = /(?<![A-Za-z0-9.-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,10}(?:local|lan|corp|intranet|home\.arpa)(?![A-Za-z0-9-])/gi;
// IPv6: the full 8-group form, or a compressed form containing `::`, a hex letter and a digit (not `Add::add`).
const IPV6 = /(?<![0-9A-Fa-f:])(?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?=[0-9A-Fa-f:]*[A-Fa-f])(?=[0-9A-Fa-f:]*[0-9])(?:[0-9A-Fa-f]{1,4}:){1,6}:(?:[0-9A-Fa-f]{1,4}:?){1,6})(?![0-9A-Fa-f:])/g;
// Other users' homes: /Users/<x> in any case (APFS is case-insensitive), /home/<x>, ~<x>/.
const HOME_ANY = /(?:\/[Uu][Ss][Ee][Rr][Ss]|\/home)\/(?!\[REDACTED:)(?!Shared\b)(?!shared\b)[^/\s"'`:]{1,64}/g;
// The same homes when JSON-escaped (`\/Users\/x`) or percent-encoded (`%2FUsers%2Fx`), and per-user temp dirs.
const HOME_ESCAPED = /\\\/(?:[Uu][Ss][Ee][Rr][Ss]|home)\\\/(?!\[REDACTED:)[^\\/\s"'`:]{1,64}/g;
const HOME_PCT = /%2F(?:[Uu][Ss][Ee][Rr][Ss]|home)%2F(?!%5BREDACTED)[^%\s"'`:/]{1,64}/gi;
const TMP_FOLDERS = /\/(?:private\/)?var\/folders\/[A-Za-z0-9_+-]{2}\/[A-Za-z0-9_+-]{8,64}/g;
const TILDE_USER = /(?<![A-Za-z0-9_/])~(?!\/)([a-z_][a-z0-9_.-]{0,31})(?=\/)/g;
// Zero-width characters are removed first, so a token split by them is matched whole.
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const RDS_LIKE = /(?<![A-Za-z0-9.-])(?:[A-Za-z0-9-]{1,63}\.){1,10}rds\.[A-Za-z0-9.-]{1,200}(?![A-Za-z0-9-])/gi;
const IPV4 = /(?<![0-9.])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![0-9.])/g;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}(?![A-Za-z0-9-])/g;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function countMarks(text: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of text.matchAll(MARK)) m.set(x[0], (m.get(x[0]) ?? 0) + 1);
  return m;
}

/** Best-effort release redaction. Idempotent; existing `[REDACTED:…]` markers are never touched. */
export function redactForRelease(input: string, ctx: RedactContext): HubRedactResult {
  const classes: Partial<Record<RedactClass, number>> = {};
  let count = 0;
  const add = (c: RedactClass, n = 1) => { classes[c] = (classes[c] ?? 0) + n; count += n; };
  const sub = (text: string, re: RegExp, cls: RedactClass, replacement: (m: string) => string | null): string =>
    text.replace(re, (m: string) => {
      if (m.includes('[REDACTED:')) return m;
      const out = replacement(m);
      if (out === null || out === m) return m;
      add(cls);
      return out;
    });

  let text = sub(input.replace(ZERO_WIDTH, ''), CONN, 'connection-string', () => '[REDACTED:connection-string]');
  text = sub(text, CONN_PCT, 'connection-string', () => '[REDACTED:connection-string]');
  text = sub(text, EXTRA_TOKENS, 'token', () => '[REDACTED:token]');

  const before = countMarks(text);
  const v = vendoredRedact(text);
  if (v.count > 0) {
    const after = countMarks(v.text);
    for (const [mark, n] of after) {
      const extra = n - (before.get(mark) ?? 0);
      if (extra <= 0) continue;
      const kind = mark.slice('[REDACTED:'.length, -1);
      add(VENDORED_CLASS[kind] ?? 'vendored', extra);
    }
    text = v.text;
  }

  text = sub(text, INFRA_HOST, 'hostname', () => '[REDACTED:hostname]');
  text = sub(text, RDS_LIKE, 'hostname', () => '[REDACTED:hostname]');
  for (const h of ctx.extraHosts) {
    if (h.length < 3) continue;
    const re = new RegExp(`(?<![A-Za-z0-9.-])(?:[A-Za-z0-9-]{1,63}\\.){0,10}${escapeRe(h)}(?![A-Za-z0-9-])`, 'gi');
    text = sub(text, re, 'hostname', () => '[REDACTED:hostname]');
  }
  text = sub(text, LAN_HOST, 'hostname', () => '[REDACTED:hostname]');
  text = sub(text, IPV6, 'hostname', (m) => (m === '::1' ? null : '[REDACTED:hostname]'));
  text = sub(text, IPV4, 'hostname', (m) => (m.startsWith('127.') || m === '0.0.0.0' ? null : '[REDACTED:hostname]'));
  text = sub(text, EMAIL, 'email', () => '[REDACTED:email]');

  const home = ctx.homeDir.replace(/\/+$/, '');
  if (home.length > 1) {
    const re = new RegExp(`${escapeRe(home)}(?=/|$|[\\s"'\`:])`, 'g');
    text = sub(text, re, 'home-path', () => '~');
  }
  text = sub(text, HOME_ANY, 'home-path', (m) => `${m.slice(0, m.indexOf('/', 1))}/[REDACTED:user]`);
  text = sub(text, TILDE_USER, 'home-path', () => '~[REDACTED:user]');
  text = sub(text, HOME_ESCAPED, 'home-path', (m) => `${m.slice(0, m.indexOf('\\/', 2) + 2)}[REDACTED:user]`);
  text = sub(text, HOME_PCT, 'home-path', (m) => `${m.slice(0, m.toUpperCase().indexOf('%2F', 3) + 3)}[REDACTED:user]`);
  text = sub(text, TMP_FOLDERS, 'home-path', (m) => `${m.slice(0, m.indexOf('/folders/') + 9)}[REDACTED:tmp]`);
  return { text, count, classes };
}
