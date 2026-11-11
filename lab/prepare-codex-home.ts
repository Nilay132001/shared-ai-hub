// lab/prepare-codex-home.ts
// Creates the isolated lab CODEX_HOME (<lab root>/codex-home/home) and an empty review workspace, and writes ONE
// stable hooks.json for review and trust via /hooks. No model call; never touches ~/.codex; writes no trust state.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LAB_ROOT, checkLabDir, safeLabDir, safeWriteFile } from './lib/paths.ts';
import { RECORDER, codexHooksJson, codexHooksSha } from './configs.ts';
import { CODEX_BIN } from './lab-policy.ts';

export const CODEX_HOME_TOKEN = 'codex-home';
export type PrepareStatus = 'written' | 'unchanged' | 'rewritten';
export interface CodexHome { home: string; workspace: string; hooksFile: string; sha256: string; status: PrepareStatus }

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function readHooks(hooksFile: string): string | null {
  let st: Stats;
  try { st = lstatSync(hooksFile); } catch { return null; }
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`not a regular file: ${hooksFile}`);
  return readFileSync(hooksFile, 'utf8');
}

export function prepareCodexHome(root: string, recorder: string, rewrite = false): CodexHome {
  const home = safeLabDir(root, CODEX_HOME_TOKEN, 'home');
  const workspace = safeLabDir(root, CODEX_HOME_TOKEN, 'workspace');
  const hooksFile = join(home, 'hooks.json');
  const content = codexHooksJson(recorder);
  const existing = readHooks(hooksFile);
  let status: PrepareStatus = 'written';
  if (existing === content) status = 'unchanged'; // left untouched so the reviewed trust is preserved
  else {
    if (existing !== null && !rewrite) {
      throw new Error(`${hooksFile} differs from the lab hooks; pass --rewrite to replace it, then re-review trust with /hooks`);
    }
    if (existing !== null) status = 'rewritten';
    safeWriteFile(home, hooksFile, content);
  }
  return { home, workspace, hooksFile, sha256: sha(content), status };
}

// Run-lab precondition: never creates anything, never reads credentials.
export function verifyCodexHome(root: string, recorder: string): string {
  const fail = 'run prepare-codex-home and the /hooks review first';
  let home: string;
  try { home = checkLabDir(root, CODEX_HOME_TOKEN, 'home'); } catch { throw new Error(`no lab CODEX_HOME: ${fail}`); }
  let text: string | null;
  try { text = readHooks(join(home, 'hooks.json')); } catch { text = null; }
  if (text === null || sha(text) !== codexHooksSha(recorder)) throw new Error(`lab hooks.json missing or changed: ${fail}`);
  return home;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { rewrite: { type: 'boolean', default: false } } });
  const r = prepareCodexHome(DEFAULT_LAB_ROOT, RECORDER, values.rewrite);
  const env = `CODEX_HOME=${q(r.home)}`;
  console.log(`hooks.json ${r.status}: ${r.hooksFile}`);
  console.log(`sha256 ${r.sha256}`);
  if (r.status === 'rewritten') console.log('hooks.json changed: trust must be re-reviewed with /hooks before any lab run.');
  console.log('\n1) Log in to Codex inside the lab home (not ~/.codex):');
  console.log(`   ${env} ${q(CODEX_BIN)} login`);
  console.log('2) Review and trust the lab hooks interactively in the empty workspace, then quit:');
  console.log(`   cd ${q(r.workspace)} && ${env} ${q(CODEX_BIN)}`);
  console.log(`   then type /hooks, check each handler runs: node ${q(RECORDER)} --app codex --event <Event>, and trust them.`);
}
