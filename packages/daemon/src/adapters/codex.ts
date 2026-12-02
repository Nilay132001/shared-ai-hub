// packages/daemon/src/adapters/codex.ts — Codex store adapter (master plan 4.3). Store root = a CODEX_HOME-shaped dir:
// `sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`, `state_5.sqlite` (`threads`), `external_agent_session_imports.json`.
// The state DB is NEVER opened as a normal SQLite connection (review C2: even a read-only open creates or rewrites
// `-wal`/`-shm` of a WAL database). Two read paths (coordinator ruling on review N-I1):
//   - REAL store (any store without a valid synthetic marker): opened with `file:…?mode=ro&immutable=1`, which reads the
//     main file only and touches no file. Nothing is ever copied. While the gate is closed the phase-1 query itself
//     selects only rows whose cwd is the lab root or below it, so non-lab rows are never materialised, logged or cached.
//     Known limit: `immutable=1` ignores the `-wal`, so rows Codex has not checkpointed yet are missed until it does,
//     and a page changing under the reader can make a query fail; any open or query error → no rows (fail closed),
//     counted in `dbErrors` / `lastDbError`.
//   - SYNTHETIC store with an explicit `cacheDir` (tests only): the DB + `-wal` are copied through store-fs into that
//     0700 dir and the copy is opened (sees uncheckpointed rows; used by 4.6's WAL test). No default cache dir exists.
// `threads` is read in two phases (review I2): filter columns first, optional columns only `WHERE id = ?` for an allowed
// session. Imported threads are detected from the imports file and from `[external_agent_tool_call: …]` lines, which
// become text-form tool calls (spec §3). ALL record shapes and column names are 'assumed' (codex-shapes.ts).
import { mkdirSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { AdapterSession } from '../adapter.ts';
import { isInside } from '../canonical.ts';
import { BaseAdapter, emptyDraft } from './base.ts';
import type { AdapterOptions, Draft, LineHandler, LineResult, RawMeta } from './base.ts';
import { CODEX_SHAPES, IMPORTS_FILE, STATE_DB, TEXT_FORM_RE, THREADS_OPTIONAL, THREADS_REQUIRED, THREADS_TIME_UNIT_MS } from './codex-shapes.ts';
import { parseObject, readLines } from './jsonl.ts';
import { AdapterError, parseIsoMs } from './record.ts';
import type { HubSessionMeta, ImportInfo } from './record.ts';
import { lstatStoreFile, readStoreBytes, readStoreText } from './store-fs.ts';
import type { App } from '../../../core/src/types.ts';
import { isApp } from '../../../core/src/types.ts';

export interface CodexOptions extends AdapterOptions {
  /** SYNTHETIC stores only (tests): private dir for a copy of the state DB (0700, outside the store), so the copy sees
   *  uncheckpointed WAL rows. Ignored for real stores, which are never copied. No default. */
  cacheDir?: string;
}

interface ThreadRow { id: string; cwd: string | null; rollout_path: string | null; updated_at: number | null }
type ThreadExtra = { created_at?: number | null; title?: string | null; git_branch?: string | null; git_sha?: string | null; model?: string | null };

const ROLLOUT_RE = /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const MAX_DB_BYTES = 2 * 1024 * 1024 * 1024;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const ms = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v * THREADS_TIME_UNIT_MS) : null);

export function parseTextForm(line: string): { name: string; command: string | null } | null {
  const m = TEXT_FORM_RE.exec(line);
  if (!m) return null;
  const rest = m[2] ?? '';
  let command: string | null = rest || null;
  try {
    const input = JSON.parse(rest) as { command?: unknown };
    if (input && typeof input === 'object') command = typeof input.command === 'string' ? input.command : Array.isArray(input.command) ? input.command.join(' ') : null;
  } catch { /* not JSON: keep the raw text as the command so detection still sees it */ }
  return { name: m[1], command };
}

export class CodexAdapter extends BaseAdapter {
  readonly app = 'codex' as const;
  protected readonly shapes = CODEX_SHAPES;
  protected readonly linesCarryCwd = true;
  readonly #cacheOpt: string | undefined;
  #cache: string | null = null;
  #copySig: string | null = null;
  dbErrors = 0;
  lastDbError: string | null = null;      // error code only, never a value
  constructor(o: CodexOptions) {
    super(o);
    this.#cacheOpt = o.cacheDir;
  }

  /** Copy mode only for a synthetic store with an explicit cache dir; every real store is read with immutable=1. */
  private get copyMode(): boolean { return this.storeKind === 'synthetic' && this.#cacheOpt !== undefined; }

  private cacheDir(): string {
    if (this.#cache) return this.#cache;
    if (!this.copyMode) throw new AdapterError('io-error', 'no copy for this store', 'copy-not-allowed');
    const d = resolve(this.#cacheOpt!);
    if (isInside(d, this.storeRoot) || isInside(this.storeRoot, d)) throw new AdapterError('io-error', 'cache dir overlaps the store', 'cache-in-store');
    mkdirSync(d, { recursive: true, mode: 0o700 });
    this.#cache = d;
    return d;
  }

  /** Real store: `immutable=1` read-only connection on the store file itself (touches no file, ignores the -wal). */
  private async openImmutable(): Promise<DatabaseSync | null> {
    const src = join(this.storeRoot, STATE_DB);
    const before = await lstatStoreFile(this.storeRoot, src);   // store-fs: inside the root, no symlink, regular file
    if (!before) return null;
    const url = pathToFileURL(src);
    url.searchParams.set('mode', 'ro');
    url.searchParams.set('immutable', '1');
    const db = new DatabaseSync(url, { readOnly: true });
    const after = await lstatStoreFile(this.storeRoot, src);
    if (!after || after.ino !== before.ino || after.dev !== before.dev) { db.close(); throw new AdapterError('io-error', 'state DB replaced while opening', 'replaced'); }
    return db;
  }

  /** Copy of state_5.sqlite (+ -wal) in the cache dir, refreshed when the source changes. null = no DB in the store. */
  private async dbCopy(): Promise<string | null> {
    const src = join(this.storeRoot, STATE_DB);
    const sig = async () => {
      const st = await lstatStoreFile(this.storeRoot, src);
      if (!st) return null;
      const w = await lstatStoreFile(this.storeRoot, `${src}-wal`);
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}|${w ? `${w.ino}:${w.size}:${w.mtimeMs}` : '-'}`;
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await sig();
      if (before === null) return null;
      const dst = join(this.cacheDir(), 'state.sqlite');
      if (before === this.#copySig) return dst;
      const db = await readStoreBytes(this.storeRoot, src, MAX_DB_BYTES);
      const wal = (await lstatStoreFile(this.storeRoot, `${src}-wal`)) ? await readStoreBytes(this.storeRoot, `${src}-wal`, MAX_DB_BYTES) : Buffer.alloc(0);
      writeFileSync(dst, db, { mode: 0o600 });
      writeFileSync(`${dst}-wal`, wal, { mode: 0o600 });
      writeFileSync(`${dst}-shm`, Buffer.alloc(0), { mode: 0o600 });     // never reuse a stale index for a new WAL
      if ((await sig()) === before) { this.#copySig = before; return dst; }  // source changed mid-copy → copy again once
      this.#copySig = null;
    }
    this.dbErrors++;
    return null;
  }

  /** Runs `fn` on the state DB (immutable for real stores, the copy for synthetic stores with a cache dir). Missing DB →
   *  null; ANY open or query error → null (fail closed: no rows), counted in dbErrors with its code in lastDbError. */
  private async withDb<T>(fn: (q: (sql: string, ...params: (string | number)[]) => Record<string, unknown>[]) => T): Promise<T | null> {
    const fail = (e: unknown): null => {
      this.dbErrors++;
      this.lastDbError = e instanceof AdapterError ? (e.reason ?? e.code) : ((e as { code?: string }).code ?? 'sqlite-error');
      return null;
    };
    let db: DatabaseSync | null;
    try {
      if (this.copyMode) { const file = await this.dbCopy(); db = file ? new DatabaseSync(file) : null; }
      else db = await this.openImmutable();
    } catch (e) { return fail(e); }
    if (!db) return null;
    try { return fn((sql, ...params) => this.query(db, sql, params)); } catch (e) { return fail(e); } finally { db.close(); }
  }
  /** Every SQL statement goes through here (tests record them: review I2). */
  protected query(db: DatabaseSync, sql: string, params: (string | number)[]): Record<string, unknown>[] {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  }

  /** Phase 1: the columns the lab filter needs. Real store with the gate closed: only rows whose cwd is the lab root or
   *  below it are selected (SQLite LIKE is ASCII case-insensitive, like M3's case-folded isInside; the JS filter re-checks).
   *  Otherwise every row. Missing assumed columns → store drift, []. */
  async threads(): Promise<ThreadRow[]> {
    return (await this.withDb((q) => {
      const cols = new Set(q('PRAGMA table_info(threads)').map((c) => String(c.name)));
      if (cols.size === 0) return [];
      const missing = THREADS_REQUIRED.filter((c) => !cols.has(c));
      if (missing.length) {
        this.drift(null, { kind: 'store-layout-changed', recordType: 'threads', keypath: missing.join(','), expectedType: null, seenType: null, source: { file: STATE_DB, offset: 0 } });
        return [];
      }
      const base = 'SELECT "id", "cwd", "rollout_path", "updated_at" FROM threads';
      if (!this.real || this.o.gateOpen()) return q(base) as unknown as ThreadRow[];
      const lab = resolve(this.o.labRoot);
      const esc = lab.replace(/[\\%_]/g, (c) => `\\${c}`);
      return q(`${base} WHERE "cwd" LIKE ? ESCAPE '\\' OR "cwd" LIKE ? ESCAPE '\\'`, esc, `${esc}/%`) as unknown as ThreadRow[];
    })) ?? [];
  }
  /** Phase 2: optional columns of ONE allowed thread. */
  private async threadExtra(id: string): Promise<ThreadExtra> {
    return (await this.withDb((q) => {
      const cols = new Set(q('PRAGMA table_info(threads)').map((c) => String(c.name)));
      const sel = THREADS_OPTIONAL.filter((c) => cols.has(c) && c !== 'archived');
      if (!sel.length) return {};
      return (q(`SELECT ${sel.map((c) => `"${c}"`).join(', ')} FROM threads WHERE id = ?`, id)[0] ?? {}) as ThreadExtra;
    })) ?? {};
  }

  private async rollouts(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const base = join(this.storeRoot, 'sessions');
    let entries: string[];
    try { entries = (await readdir(base, { recursive: true })).map(String); } catch { return out; }
    for (const rel of entries.sort()) {
      const m = ROLLOUT_RE.exec(rel.split('/').pop()!);
      if (m && /^\d{4}\/\d{2}\/\d{2}\/[^/]+$/.test(rel)) out.set(m[1], join(base, rel));
    }
    return out;
  }

  private async imports(): Promise<Map<string, ImportInfo>> {
    const out = new Map<string, ImportInfo>();
    let text: string;
    try { text = await readStoreText(this.storeRoot, join(this.storeRoot, IMPORTS_FILE), 16 * 1024 * 1024); }
    catch (e) {
      if (!(e instanceof AdapterError && e.code === 'store-missing')) this.drift(null, { kind: 'store-layout-changed', recordType: 'imports', keypath: null, expectedType: null, seenType: null, source: { file: IMPORTS_FILE, offset: 0 } });
      return out;
    }
    const o = parseObject(text);
    const list = o && Array.isArray(o.imports) ? (o.imports as unknown[]) : null;
    if (!list) { this.drift(null, { kind: 'store-layout-changed', recordType: 'imports', keypath: 'imports', expectedType: 'array', seenType: null, source: { file: IMPORTS_FILE, offset: 0 } }); return out; }
    for (const e of list) {
      if (!e || typeof e !== 'object') continue;
      const r = e as Record<string, unknown>;
      const id = str(r.codex_thread_id);
      const from = str(r.source);
      if (id) out.set(id, { from: (isApp(from) ? from : 'claude') as App, externalSessionId: str(r.source_session_id), detectedBy: 'imports-json' });
    }
    return out;
  }

  private labCandidate(row: ThreadRow | undefined): boolean {
    if (!this.real || this.o.gateOpen()) return true;
    return !!row?.cwd && isInside(resolve(row.cwd), resolve(this.o.labRoot));
  }
  /** A rollout path from the DB is used only if it lies inside this store root (never follow a path out of the store). */
  private rolloutFor(id: string, row: ThreadRow | undefined, files: Map<string, string>): string | null {
    const p = row?.rollout_path ? resolve(this.storeRoot, row.rollout_path) : null;
    if (p && this.inside(p)) return p;
    return files.get(id) ?? null;
  }

  protected async listCandidates(): Promise<AdapterSession[]> {
    const rows = new Map((await this.threads()).map((r) => [r.id, r]));
    const files = this.real ? new Map<string, string>() : await this.rollouts();   // real: never walk rollouts
    const ids = new Set([...rows.keys(), ...files.keys()]);
    const out: AdapterSession[] = [];
    for (const id of ids) {
      const row = rows.get(id);
      if (!this.labCandidate(row) || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) continue;
      const f = this.rolloutFor(id, row, files);
      let updatedAt = ms(row?.updated_at) ?? 0;
      const st = f ? await lstatStoreFile(this.storeRoot, f) : null;
      if (!row && !st) continue;                       // no thread row and no regular rollout file (e.g. a symlink)
      if (st) updatedAt = Math.max(updatedAt, Math.trunc(st.mtimeMs));
      out.push({ sessionId: id, updatedAt });
    }
    return out;
  }

  protected async rawMeta(sessionId: string): Promise<RawMeta> {
    const row = (await this.threads()).find((r) => r.id === sessionId);
    const base: RawMeta = { file: null, cwd: row?.cwd ?? null, startedAt: null, endedAt: null, mtimeMs: null, branch: null, headSha: null,
      title: null, model: null, imported: null, ident: null };
    if (!this.labCandidate(row)) {
      if (!row) throw new AdapterError('session-missing', 'no such session');
      return { ...base, preDenied: { allow: false, reason: row.cwd ? 'cwd-outside-lab' : 'cwd-missing' } };   // rollout never touched
    }
    const files = this.real ? new Map<string, string>() : await this.rollouts();
    const file = this.rolloutFor(sessionId, row, files);
    const st = file ? await lstatStoreFile(this.storeRoot, file) : null;
    if (!row && !st) throw new AdapterError('session-missing', 'no such session');
    base.file = st ? file : null;
    base.mtimeMs = st?.mtimeMs ?? null;
    base.ident = st ? { dev: st.dev, ino: st.ino } : null;
    if (!row && base.file) {
      // Synthetic store without a thread row: cwd and start from the session_meta line (first line only).
      for await (const line of readLines(this.opener(base.file, base.ident), 0, 1024 * 1024)) {
        const o = line.text ? parseObject(line.text) : null;
        const p = o?.payload as Record<string, unknown> | undefined;
        if (o?.type === 'session_meta' && p) { base.cwd = str(p.cwd); base.startedAt = parseIsoMs(p.timestamp); }
        break;
      }
    }
    return base;
  }

  protected override async enrichMeta(sessionId: string, raw: RawMeta): Promise<RawMeta> {
    const x = await this.threadExtra(sessionId);
    const out: RawMeta = { ...raw, startedAt: ms(x.created_at) ?? raw.startedAt, branch: x.git_branch ?? null, headSha: x.git_sha ?? null,
      title: x.title ?? null, model: x.model ?? null, imported: (await this.imports()).get(sessionId) ?? null };
    if (raw.file && (out.branch === null || out.headSha === null)) {
      for await (const line of readLines(this.opener(raw.file, raw.ident), 0, 1024 * 1024)) {
        const o = line.text ? parseObject(line.text) : null;
        const git = (o?.payload as { git?: Record<string, unknown> } | undefined)?.git;
        if (o?.type === 'session_meta' && git) { out.branch ??= str(git.branch); out.headSha ??= str(git.commit_hash); }
        break;
      }
    }
    return out;
  }

  protected lineHandler(meta: HubSessionMeta): LineHandler<{ prevCwd: string | null }> {
    const importedFrom = meta.imported?.from ?? null;
    return { initial: () => ({ prevCwd: null }), handle: (o, st) => {
      const type = str(o.type) ?? '';
      const p = (o.payload && typeof o.payload === 'object' ? o.payload : {}) as Record<string, unknown>;
      const ptype = str(p.type);
      const recordType = ptype && type !== 'session_meta' && type !== 'turn_context' ? `${type}/${ptype}` : type || '(none)';
      const cwd = type === 'session_meta' || type === 'turn_context' ? str(p.cwd) : null;
      const r: LineResult = { recordType, nativeId: null, at: parseIsoMs(o.timestamp), cwd, isSidechain: false, drafts: [], thinking: 0 };
      if (cwd !== null) {
        if (st.prevCwd !== null && cwd !== st.prevCwd) r.drafts.push(emptyDraft('cwd_change', { cwd }));
        st.prevCwd = cwd;
      }
      switch (recordType) {
        case 'session_meta': r.nativeId = str(p.id); r.drafts.push(emptyDraft('session_marker', { text: null })); break;
        case 'response_item/message': {
          const text = Array.isArray(p.content) ? (p.content as Record<string, unknown>[]).map((b) => str(b?.text) ?? '').filter(Boolean).join('\n') : '';
          const role = str(p.role);
          if (text) r.drafts.push(emptyDraft(role === 'user' ? 'user_prompt' : 'assistant_text', { text }));
          for (const line of text.split('\n')) {
            const tf = parseTextForm(line);
            if (tf) r.drafts.push(emptyDraft('tool_call', { tool: { toolUseId: null, name: tf.name, form: 'text-form', command: tf.command, paths: [], mcp: null, importedFrom: importedFrom ?? 'claude' } }));
          }
          break;
        }
        case 'response_item/reasoning': r.thinking++; break;                    // dropped (spec §7.2)
        case 'event_msg/agent_reasoning': r.thinking++; break;
        case 'response_item/function_call': r.drafts.push(...this.functionCall(p)); break;
        case 'response_item/function_call_output': r.drafts.push(this.functionOutput(p)); break;
        case 'event_msg/error': r.drafts.push(emptyDraft('model_error', { text: str(p.message) })); break;
        case 'event_msg/turn_aborted': r.drafts.push(emptyDraft('session_marker', { text: `turn aborted: ${str(p.reason) ?? 'unknown'}` })); break;
        default: break;   // turn_context, user_message/agent_message (duplicates of response items), token_count, task_*
      }
      return r;
    } };
  }

  private functionCall(p: Record<string, unknown>): Draft[] {
    const name = str(p.name) ?? 'unknown';
    const callId = str(p.call_id);
    let args: Record<string, unknown> = {};
    try { const a = JSON.parse(str(p.arguments) ?? '{}'); if (a && typeof a === 'object') args = a; } catch { /* keep {} */ }
    const command = Array.isArray(args.command) ? (args.command as unknown[]).map(String).join(' ') : str(args.command);
    const out: Draft[] = [emptyDraft('tool_call', { tool: { toolUseId: callId, name, form: 'structured', command: name === 'shell' ? command : null,
      paths: [], mcp: null, importedFrom: null } })];
    if (name === 'update_plan' && Array.isArray(args.plan)) {
      const steps = (args.plan as Record<string, unknown>[]).map((s) => ({ text: str(s?.step) ?? '',
        status: (['pending', 'in_progress', 'completed'].includes(String(s?.status)) ? s.status : null) as 'pending' | 'in_progress' | 'completed' | null }));
      out.push(emptyDraft('plan', { text: str(args.explanation), plan: { format: 'codex-update_plan', path: null, steps } }));
    }
    if (name === 'apply_patch') {
      const patch = str(args.input) ?? '';
      for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) out.push(emptyDraft('file_edit', { edit: { tool: 'apply_patch', path: m[1], toolUseId: callId } }));
    }
    return out;
  }

  private functionOutput(p: Record<string, unknown>): Draft {
    const callId = str(p.call_id);
    const raw = str(p.output) ?? '';
    let exitCode: number | null = null;
    let output = raw;
    try {
      const o = JSON.parse(raw) as { output?: unknown; metadata?: { exit_code?: unknown } };
      if (typeof o?.output === 'string') output = o.output;
      if (typeof o?.metadata?.exit_code === 'number') exitCode = o.metadata.exit_code;
    } catch { /* plain text output */ }
    return emptyDraft('tool_result', {
      result: { toolUseId: callId, exitCode, isError: exitCode === null ? null : exitCode !== 0, interrupted: false, testSummary: null,
        output: output ? { bytes: Buffer.byteLength(output), ref: { file: '', offset: 0, line: null, sourceKey: callId ?? '' } } : null },
      toolOutput: output || null,
    });
  }
}
