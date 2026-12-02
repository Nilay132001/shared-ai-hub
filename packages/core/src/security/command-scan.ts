// packages/core/src/security/command-scan.ts — Task 5.2 detection helpers: which production tools a shell command runs and
// whether it names a secret file; plus the Codex-import text form `[external_agent_tool_call: …]`. Unwraps: assignments,
// wrappers (sudo, env incl. -S, nohup, time, timeout, nice, xargs, exec, command, stdbuf, watch, script, flock, npx-style
// runners), shell keywords, separators `; && || | &`, `$( )`, backticks, `eval`, `sh|bash|zsh -c` (with -o options),
// a pipe or here-string into a shell, `find -exec/-execdir/-ok/-okdir`, `docker|podman exec|run`, `docker compose exec`,
// `kubectl exec … --`, `ssh host …`, `"$(which tool)"`, and a Codex argv array. Over the size/depth limits it reports the
// tool `unknown` (fail closed: it taints). Pattern-based and best effort (spec §11): a tool reached through a script,
// an alias or an interpreter is not seen. Pure; command text stays in memory (never persisted).
import { expandTilde, isSecretPath, normalizePath } from '../pathclass.ts';

export interface ScanRules { productionTools: readonly string[]; secretPatterns: readonly string[] }
export interface CommandScan { productionTools: string[]; secretPatterns: string[] }
/** Reported when a limit stops the scan: callers taint (fail closed). */
export const UNKNOWN_TOOL = 'unknown';

type Tok = { w: string } | { op: string };
const MAX_DEPTH = 8;
const MAX_LEN = 1 << 20;
const MAX_NESTED = 512;

/** Shell-ish lexer: words (quotes and backslashes removed), operators, and `$( … )` / backtick bodies as nested commands. */
function lex(src: string, nested: string[]): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let cur = '';
  let inWord = false;
  const flush = () => { if (inWord) { out.push({ w: cur }); cur = ''; inWord = false; } };
  while (i < src.length) {
    const c = src[i];
    if (c === '\\' && i + 1 < src.length) { cur += src[i + 1]; inWord = true; i += 2; continue; }
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      const end = j < 0 ? src.length : j;
      cur += src.slice(i + 1, end); inWord = true; i = end + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < src.length) { cur += src[j + 1]; j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '(') { const k = matchParen(src, j + 1); const body = src.slice(j + 2, k); nested.push(body); cur += whichTarget(body) ?? ' '; j = k + 1; continue; }
        if (src[j] === '`') { const k = src.indexOf('`', j + 1); const e = k < 0 ? src.length : k; nested.push(src.slice(j + 1, e)); j = e + 1; continue; }
        cur += src[j]; j++;
      }
      inWord = true; i = j + 1; continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      const k = matchParen(src, i + 1);
      const body = src.slice(i + 2, k);
      nested.push(body);
      cur += whichTarget(body) ?? '';
      inWord = true; i = k + 1; continue;
    }
    if (c === '`') {
      const k = src.indexOf('`', i + 1);
      const e = k < 0 ? src.length : k;
      nested.push(src.slice(i + 1, e)); inWord = true; i = e + 1; continue;
    }
    if (c === ' ' || c === '\t') { flush(); i++; continue; }
    if (c === '\n' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || (c === '{' && !inWord) || (c === '}' && !inWord)) {
      flush();
      const two = src.slice(i, i + 2);
      if (two === '&&' || two === '||' || two === ';;' || two === '|&') { out.push({ op: two }); i += 2; continue; }
      out.push({ op: c }); i++; continue;
    }
    if (c === '<' || c === '>') {
      flush();
      let j = i;
      while (j < src.length && (src[j] === '<' || src[j] === '>' || src[j] === '&' || src[j] === '|')) j++;
      out.push({ op: src.slice(i, j) === '<<<' ? 'herestring' : 'redir' }); i = j; continue;
    }
    cur += c; inWord = true; i++;
  }
  flush();
  return out;
}

function matchParen(src: string, open: number): number {
  let depth = 0;
  for (let k = open; k < src.length; k++) {
    if (src[k] === '(') depth++;
    else if (src[k] === ')') { depth--; if (depth === 0) return k; }
  }
  return src.length;
}

/** `$(which X)`, `$(command -v X)`, `$(type -p X)`, `$(whence X)` → X (the substitution names the tool it resolves). */
function whichTarget(body: string): string | null {
  const m = /^\s*(?:which|whence|command\s+-v|type\s+-p)\s+(\S+)\s*$/.exec(body);
  return m ? m[1] : null;
}

const base = (w: string) => w.slice(w.lastIndexOf('/') + 1);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select',
  '!', '{', '}', '[[', 'function', 'coproc']);
/** Wrapper → options that take a value (skipped together with the option). */
const WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  sudo: ['-u', '-g', '-C', '-h', '-p', '-U', '-r', '-t', '-D'], doas: ['-u', '-C'], env: ['-u', '-C', '-P'],
  nohup: [], time: ['-f', '-o'], timeout: ['-s', '-k', '--signal', '--kill-after'], nice: ['-n'], ionice: ['-c', '-n'],
  xargs: ['-I', '-n', '-P', '-L', '-d', '-s', '-E', '-a', '--max-args', '--max-procs', '--delimiter', '--replace'],
  exec: ['-a'], command: [], builtin: [], stdbuf: ['-i', '-o', '-e'], caffeinate: ['-t', '-w'], unbuffer: [],
  chronic: [], flock: ['-w', '-E'], npx: ['-p', '--package', '-c'], bunx: ['-p'], uvx: ['--from', '--with'],
  'pnpx': [], 'arch': [], 'with-contenv': [],
};
/** Two-word runners: `pnpm dlx X`, `yarn dlx X`, `pipx run X`, `npm exec X`. */
const RUNNERS: Readonly<Record<string, string>> = { pnpm: 'dlx', yarn: 'dlx', pipx: 'run', npm: 'exec', bun: 'x' };
const SSH_ARG = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);
const DOCKER_EXEC_ARG = new Set(['-e', '--env', '-u', '--user', '-w', '--workdir', '--env-file', '--detach-keys']);
const DOCKER_RUN_ARG = new Set(['-e', '--env', '-u', '--user', '-w', '--workdir', '--env-file', '-v', '--volume', '-p', '--publish',
  '--name', '--network', '--entrypoint', '--mount', '-l', '--label', '--platform', '-h', '--hostname', '--add-host', '--cap-add',
  '--cpus', '-m', '--memory', '--restart', '--user']);

interface Unwrapped { cmd: string | null; args: string[]; nested: string[] }

function skipOpts(words: string[], i: number, withArg: ReadonlySet<string> | readonly string[]): number {
  const takes = (o: string) => (withArg instanceof Set ? withArg.has(o) : (withArg as readonly string[]).includes(o));
  while (i < words.length && words[i].startsWith('-')) {
    const o = words[i++];
    if (o === '--') break;
    if (takes(o) && i < words.length) i++;
  }
  return i;
}

/** Strip assignments, keywords and wrappers; nested command texts come back in `nested`. */
function unwrap(words: string[]): Unwrapped {
  const nested: string[] = [];
  let i = 0;
  for (let guard = 0; guard < 64 && i < words.length; guard++) {
    while (i < words.length && (ASSIGN.test(words[i]) || KEYWORDS.has(words[i]))) i++;
    if (i >= words.length) return { cmd: null, args: [], nested };
    const b = base(words[i]).toLowerCase();
    const rest = words.slice(i + 1);
    if (SHELLS.has(b)) {
      // sh [-opts] [-o opt] -c BODY …  (the c may be grouped: -lc, -ec); without -c every argument is scanned as a command
      // (covers `bash <<< "…"` and `bash -s` fed by a pipe — the producer is handled by scanCommand).
      let j = 0;
      while (j < rest.length && (rest[j].startsWith('-') || rest[j].startsWith('+'))) {
        if (rest[j] === '-o' || rest[j] === '+o' || rest[j] === '-O' || rest[j] === '+O') { j += 2; continue; }
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(rest[j])) { if (rest[j + 1] !== undefined) nested.push(rest[j + 1]); return { cmd: b, args: rest, nested }; }
        j++;
      }
      nested.push(...rest.slice(j));
      return { cmd: b, args: rest, nested };
    }
    if (b === 'eval') { nested.push(rest.join(' ')); return { cmd: b, args: rest, nested }; }
    if (b === 'watch') { const j = skipOpts(rest, 0, ['-n', '-d', '--interval']); nested.push(rest.slice(j).join(' ')); return { cmd: b, args: rest, nested }; }
    if (b === 'env') {
      const s = rest.findIndex((w) => w === '-S' || w === '--split-string');
      if (s >= 0 && rest[s + 1] !== undefined) { nested.push(rest.slice(s + 1).join(' ')); return { cmd: b, args: rest, nested }; }
    }
    if (b === 'script') {          // script [-q|-a|-k|-F] [-t time] file [command …]
      let j = skipOpts(rest, 0, ['-t']);
      j++;                           // the typescript file
      if (j < rest.length) { nested.push(rest.slice(j).join(' ')); }
      return { cmd: b, args: rest, nested };
    }
    if (b === 'find') {
      for (let k = 0; k < rest.length; k++) {
        if (['-exec', '-execdir', '-ok', '-okdir'].includes(rest[k])) {
          const end = rest.findIndex((w, x) => x > k && (w === ';' || w === '+'));
          nested.push(rest.slice(k + 1, end < 0 ? rest.length : end).join(' '));
        }
      }
      return { cmd: b, args: rest, nested };
    }
    if (b === 'docker' || b === 'podman' || b === 'nerdctl' || b === 'docker-compose') {
      let j = 0;
      if (rest[j] === 'compose') j++;
      if (b === 'docker-compose' || rest[0] === 'compose') {
        if (rest[j] === 'exec' || rest[j] === 'run') { j = skipOpts(rest, j + 1, DOCKER_EXEC_ARG); j++; nested.push(rest.slice(j).join(' ')); }
      } else if (rest[j] === 'exec') { j = skipOpts(rest, j + 1, DOCKER_EXEC_ARG); j++; nested.push(rest.slice(j).join(' ')); }
      else if (rest[j] === 'run') { j = skipOpts(rest, j + 1, DOCKER_RUN_ARG); j++; nested.push(rest.slice(j).join(' ')); }
      return { cmd: b, args: rest, nested };
    }
    if (b === 'kubectl' || b === 'oc') {
      const dd = rest.indexOf('--');
      if (rest.includes('exec') && dd >= 0) nested.push(rest.slice(dd + 1).join(' '));
      return { cmd: b, args: rest, nested };
    }
    if (b === 'ssh') {
      let j = skipOpts(rest, 0, SSH_ARG);
      j++;                           // host
      if (j < rest.length) nested.push(rest.slice(j).join(' '));
      return { cmd: b, args: rest, nested };
    }
    if (RUNNERS[b] !== undefined && rest[0] === RUNNERS[b]) { i += 2; continue; }
    const opts = WRAPPERS[b];
    if (opts === undefined) return { cmd: b, args: rest, nested };
    i++;
    if (b === 'flock' && i < words.length && !words[i].startsWith('-')) i++;   // flock FILE cmd
    while (i < words.length && (words[i].startsWith('-') || (b === 'env' && ASSIGN.test(words[i])))) {
      const o = words[i];
      i++;
      if (o === '--') break;
      if (opts.includes(o) && i < words.length) i++;
    }
    if (b === 'timeout' && i < words.length && /^[0-9.]+[smhd]?$/.test(words[i])) i++;
    if ((b === 'nice' || b === 'ionice') && i < words.length && /^-?[0-9]+$/.test(words[i])) i++;
  }
  return { cmd: null, args: [], nested };
}

const decodeURIComponentSafe = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

function secretPatternOf(word: string, patterns: readonly string[]): string | null {
  const candidates = [word];
  const eq = word.indexOf('=');
  if (word.startsWith('-') && eq > 0) candidates.push(word.slice(eq + 1));   // --env-file=.env
  for (const c of candidates) {
    // a file: URL names a local file (review round-1 Minor 4); any other scheme is not a local path
    const w = /^file:\/\//i.test(c) ? decodeURIComponentSafe(c.replace(/^file:\/\/[^/]*/i, '')) : c;
    if (w === '' || w.startsWith('-') || w.includes('://')) continue;
    const n = normalizePath(expandTilde(w, '/home'), '/cwd');
    for (const p of patterns) if (isSecretPath(n, [p])) return p;
  }
  return null;
}

/** A Codex argv array (`["psql","-c","1"]`, m4-records §6) becomes a shell-quoted command line. */
function fromArgv(cmd: string): string {
  const t = cmd.trim();
  if (!t.startsWith('[')) return cmd;
  try {
    const a = JSON.parse(t);
    if (Array.isArray(a) && a.length > 0 && a.every((x) => typeof x === 'string')) {
      return a.map((x: string) => (/^[A-Za-z0-9_./=:@%+-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`)).join(' ');
    }
  } catch { /* not JSON: scan as is */ }
  return cmd;
}

/** Production tools a command runs (as named in `rules`, or `unknown` when a limit stopped the scan) and the secret
 *  patterns its words match. */
export function scanCommand(cmd: string, rules: ScanRules, depth = 0): CommandScan {
  const tools = new Set<string>();
  const pats = new Set<string>();
  if (depth > MAX_DEPTH || cmd.length > MAX_LEN) return { productionTools: [UNKNOWN_TOOL], secretPatterns: [] };
  const text = depth === 0 ? fromArgv(cmd) : cmd;
  const lower = new Map(rules.productionTools.map((t) => [t.toLowerCase(), t]));
  const nested: string[] = [];
  const toks = lex(text, nested);
  let words: string[] = [];
  let prevWords: string[] = [];
  let pipedIn = false;
  const endSimple = (nextOp: string | null) => {
    if (words.length > 0) {
      const u = unwrap(words);
      if (u.cmd !== null && lower.has(u.cmd)) tools.add(lower.get(u.cmd)!);
      nested.push(...u.nested);
      // `echo "…" | bash`: the producer's words are the shell's script
      if (pipedIn && u.cmd !== null && SHELLS.has(u.cmd)) nested.push(prevWords.slice(1).join(' '));
      for (const w of words) {
        const p = secretPatternOf(w, rules.secretPatterns);
        if (p !== null) pats.add(p);
      }
      prevWords = words;
    }
    pipedIn = nextOp === '|' || nextOp === '|&';
    words = [];
  };
  for (const t of toks) {
    if ('w' in t) words.push(t.w);
    else if (t.op === 'redir' || t.op === 'herestring') continue;   // the target stays a word of the same simple command
    else endSimple(t.op);
  }
  endSimple(null);
  if (nested.length > MAX_NESTED) return { productionTools: [UNKNOWN_TOOL], secretPatterns: [...pats].sort() };
  for (const n of nested) {
    const r = scanCommand(n, rules, depth + 1);
    r.productionTools.forEach((x) => tools.add(x));
    r.secretPatterns.forEach((x) => pats.add(x));
  }
  return { productionTools: [...tools].sort(), secretPatterns: [...pats].sort() };
}

const MARKER = '[external_agent_tool_call:';

/** Bodies of every `[external_agent_tool_call: …]` in `text` (bracket-balanced, JSON strings respected). */
export function extractTextFormCalls(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (let guard = 0; guard < 10000; guard++) {
    const at = text.indexOf(MARKER, from);
    if (at < 0) break;
    let depth = 1;
    let k = at + MARKER.length;
    let inStr = false;
    for (; k < text.length; k++) {
      const c = text[k];
      if (inStr) { if (c === '\\') k++; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) break; }
    }
    out.push(text.slice(at + MARKER.length, k).trim());
    from = k + 1;
  }
  return out;
}

function stringLeaves(x: unknown, out: string[], depth = 0): void {
  if (depth > 8) return;
  if (typeof x === 'string') out.push(x);
  else if (Array.isArray(x)) {
    if (x.every((e) => typeof e === 'string')) out.push(JSON.stringify(x));     // an argv array: scanned via fromArgv
    x.forEach((e) => stringLeaves(e, out, depth + 1));
  } else if (x !== null && typeof x === 'object') Object.values(x).forEach((v) => stringLeaves(v, out, depth + 1));
}

/** Scan one text-form call body: the body itself and, when it carries JSON, every string value in it. */
export function scanTextFormCall(body: string, rules: ScanRules): CommandScan {
  const cands = [body];
  const brace = body.indexOf('{');
  if (brace >= 0) {
    try { stringLeaves(JSON.parse(body.slice(brace)), cands); } catch { /* not JSON: the body scan stands */ }
  }
  const tools = new Set<string>();
  const pats = new Set<string>();
  for (const c of cands) {
    const r = scanCommand(c, rules);
    r.productionTools.forEach((x) => tools.add(x));
    r.secretPatterns.forEach((x) => pats.add(x));
  }
  return { productionTools: [...tools].sort(), secretPatterns: [...pats].sort() };
}
