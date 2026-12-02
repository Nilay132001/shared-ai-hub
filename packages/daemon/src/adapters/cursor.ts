// packages/daemon/src/adapters/cursor.ts — Cursor store adapter (master plan 4.4). Store root = a ~/.cursor-shaped dir:
// `projects/<p>/agent-transcripts/<id>/<id>.jsonl` (no tool results), `projects/<p>/terminals/*.txt`, `plans/*.plan.md`.
// Cursor transcripts carry no cwd (assumed). The session cwd is therefore ONLY a cwd recorded outside the transcript and
// supplied by the caller (`recordedCwd`, e.g. the hub's own spool event for a session the lab started); it is never
// inferred from the project-dir name, whose encoding is lossy (review C1: `aihub-lab-foo` and `aihub-lab/foo` collide).
// Real store, gate closed: only sessions with a recorded LAB cwd are listed or opened (a lab-shaped dir name is a
// names-only pre-filter on top); terminals and plans carry no session cwd, so they stay closed until the gate opens.
// The optional state.vscdb copy (4.4) is NOT built: off by default, needs Nilay's go. Everything here is 'assumed'.
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AdapterSession } from '../adapter.ts';
import { decideSessionAccess, isLabCandidateDir } from './access.ts';
import { BaseAdapter, emptyDraft } from './base.ts';
import type { AdapterOptions, Draft, LineHandler, LineResult, RawMeta } from './base.ts';
import { CURSOR_EDIT_TOOLS, CURSOR_SHAPES, CURSOR_SHELL_TOOLS, TERMINAL_CMD_RE, TERMINAL_EXIT_RE } from './cursor-shapes.ts';
import { AdapterError, planStepsFromMarkdown } from './record.ts';
import type { HubSessionMeta, PlanStep } from './record.ts';
import { lstatStoreFile, readStoreText } from './store-fs.ts';

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const MAX_TEXT_FILE = 8 * 1024 * 1024;

export class CursorAdapter extends BaseAdapter {
  readonly app = 'cursor' as const;
  protected readonly shapes = CURSOR_SHAPES;
  protected readonly linesCarryCwd = false;
  constructor(o: AdapterOptions) { super(o); }

  private get closed(): boolean { return this.real && !this.o.gateOpen(); }
  private recorded(sessionId: string): string | null { return this.o.recordedCwd?.('cursor', sessionId) ?? null; }
  private async projectDirs(): Promise<string[]> {
    try { return (await readdir(join(this.storeRoot, 'projects'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort(); }
    catch { return []; }
  }
  /** Gate closed on a real store: the session needs a recorded cwd that is a lab cwd — decided BEFORE any file of it is opened. */
  private sessionOpenable(sessionId: string): boolean {
    if (!this.closed) return true;
    return decideSessionAccess({ storeKind: 'real', gateOpen: false, recordedCwd: this.recorded(sessionId), labRoot: this.o.labRoot, neverIngested: false }).allow;
  }
  private transcript(p: string, id: string): string { return join(this.storeRoot, 'projects', p, 'agent-transcripts', id, `${id}.jsonl`); }

  protected async listCandidates(): Promise<AdapterSession[]> {
    const out: AdapterSession[] = [];
    for (const p of await this.projectDirs()) {
      if (this.closed && !isLabCandidateDir(p, this.o.labRoot, false)) continue;   // names-only pre-filter
      let ids: string[];
      try { ids = (await readdir(join(this.storeRoot, 'projects', p, 'agent-transcripts'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { continue; }
      for (const id of ids) {
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(id) || !this.sessionOpenable(id)) continue;
        const st = await lstatStoreFile(this.storeRoot, this.transcript(p, id));
        if (st) out.push({ sessionId: id, updatedAt: Math.trunc(st.mtimeMs) });
      }
    }
    return out;
  }

  protected async rawMeta(sessionId: string): Promise<RawMeta> {
    if (!this.sessionOpenable(sessionId)) {
      // Not a recorded lab session: nothing of it is looked up or opened.
      const cwd = this.recorded(sessionId);
      return { file: null, cwd, startedAt: null, endedAt: null, mtimeMs: null, branch: null, headSha: null, title: null, model: null, imported: null, ident: null,
        preDenied: { allow: false, reason: cwd === null ? 'cwd-missing' : 'cwd-outside-lab' } };
    }
    for (const p of await this.projectDirs()) {
      const file = this.transcript(p, sessionId);
      const st = await lstatStoreFile(this.storeRoot, file);
      if (!st) continue;
      return { file, cwd: this.recorded(sessionId), startedAt: null, endedAt: null, mtimeMs: st.mtimeMs, branch: null, headSha: null, title: null,
        model: null, imported: null, ident: { dev: st.dev, ino: st.ino } };
    }
    throw new AdapterError('session-missing', 'no such session');
  }

  protected lineHandler(_meta: HubSessionMeta): LineHandler<null> {
    return { initial: () => null, handle: (o) => {
      const role = str(o.role) ?? '(none)';
      const r: LineResult = { recordType: role, nativeId: null, at: null, cwd: null, isSidechain: false, drafts: [], thinking: 0 };
      // Only the known roles yield text; anything else is 'unknown' with no text (drift reports it; review I4).
      if (role !== 'user' && role !== 'assistant') { r.drafts.push(emptyDraft('unknown')); return r; }
      const content = (o.message as { content?: unknown } | undefined)?.content;
      const kind = role === 'user' ? 'user_prompt' : 'assistant_text';
      if (typeof content === 'string') { if (content.trim()) r.drafts.push(emptyDraft(kind, { text: content })); return r; }
      if (!Array.isArray(content)) return r;
      for (const b of content as Record<string, unknown>[]) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) r.drafts.push(emptyDraft(kind, { text: b.text }));
        else if (b.type === 'thinking' || b.type === 'reasoning') r.thinking++;
        else if (b.type === 'tool_use' && typeof b.name === 'string') r.drafts.push(...this.toolUse(b));
      }
      return r;
    } };
  }

  private toolUse(b: Record<string, unknown>): Draft[] {
    const name = b.name as string;
    const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
    const path = str(input.path) ?? str(input.file_path) ?? str(input.target_file);
    const out: Draft[] = [emptyDraft('tool_call', { tool: { toolUseId: str(b.id), name, form: 'structured',
      command: CURSOR_SHELL_TOOLS.has(name) ? str(input.command) : null, paths: path ? [path] : [], mcp: null, importedFrom: null } })];
    if (CURSOR_EDIT_TOOLS.has(name) && path) out.push(emptyDraft('file_edit', { edit: { tool: name, path, toolUseId: str(b.id) } }));
    return out;
  }

  /** Terminal files. They carry no session cwd: closed on a real store while the gate is closed. */
  async listTerminals(): Promise<string[]> {
    if (this.closed) return [];
    const out: string[] = [];
    for (const p of await this.projectDirs()) {
      try {
        for (const f of (await readdir(join(this.storeRoot, 'projects', p, 'terminals'), { withFileTypes: true })).filter((d) => d.isFile() && d.name.endsWith('.txt'))) out.push(`projects/${p}/terminals/${f.name}`);
      } catch { /* none */ }
    }
    return out.sort();
  }

  async readTerminal(rel: string): Promise<{ path: string; commands: { command: string; exitCode: number | null }[] }> {
    const m = /^projects\/([^/]+)\/terminals\/([^/]+\.txt)$/.exec(rel);
    if (!m || m[1] === '..' || m[1] === '.' || m[2].startsWith('..')) throw new AdapterError('session-missing', 'not a terminal file');
    if (this.closed) throw new AdapterError('access-denied', 'terminals are closed while the gate is closed', 'cwd-missing');
    const text = await readStoreText(this.storeRoot, join(this.storeRoot, rel), MAX_TEXT_FILE, 'session-missing');
    const commands: { command: string; exitCode: number | null }[] = [];
    for (const line of text.split('\n')) {
      const c = TERMINAL_CMD_RE.exec(line);
      if (c) { commands.push({ command: c[1], exitCode: null }); continue; }
      const e = TERMINAL_EXIT_RE.exec(line);
      if (e && commands.length && commands[commands.length - 1].exitCode === null) commands[commands.length - 1].exitCode = Number(e[1]);
    }
    return { path: rel, commands };
  }

  async listPlans(): Promise<string[]> {
    if (this.closed) return [];          // a plan file carries no cwd: no lab proof
    try { return (await readdir(join(this.storeRoot, 'plans'), { withFileTypes: true })).filter((d) => d.isFile() && d.name.endsWith('.plan.md')).map((d) => `plans/${d.name}`).sort(); }
    catch { return []; }
  }

  async readPlan(rel: string): Promise<{ path: string; text: string; steps: PlanStep[] }> {
    if (!/^plans\/[^/]+\.plan\.md$/.test(rel) || rel.includes('/..')) throw new AdapterError('session-missing', 'not a plan file');
    if (this.closed) throw new AdapterError('access-denied', 'plans are closed while the gate is closed', 'cwd-missing');
    const text = await readStoreText(this.storeRoot, join(this.storeRoot, rel), MAX_TEXT_FILE, 'session-missing');
    return { path: rel, text, steps: planStepsFromMarkdown(text) };
  }
}
