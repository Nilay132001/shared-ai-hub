// packages/daemon/src/adapters/claude.ts — Claude Code store adapter (master plan 4.2). Store root = the directory that
// holds `projects/<encoded cwd>/<sessionId>.jsonl` (the real one is ~/.claude; refused while the gate is closed except
// lab sessions). Records: user prompts, assistant text, tool calls (+ file edits, MCP), tool results (exit code,
// interrupted, output pointer), plans (ExitPlanMode, Write of a plans/*.md file), subagent summaries, cwd changes.
// Thinking blocks are dropped and only counted. Read-only, through store-fs.ts (no symlinks, O_RDONLY | O_NOFOLLOW).
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AdapterSession } from '../adapter.ts';
import { isLabProjectDir } from './access.ts';
import { BaseAdapter, emptyDraft } from './base.ts';
import type { AdapterOptions, Draft, LineHandler, LineResult, RawMeta } from './base.ts';
import { CLAUDE_SHAPES } from './claude-shapes.ts';
import { parseObject, readLines } from './jsonl.ts';
import { AdapterError, parseIsoMs, planStepsFromMarkdown } from './record.ts';
import { lstatStoreFile } from './store-fs.ts';
import type { HubSessionMeta } from './record.ts';

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);
const PLAN_FILE = /\/\.claude\/plans\/[^/]+\.md$/;
const META_SCAN_LINES = 64;

interface ClaudeState { prevCwd: string | null; subagents: string[] }

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const blockText = (c: unknown): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).filter(Boolean).join('\n') : '';
const mcpOf = (name: string) => { const m = /^mcp__(.+?)__(.+)$/.exec(name); return m ? { server: m[1], tool: m[2] } : null; };

export class ClaudeAdapter extends BaseAdapter {
  readonly app = 'claude' as const;
  protected readonly shapes = CLAUDE_SHAPES;
  protected readonly linesCarryCwd = true;
  #dirCache = new Map<string, { at: number; ok: boolean }>();
  constructor(o: AdapterOptions) { super(o); }

  private async projectDirs(): Promise<string[]> {
    try { return (await readdir(join(this.storeRoot, 'projects'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort(); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw new AdapterError('io-error', 'cannot list projects'); }
  }
  /** Real store, gate closed: a project dir is looked into only if its NAME decodes to exactly one existing directory on
   *  this machine and that directory is a lab cwd (names only; review I1). Cached for 5 s. */
  private async candidate(dir: string): Promise<boolean> {
    if (!this.real || this.o.gateOpen()) return true;
    const hit = this.#dirCache.get(dir);
    if (hit && this.now() - hit.at < 5000) return hit.ok;
    const ok = await isLabProjectDir(dir, this.o.labRoot, true);
    this.#dirCache.set(dir, { at: this.now(), ok });
    return ok;
  }
  private async candidateDirs(): Promise<string[]> {
    const out: string[] = [];
    for (const d of await this.projectDirs()) if (await this.candidate(d)) out.push(d);
    return out;
  }

  protected async listCandidates(): Promise<AdapterSession[]> {
    const out: AdapterSession[] = [];
    for (const dir of await this.candidateDirs()) {
      let ents: import('node:fs').Dirent[];
      try { ents = await readdir(join(this.storeRoot, 'projects', dir), { withFileTypes: true }); }
      catch { continue; }   // vanished or unreadable since projectDirs() listed it: skip, like projectDirs() itself
      for (const f of ents.filter((x) => x.isFile() && x.name.endsWith('.jsonl'))) {
        const sessionId = f.name.slice(0, -'.jsonl'.length);
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) continue;
        const st = await lstatStoreFile(this.storeRoot, join(this.storeRoot, 'projects', dir, f.name));
        if (st) out.push({ sessionId, updatedAt: Math.trunc(st.mtimeMs) });
      }
    }
    return out;
  }

  protected async rawMeta(sessionId: string): Promise<RawMeta> {
    let file: string | null = null;
    let st: Awaited<ReturnType<typeof lstatStoreFile>> = null;
    for (const d of await this.candidateDirs()) {   // real store: lab project dirs only; others are never looked into
      const f = join(this.storeRoot, 'projects', d, `${sessionId}.jsonl`);
      st = await lstatStoreFile(this.storeRoot, f);
      if (st) { file = f; break; }
    }
    if (file === null || st === null) throw new AdapterError('session-missing', 'no such session');
    const base: RawMeta = { file, cwd: null, startedAt: null, endedAt: null, mtimeMs: st.mtimeMs, branch: null, headSha: null, title: null,
      model: null, imported: null, ident: { dev: st.dev, ino: st.ino } };
    // The recorded cwd comes from the FIRST line that carries one (spec §7.5); parsing stops there and access is decided
    // on it. Everything else (model, branch, title) is read by enrichMeta, only for an allowed session.
    let n = 0;
    for await (const line of readLines(this.opener(file, base.ident), 0, 1024 * 1024)) {
      if (++n > META_SCAN_LINES) break;
      const o = line.text ? parseObject(line.text) : null;
      const cwd = o ? str(o.cwd) : null;
      if (o && cwd !== null) { base.cwd = cwd; base.startedAt = parseIsoMs(o.timestamp); break; }
    }
    return base;
  }

  protected override async enrichMeta(sessionId: string, raw: RawMeta): Promise<RawMeta> {
    if (!raw.file) return raw;
    const out = { ...raw };
    let n = 0;
    for await (const line of readLines(this.opener(raw.file, raw.ident), 0, 1024 * 1024)) {
      if (++n > META_SCAN_LINES) break;
      const o = line.text ? parseObject(line.text) : null;
      if (!o) continue;
      out.startedAt ??= parseIsoMs(o.timestamp);
      out.branch ??= str(o.gitBranch);
      if (o.type === 'assistant') out.model ??= str((o.message as { model?: unknown } | undefined)?.model);
      if (o.type === 'summary') out.title ??= str(o.summary);
      if (out.branch !== null && out.model !== null) break;
    }
    return out;
  }

  protected lineHandler(_meta: HubSessionMeta): LineHandler<ClaudeState> {
    return { initial: () => ({ prevCwd: null, subagents: [] }), handle: (o, st) => this.handle(o, st) };
  }

  private handle(o: Record<string, unknown>, st: ClaudeState): LineResult {
      const type = str(o.type) ?? '';
      const cwd = str(o.cwd);
      const r: LineResult = { recordType: type || '(none)', nativeId: str(o.uuid), at: parseIsoMs(o.timestamp), cwd,
        isSidechain: o.isSidechain === true, drafts: [], thinking: 0 };
      if (cwd !== null && st.prevCwd !== null && cwd !== st.prevCwd && !r.isSidechain) r.drafts.push(emptyDraft('cwd_change', { cwd }));
      if (cwd !== null && !r.isSidechain) st.prevCwd = cwd;
      const content = (o.message as { content?: unknown } | undefined)?.content;
      if (type === 'user') {
        if (typeof content === 'string') { if (content.trim() && o.isMeta !== true) r.drafts.push(emptyDraft('user_prompt', { text: content })); }
        else if (Array.isArray(content)) for (const b of content as Record<string, unknown>[]) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() && o.isMeta !== true) r.drafts.push(emptyDraft('user_prompt', { text: b.text }));
          else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') r.drafts.push(this.toolResult(b, o.toolUseResult, st.subagents.includes(b.tool_use_id)));
        }
      } else if (type === 'assistant') {
        if (typeof content === 'string' && content.trim()) r.drafts.push(emptyDraft('assistant_text', { text: content }));
        else if (Array.isArray(content)) for (const b of content as Record<string, unknown>[]) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'thinking' || b.type === 'redacted_thinking') { r.thinking++; continue; }   // dropped (spec §7.2)
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) r.drafts.push(emptyDraft('assistant_text', { text: b.text }));
          else if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') r.drafts.push(...this.toolUse(b, st));
        }
      }
      return r;
  }

  private toolUse(b: Record<string, unknown>, st: ClaudeState): Draft[] {
    const id = b.id as string;
    const name = b.name as string;
    if (SUBAGENT_TOOLS.has(name)) { st.subagents.push(id); if (st.subagents.length > 1000) st.subagents.shift(); }
    const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
    const filePath = str(input.file_path) ?? str(input.notebook_path);
    const out: Draft[] = [emptyDraft('tool_call', { tool: { toolUseId: id, name, form: 'structured', command: name === 'Bash' ? str(input.command) : null,
      paths: filePath ? [filePath] : [], mcp: mcpOf(name), importedFrom: null } })];
    if (EDIT_TOOLS.has(name) && filePath) out.push(emptyDraft('file_edit', { edit: { tool: name, path: filePath, toolUseId: id } }));
    if (name === 'ExitPlanMode' && typeof input.plan === 'string') {
      out.push(emptyDraft('plan', { text: input.plan, plan: { format: 'claude-exitplan', path: null, steps: planStepsFromMarkdown(input.plan) } }));
    } else if (name === 'Write' && filePath && PLAN_FILE.test(filePath) && typeof input.content === 'string') {
      out.push(emptyDraft('plan', { text: input.content, plan: { format: 'claude-write', path: filePath, steps: planStepsFromMarkdown(input.content) } }));
    }
    return out;
  }

  private toolResult(b: Record<string, unknown>, tur: unknown, subagent: boolean): Draft {
    const id = b.tool_use_id as string;
    const text = blockText(b.content);
    if (subagent) {
      const t = tur && typeof tur === 'object' ? blockText((tur as { content?: unknown }).content) : '';
      return emptyDraft('subagent_summary', { text: t || text });
    }
    const res = (tur && typeof tur === 'object' ? tur : {}) as Record<string, unknown>;
    const isError = b.is_error === true;
    const stdout = str(res.stdout) ?? '';
    const stderr = str(res.stderr) ?? '';
    let exitCode: number | null = typeof res.exitCode === 'number' ? res.exitCode : null;
    if (exitCode === null) {
      // Bash results carry no exitCode key; the "Exit code N" text prefix is the source (vendored parser). Other tools: unknown.
      const m = /^Exit code (\d+)/.exec(text);
      exitCode = m ? Number(m[1]) : 'stdout' in res && !isError ? 0 : null;
    }
    const output = [stdout, stderr, text].filter(Boolean).join('\n');
    return emptyDraft('tool_result', {
      result: { toolUseId: id, exitCode, isError, interrupted: res.interrupted === true, testSummary: null,
        output: output ? { bytes: Buffer.byteLength(output), ref: { file: '', offset: 0, line: null, sourceKey: id } } : null },
      toolOutput: output || null,
    });
  }
}
