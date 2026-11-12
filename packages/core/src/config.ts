// packages/core/src/config.ts — projects.toml (spec §5, §7.1). Restricted by default; any parse error rejects the file.
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { AccessLevel, App } from './types.ts';
import { isAccessLevel, isApp } from './types.ts';

export interface ProjectPolicy { access: AccessLevel; providers: App[]; crossProjectReads: boolean }
export interface ProjectsConfig { projects: Map<string, ProjectPolicy>; errors: string[] }

export const RESTRICTED_DEFAULT: Readonly<ProjectPolicy> = Object.freeze({
  access: 'restricted', providers: Object.freeze([]) as unknown as App[], crossProjectReads: false,
});

const HEADER = /^\[projects\."((?:[^"\\]|\\.)*)"\]$/;
const KV = /^([a-z_]+)\s*=\s*(.+)$/;
const STR = /^"((?:[^"\\]|\\.)*)"$/;

const unescape = (s: string) => s.replace(/\\(["\\])/g, '$1');
const canonical = (p: string): string => { try { return realpathSync.native(p); } catch { return resolve(p); } };

function parseValue(raw: string): string | string[] | boolean | undefined {
  const v = raw.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  const s = STR.exec(v);
  if (s) return unescape(s[1]);
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim();
    if (inner === '') return [];
    const items = inner.split(',').map((x) => STR.exec(x.trim()));
    return items.every(Boolean) ? items.map((m) => unescape(m![1])) : undefined;
  }
  return undefined;
}

export function parseProjectsToml(text: string): ProjectsConfig {
  const errors: string[] = [];
  const parsed = new Map<string, Partial<ProjectPolicy>>();
  let current: Partial<ProjectPolicy> | null = null;
  text.split('\n').forEach((rawLine, i) => {
    const line = rawLine.replace(/\s+#.*$|^#.*$/, '').trim();
    const at = `line ${i + 1}`;
    if (line === '') return;
    const h = HEADER.exec(line);
    if (h) {
      const p = unescape(h[1]);
      if (!isAbsolute(p)) { errors.push(`${at}: project path must be absolute: ${p}`); current = null; return; }
      const key = canonical(p);
      if (parsed.has(key)) { errors.push(`${at}: duplicate project ${p}`); current = null; return; }
      current = {};
      parsed.set(key, current);
      return;
    }
    const kv = KV.exec(line);
    if (!kv) { errors.push(`${at}: cannot parse: ${line}`); return; }
    if (!current) { errors.push(`${at}: key outside a [projects."<path>"] table: ${kv[1]}`); return; }
    const value = parseValue(kv[2]);
    const cur: Partial<ProjectPolicy> = current;
    const field = kv[1] === 'cross_project_reads' ? 'crossProjectReads' : kv[1];
    if (field in cur) { errors.push(`${at}: duplicate key ${kv[1]}`); return; }
    if (kv[1] === 'access') {
      if (!isAccessLevel(value)) { errors.push(`${at}: access must be restricted, internal or open`); return; }
      cur.access = value;
    } else if (kv[1] === 'providers') {
      if (!Array.isArray(value) || !value.every(isApp)) { errors.push(`${at}: providers must be a list of claude, codex, cursor`); return; }
      cur.providers = [...value];
    } else if (kv[1] === 'cross_project_reads') {
      if (typeof value !== 'boolean') { errors.push(`${at}: cross_project_reads must be true or false`); return; }
      cur.crossProjectReads = value;
    } else {
      errors.push(`${at}: unknown key ${kv[1]}`);
    }
  });
  for (const [path, p] of parsed) if (p.access === undefined) errors.push(`project ${path}: access is required`);
  if (errors.length > 0) return { projects: new Map(), errors };
  const projects = new Map<string, ProjectPolicy>();
  for (const [path, p] of parsed) {
    projects.set(path, { access: p.access!, providers: p.providers ?? [], crossProjectReads: p.crossProjectReads ?? false });
  }
  return { projects, errors };
}

export function loadProjectsConfig(file: string): ProjectsConfig {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { projects: new Map(), errors: [] };
    return { projects: new Map(), errors: [`cannot read ${file}: ${(e as Error).message}`] };
  }
  return parseProjectsToml(text);
}

export function policyFor(cfg: ProjectsConfig, repoPath: string): ProjectPolicy {
  const p = cfg.projects.get(canonical(repoPath));
  const src = p ?? RESTRICTED_DEFAULT;
  return { access: src.access, providers: [...src.providers], crossProjectReads: src.crossProjectReads };
}
