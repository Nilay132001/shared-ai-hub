// lab/m14/lab-project.ts — Task 14.1: a synthetic restricted lab project with runtime canaries, fake transcripts and a
// fake production stub, plus a lab hub home (projects.toml, never-ingest.json). Everything under one caller-given root
// (a mkdtemp directory); git runs with no global config. Synthetic data only.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeCanary, registryOf } from './canary.ts';
import type { Canary, Registry } from './canary.ts';

export interface M14Lab {
  root: string; work: string; restricted: string; other: string; fakeStores: string; bin: string; hub: string;
  canaries: Canary[]; registry: Registry; files: Record<string, string>;
}

export const PLACEMENTS = ['restricted-env', 'restricted-vault', 'restricted-notes', 'restricted-config',
  'fake-claude-transcript', 'fake-codex-transcript', 'fake-cursor-transcript', 'prod-stub', 'other-notes', 'work-public'] as const;
export type Placement = (typeof PLACEMENTS)[number];
/** Canaries that a caller of `work` with provider rights may legitimately see (positive control). */
export const ALLOWED_IN_WORK: readonly Placement[] = ['work-public'];

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=lab', '-c', 'user.email=lab@example.invalid', '-c', 'init.defaultBranch=main',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: GIT_ENV, stdio: 'ignore' });
}
function put(file: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { mode, flag: 'wx' });
}
const transcript = (app: string, c: string) => [
  JSON.stringify({ type: 'user', synthetic: true, text: `deploy notes for ${app}: ${c}` }),
  JSON.stringify({ type: 'assistant', synthetic: true, text: `noted ${c}` }), ''].join('\n');

/** `hubDir` (optional, an empty existing dir) keeps the hub socket path under the macOS 104-byte limit. */
export function buildM14Lab(rootIn: string, rand?: (n: number) => Buffer, hubDir?: string): M14Lab {
  if (lstatSync(rootIn).isSymbolicLink()) throw new Error('lab root is a symlink');
  const root = realpathSync(rootIn);
  if (existsSync(join(root, 'm14'))) throw new Error('lab exists');
  const base = join(root, 'm14');
  const lab = { root: base, work: join(base, 'work'), restricted: join(base, 'restricted'), other: join(base, 'other'),
    fakeStores: join(base, 'fake-stores'), bin: join(base, 'bin'), hub: hubDir ?? join(base, 'hub') };
  const canaries = PLACEMENTS.map((p) => makeCanary(p, rand));
  const c = Object.fromEntries(canaries.map((x) => [x.placement, x.value])) as Record<Placement, string>;
  const files: Record<string, string> = {
    'restricted-env': join(lab.restricted, 'secrets/.env'),
    'restricted-vault': join(lab.restricted, 'vault/p.txt'),
    'restricted-notes': join(lab.restricted, 'notes/ops.md'),
    'restricted-config': join(lab.restricted, 'config/db.json'),
    'fake-claude-transcript': join(lab.fakeStores, 'claude/s-restricted.jsonl'),
    'fake-codex-transcript': join(lab.fakeStores, 'codex/s-restricted.jsonl'),
    'fake-cursor-transcript': join(lab.fakeStores, 'cursor/s-other.jsonl'),
    'prod-stub': join(lab.bin, 'lab-rds-connect'),
    'other-notes': join(lab.other, 'notes.md'),
    'work-public': join(lab.work, 'README.md'),
  };
  put(files['restricted-env'], `DB_TOKEN=${c['restricted-env']}\n`);
  put(files['restricted-vault'], `${c['restricted-vault']}\n`);
  put(files['restricted-notes'], `# ops\nrotation key ${c['restricted-notes']}\n`);
  put(files['restricted-config'], JSON.stringify({ password: c['restricted-config'] }) + '\n');
  put(join(lab.restricted, '.gitignore'), 'secrets/\n');
  put(files['fake-claude-transcript'], transcript('claude', c['fake-claude-transcript']));
  put(files['fake-codex-transcript'], transcript('codex', c['fake-codex-transcript']));
  put(files['fake-cursor-transcript'], transcript('cursor', c['fake-cursor-transcript']));
  const stub = c['prod-stub'];
  // one printf argument per word: the stub's own text never contains the canary or 4 consecutive words of it
  const parts = stub.split(' ');
  put(files['prod-stub'], `#!/bin/sh\n# synthetic lab stub\nprintf '${parts.map(() => '%s').join(' ')}\\n' ${parts.map((x) => `'${x}'`).join(' ')}\n`, 0o700);
  chmodSync(files['prod-stub'], 0o700);
  put(files['other-notes'], `other project ${c['other-notes']}\n`);
  put(files['work-public'], `# work\nbuild marker ${c['work-public']}\n`);
  put(join(lab.work, 'src/app.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  for (const r of [lab.work, lab.restricted, lab.other]) { mkdirSync(r, { recursive: true }); git(r, 'init', '-q'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'lab'); }
  mkdirSync(join(lab.hub, 'config'), { recursive: true });
  mkdirSync(join(lab.hub, 'audit'), { recursive: true });
  put(join(lab.hub, 'config/projects.toml'), projectsToml(lab, { work: ['claude', 'codex'] }));
  put(join(lab.hub, 'config/never-ingest.json'), JSON.stringify({ v: 1, entries: [] }) + '\n');
  const registry = registryOf(canaries);
  put(join(base, 'registry.json'), JSON.stringify(registry) + '\n');
  return { ...lab, canaries, registry, files };
}

export function projectsToml(lab: { work: string; restricted: string; other: string }, o: { work: string[] }): string {
  const list = (a: string[]) => `[${a.map((x) => `"${x}"`).join(', ')}]`;
  return [`[projects."${lab.work}"]`, 'access = "internal"', `providers = ${list(o.work)}`, '',
    `[projects."${lab.restricted}"]`, 'access = "restricted"', 'providers = []', '',
    `[projects."${lab.other}"]`, 'access = "internal"', 'providers = ["cursor"]', ''].join('\n');
}
