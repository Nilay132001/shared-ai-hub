// packages/daemon/src/fn/history.ts — the two handlers M10 owns: search_history and get_session (contract
// m10-functions.md §4). They read M3 schema v1 (`sessions`, `records`, `records_fts`) and decide every item with the
// M5 policy port. search_history returns ONLY content-decided hits and counts nothing else (no oracle): `truncated`
// is true only when a further VISIBLE hit exists (M10 review I1). Timing still varies with the number of withheld
// rows scanned (best effort, stated in the contract).
import type { DatabaseSync } from 'node:sqlite';
import type { App } from '../../../core/src/types.ts';
import type { AuditItem, ContentKind, FnContext, FnHandler, HandlerResult } from './invoke.ts';

// ---- M5 ports (m5-policy.md draft v1 §1, §4) ----------------------------------------------------------------------
export type Decision =
  | { allow: 'content'; releaseId: string | null; reason: string }
  | { allow: 'metadata-only'; reason: string }
  | { allow: 'none'; reason: string };
export interface SubjectInfo { projectRoot: string | null; store: 'synthetic' | 'lab' | 'real'; drift: boolean;
  isolation: string; worktree: string | null; branch: string | null }
export interface HistoryDeps {
  db: DatabaseSync;
  /** M5 decideAccess (caller.projectRoot = ctx.callerProjectRoot, proven = ctx.identity.proven) bound to the policy
   *  view, never-ingest list, gate state and releases (fn/bind.ts). */
  decide(ctx: FnContext, subject: { app: App; sessionId: string; kind: ContentKind; tainted: boolean; info: SubjectInfo }): Decision;
  /** M5 redactForRelease bound to the redaction context. */
  redact(text: string): { text: string; count: number };
  /** Project, store kind, drift and isolation label of a session (M4/M5/M8 data). null = unknown session. */
  subject(app: App, sessionId: string): SubjectInfo | null;
  /** Tool output read from the original on demand (M4). Optional until M4 lands. */
  toolOutput?(app: App, sessionId: string, recordId: string): string | null;
}

export const SNIPPET_CHARS = 400;

const KIND_MAP: Record<string, ContentKind> = {
  user: 'prompt', assistant: 'reply', plan: 'plan', tool_use: 'command', tool_result: 'tool-output', meta: 'metadata',
};
/** Unknown record kinds are treated as replies for policy (never as metadata): the stricter content rules apply. */
export const contentKindOf = (k: string): ContentKind => KIND_MAP[k] ?? 'reply';

/** FTS5 query from free text: every token quoted, so user input is never FTS syntax. */
export function ftsQuery(q: string): string | null {
  const toks = q.split(/\s+/u).map((t) => t.trim()).filter(Boolean).slice(0, 32);
  if (toks.length === 0) return null;
  return toks.map((t) => `"${t.replaceAll('"', '""')}"`).join(' ');
}

interface RecordRow { app: App; session_id: string; record_id: string; source_offset: number; at: number; kind: string;
  text: string | null; tainted: number }

const item = (r: { app: App; sessionId: string; recordId: string | null }, kind: ContentKind, d: Decision, redactions: number): AuditItem =>
  ({ app: r.app, sessionId: r.sessionId, recordId: r.recordId, kind, decision: d.allow,
     releaseId: d.allow === 'content' ? d.releaseId : null, redactions });

export function searchHistory(deps: HistoryDeps): FnHandler {
  return (ctx, input): HandlerResult => {
    const q = ftsQuery(String(input.query));
    const limit = input.limit as number;
    if (q === null) return { ok: true, data: { v: 1, hits: [], truncated: false }, items: [], redactions: 0 };
    const where: string[] = ['records_fts MATCH ?'];
    const args: (string | number)[] = [q];
    if (input.app !== undefined) { where.push('r.app = ?'); args.push(input.app as string); }
    if (input.sessionId !== undefined) { where.push('r.session_id = ?'); args.push(input.sessionId as string); }
    if (input.since !== undefined) { where.push('r.at >= ?'); args.push(input.since as number); }
    const scan = Math.min(limit * 5, 500);
    const rows = deps.db.prepare(`SELECT r.app, r.session_id, r.record_id, r.source_offset, r.at, r.kind, r.text, r.tainted
      FROM records_fts f JOIN records r ON r.id = f.rowid WHERE ${where.join(' AND ')} ORDER BY r.at DESC, r.id DESC LIMIT ?`)
      .all(...args, scan) as unknown as RecordRow[];
    const hits: unknown[] = [];
    const items: AuditItem[] = [];
    let redactions = 0;
    let truncated = false;
    for (const r of rows) {
      if (r.text === null) continue;
      const info = deps.subject(r.app, r.session_id);
      if (!info) continue;
      const kind = contentKindOf(r.kind);
      const d = deps.decide(ctx, { app: r.app, sessionId: r.session_id, kind, tainted: r.tainted === 1, info });
      if (d.allow !== 'content') continue;                   // withheld hits are neither returned nor counted
      if (hits.length === limit) { truncated = true; break; }
      const red = deps.redact(r.text);
      redactions += red.count;
      hits.push({ app: r.app, sessionId: r.session_id, recordId: r.record_id, offset: r.source_offset, at: r.at,
        atSource: 'fallback', kind: r.kind, snippet: red.text.slice(0, SNIPPET_CHARS) });
      items.push(item({ app: r.app, sessionId: r.session_id, recordId: r.record_id }, kind, d, red.count));
    }
    return { ok: true, data: { v: 1, hits, truncated }, items, redactions, truncated };
  };
}

interface SessionRow { app: App; session_id: string; state: string; worktree: string | null; access: string;
  first_seen_at: number; last_activity_at: number; ended_at: number | null }

export function getSession(deps: HistoryDeps): FnHandler {
  return (ctx, input): HandlerResult => {
    const app = input.app as App;
    const sessionId = input.sessionId as string;
    const s = deps.db.prepare('SELECT app, session_id, state, worktree, access, first_seen_at, last_activity_at, ended_at FROM sessions WHERE app = ? AND session_id = ?')
      .get(app, sessionId) as unknown as SessionRow | undefined;
    const info = s ? deps.subject(app, sessionId) : null;
    // no reason: an absent session must look exactly like a hidden one (review I5)
    if (!s || !info) return { ok: false, code: 'not-found' };
    const tainted = (deps.db.prepare('SELECT max(tainted) AS t FROM records WHERE app = ? AND session_id = ?').get(app, sessionId) as { t: number | null }).t === 1;
    const meta = deps.decide(ctx, { app, sessionId, kind: 'metadata', tainted, info });
    if (meta.allow === 'none') {
      const code = meta.reason === 'gate-closed' ? 'gate-closed' : 'policy-denied';
      return { ok: false, code, reason: code === 'gate-closed' ? undefined : meta.reason,
        items: [item({ app, sessionId, recordId: null }, 'metadata', meta, 0)] };
    }
    const from = input.fromOffset as number;
    const limit = input.limit as number;
    const rows = deps.db.prepare('SELECT app, session_id, record_id, source_offset, at, kind, text, tainted FROM records WHERE app = ? AND session_id = ? AND source_offset > ? ORDER BY source_offset LIMIT ?')
      .all(app, sessionId, from, limit + 1) as unknown as RecordRow[];
    const truncated = rows.length > limit;
    const records: unknown[] = [];
    const items: AuditItem[] = [item({ app, sessionId, recordId: null }, 'metadata', meta, 0)];
    let redactions = 0;
    for (const r of rows.slice(0, limit)) {
      const kind = contentKindOf(r.kind);
      const d = deps.decide(ctx, { app, sessionId, kind, tainted: r.tainted === 1, info });
      if (d.allow === 'none') { items.push(item({ app, sessionId, recordId: r.record_id }, kind, d, 0)); continue; }
      let text: string | null = null;
      let n = 0;
      let shown: Decision = d;
      if (d.allow === 'content') {
        const src = kind === 'tool-output' ? (input.toolOutput === true && deps.toolOutput ? deps.toolOutput(app, sessionId, r.record_id) : null) : r.text;
        if (src !== null) { const red = deps.redact(src); text = red.text; n = red.count; redactions += n; }
        // audit and report what was actually returned (review Minor 4): nothing returned → metadata-only
        else shown = { allow: 'metadata-only', reason: kind === 'tool-output' ? 'tool-output-on-demand' : 'empty' };
      }
      records.push({ recordId: r.record_id, offset: r.source_offset, at: r.at, atSource: 'fallback', kind: r.kind, text,
        decision: shown.allow, reason: shown.allow === 'content' ? null : shown.reason });
      items.push(item({ app, sessionId, recordId: r.record_id }, kind, shown, n));
    }
    const last = rows.slice(0, limit).at(-1);
    return { ok: true, items, redactions, truncated,
      data: { v: 1, truncated, nextOffset: last ? last.source_offset : from,
        session: { app, sessionId, state: s.state, worktree: info.worktree, branch: info.branch, firstSeenAt: s.first_seen_at,
          lastActivityAt: s.last_activity_at, endedAt: s.ended_at, access: s.access, tainted, isolation: info.isolation },
        records } };
  };
}
