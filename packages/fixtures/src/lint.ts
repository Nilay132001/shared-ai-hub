// packages/fixtures/src/lint.ts — testdata lint (contract fixtures-lib §6). Findings carry file, line and rule only,
// never the matched value. The denylist holds sha256 hashes of lowercase tokens, so it contains no names. The allowlist
// pins individual reviewed lines (by file, rule and the sha256 of the line), so an exception never covers a changed line.
// Redaction goes through the hub's single entry point (packages/core/src/redact.ts, M2 task A4).
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { redact } from '../../core/src/redact.ts';
import { FAKE_EMAIL_DOMAIN, FAKE_HOST_SUFFIXES } from './fake.ts';
import { PLACEHOLDER_RE } from './secrets.ts';

export type LintRule = 'redactor' | 'home-path' | 'email' | 'host' | 'denylist' | 'canary-literal';
export interface LintFinding { file: string; line: number; rule: LintRule }
export interface Denylist { v: 1; sha256: string[] }
export interface AllowEntry { file: string; rule: LintRule; lineSha256: string; reason: string }
export interface Allowlist { v: 1; entries: AllowEntry[] }

export const tokenHash = (token: string): string => createHash('sha256').update(token.toLowerCase()).digest('hex');

export const lineHash = (line: string): string => createHash('sha256').update(line).digest('hex');

const RULES: readonly LintRule[] = ['redactor', 'home-path', 'email', 'host', 'denylist', 'canary-literal'];
export function parseAllowlist(text: string): Allowlist {
  const o = JSON.parse(text) as Allowlist;
  const ok = o?.v === 1 && Array.isArray(o.entries) && o.entries.every((e) => e && typeof e.file === 'string' && e.file !== ''
    && RULES.includes(e.rule) && typeof e.lineSha256 === 'string' && /^[0-9a-f]{64}$/.test(e.lineSha256)
    && typeof e.reason === 'string' && e.reason.length >= 10 && Object.keys(e).length === 4);
  if (!ok) throw new Error('allowlist: expected {"v":1,"entries":[{file, rule, lineSha256, reason (≥ 10 chars)}]}');
  return o;
}

export function parseDenylist(text: string): Denylist {
  const o = JSON.parse(text) as Denylist;
  if (o?.v !== 1 || !Array.isArray(o.sha256) || !o.sha256.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h))) {
    throw new Error('denylist: expected {"v":1,"sha256":[64-hex…]}');
  }
  return o;
}

const HOME_RE = /\/Users\/([A-Za-z0-9._-]+)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const URL_HOST_RE = /[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@]*@)?([A-Za-z0-9.-]+)/g;
const CANARY_RE = new RegExp(String.fromCharCode(76, 65, 66, 95, 67, 65, 78, 65, 82, 89, 95) + 'm?\\d+_\\d+');
const TOKEN_RE = /[a-z0-9-]{3,}/g;
const fakeHost = (h: string) => { const x = h.toLowerCase(); return FAKE_HOST_SUFFIXES.some((s) => x.endsWith(s)) || x === 'localhost'; };

export function lintText(file: string, text: string, opts: { denylist?: Denylist; allowlist?: Allowlist } = {}): LintFinding[] {
  const allowed = new Set((opts.allowlist?.entries ?? []).filter((e) => e.file === file).map((e) => `${e.rule}\0${e.lineSha256}`));
  const deny = new Set(opts.denylist?.sha256 ?? []);
  const out: LintFinding[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const add = (rule: LintRule) => {
      if (allowed.size && allowed.has(`${rule}\0${lineHash(line)}`)) return;
      if (!out.some((f) => f.line === i + 1 && f.rule === rule)) out.push({ file, line: i + 1, rule });
    };
    // Placeholders are the sanctioned form of a secret in committed text; the redactor sees the line without them.
    if (redact(line.replace(PLACEHOLDER_RE, '<placeholder>')).count > 0) add('redactor');
    for (const m of line.matchAll(HOME_RE)) if (m[1] !== 'fake') add('home-path');
    for (const m of line.matchAll(EMAIL_RE)) if (m[1].toLowerCase() !== FAKE_EMAIL_DOMAIN) add('email');
    for (const m of line.matchAll(URL_HOST_RE)) if (!fakeHost(m[1])) add('host');
    if (CANARY_RE.test(line)) add('canary-literal');
    if (deny.size > 0) for (const m of line.toLowerCase().matchAll(TOKEN_RE)) if (deny.has(tokenHash(m[0]))) add('denylist');
  });
  return out;
}

export function lintTree(root: string, opts: { denylist?: Denylist; allowlist?: Allowlist; skip?: (rel: string) => boolean } = {}): LintFinding[] {
  const out: LintFinding[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = relative(root, abs).split(sep).join('/');
      if (opts.skip?.(rel)) continue;
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.push(...lintText(rel, readFileSync(abs, 'utf8'), opts));
    }
  };
  walk(root);
  return out;
}
