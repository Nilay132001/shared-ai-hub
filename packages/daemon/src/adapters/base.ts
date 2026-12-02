// packages/daemon/src/adapters/base.ts — what every M4 adapter shares: store kind and mode, the per-session access
// decision (checked in sessionMeta, again at the start of every readItems/readRecords, and per line while reading a
// lab session), the JSONL item loop with M3 offsets, drift reporting, and readRecords as the projection of readItems.
// Every store file is opened through store-fs.ts (no symlinked component, O_RDONLY | O_NOFOLLOW, regular file).
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { eventId } from '../../../core/src/ids.ts';
import type { App } from '../../../core/src/types.ts';
import { isLabCwd } from '../adapter.ts';
import type { Adapter, AdapterMode, AdapterSession, RecordBatch } from '../adapter.ts';
import { decideSessionAccess, resolveAccessOptions, storeKindOf } from './access.ts';
import type { AccessOptions } from './access.ts';
import { parseObject, readLines } from './jsonl.ts';
import { lstatStoreFile, openStoreFile } from './store-fs.ts';
import { AdapterError, decodeOffset, encodeOffset, ITEMS_PER_LINE, toAdapterRecord } from './record.ts';
import type { AdapterItem, DriftSignal, HubSessionMeta, ImportInfo, ItemBatch, NormalisedRecord, StoreAccess, StoreKind } from './record.ts';
import { compileShapes, openPrefixes, shapeOf, shapesFingerprint, shapeTruncated } from './shape.ts';
import type { KnownShapes } from './shape.ts';

export interface AdapterOptions extends AccessOptions {
  storeRoot: string;
  onDrift?: (s: DriftSignal) => void;     // alert sink (4.5); M4.7 wires it to the daemon's drift component
  now?: () => number;
}

export interface RawMeta {
  file: string | null;                 // absolute transcript path, or null (no transcript)
  cwd: string | null;
  preDenied?: StoreAccess & { allow: false };   // decided from path metadata alone (file never opened)
  startedAt: number | null;
  endedAt: number | null;
  mtimeMs: number | null;
  branch: string | null;
  headSha: string | null;
  title: string | null;
  model: string | null;
  imported: ImportInfo | null;
  ident: { dev: number; ino: number } | null;   // of the transcript when meta was read; the record read must open the same file
}

/** One normalised item before ids and offsets are assigned. */
export type Draft = Pick<NormalisedRecord, 'kind' | 'text' | 'tool' | 'result' | 'edit' | 'plan'> & {
  at?: number | null; cwd?: string | null; isSidechain?: boolean; toolOutput?: string | null;
};
export interface LineResult {
  recordType: string;
  nativeId: string | null;
  at: number | null;
  cwd: string | null;                  // the line's recorded cwd, if any (lab sessions: re-checked per line)
  isSidechain: boolean;
  drafts: Draft[];
  thinking: number;
}
/** Parser state that crosses lines (e.g. previous cwd, subagent tool ids). Small and structured-cloneable: the adapter
 *  keeps the state as of the start of the line a read stopped in, so a resumed read continues exactly; without a cached
 *  state (e.g. after a restart) it replays the file prefix once to rebuild it. */
export interface LineHandler<S = unknown> { initial(): S; handle(obj: Record<string, unknown>, state: S): LineResult }
const STATE_CACHE_MAX = 1000;
interface WrappedState { h: unknown; cwd: string | null }

export const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const emptyDraft = (kind: Draft['kind'], over: Partial<Draft> = {}): Draft =>
  ({ kind, text: null, tool: null, result: null, edit: null, plan: null, ...over });

export abstract class BaseAdapter implements Adapter {
  abstract readonly app: App;
  readonly storeRoot: string;
  readonly storeKind: StoreKind;
  readonly mode: AdapterMode;
  protected readonly o: ReturnType<typeof resolveAccessOptions> & AdapterOptions;
  protected abstract readonly shapes: KnownShapes;
  #reported = new Set<string>();
  #check: ReturnType<typeof compileShapes> | null = null;

  constructor(o: AdapterOptions) {
    this.o = { ...resolveAccessOptions(o), storeRoot: o.storeRoot, onDrift: o.onDrift, now: o.now };
    this.storeRoot = resolve(o.storeRoot);
    this.storeKind = storeKindOf(this.storeRoot, o.home);
    this.mode = this.storeKind === 'synthetic' ? 'normal' : 'lab-only';
  }

  protected abstract listCandidates(): Promise<AdapterSession[]>;
  protected abstract rawMeta(sessionId: string): Promise<RawMeta>;
  protected abstract lineHandler(meta: HubSessionMeta): LineHandler;
  /** True when transcript lines record their own cwd (Claude, Codex): a lab read then needs a lab cwd line before any
   *  record is returned. False (Cursor): the session's recorded cwd (meta) is the only cwd. */
  protected abstract readonly linesCarryCwd: boolean;
  /** Further metadata, read ONLY after the session was allowed (review I1/I2). Default: nothing more. */
  protected async enrichMeta(_sessionId: string, raw: RawMeta): Promise<RawMeta> { return raw; }
  #idents = new Map<string, { dev: number; ino: number } | null>();
  #states = new Map<string, unknown>();   // `${sessionId}\0${lineStart}` → handler state before that line

  get real(): boolean { return this.storeKind === 'real'; }
  protected now(): number { return (this.o.now ?? Date.now)(); }
  protected neverIngested(id: string): boolean { return this.o.neverIngest?.(this.app, id) ?? false; }
  protected rel(abs: string): string { return relative(this.storeRoot, abs).split(sep).join('/'); }
  protected inside(abs: string): boolean {
    const r = relative(this.storeRoot, resolve(abs));
    return r !== '' && r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r);
  }
  protected assertId(sessionId: string): void {
    if (!SESSION_ID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') throw new AdapterError('session-missing', 'invalid session id');
  }

  async formatFingerprint(): Promise<string> { return shapesFingerprint(this.shapes); }

  async listSessions(since: number): Promise<AdapterSession[]> {
    const all = await this.listCandidates();
    return all.filter((s) => s.updatedAt >= since && !this.neverIngested(s.sessionId))
      .sort((a, b) => a.updatedAt - b.updatedAt || (a.sessionId < b.sessionId ? -1 : 1));
  }

  async sessionMeta(sessionId: string): Promise<HubSessionMeta> {
    this.assertId(sessionId);
    if (this.neverIngested(sessionId)) throw new AdapterError('access-denied', 'session is on the never-ingest list', 'never-ingest');
    let raw = await this.rawMeta(sessionId);
    const access: StoreAccess = raw.preDenied ?? decideSessionAccess({ storeKind: this.storeKind, gateOpen: this.o.gateOpen(),
      recordedCwd: raw.cwd, labRoot: this.o.labRoot, neverIngested: false });
    if (access.allow) raw = await this.enrichMeta(sessionId, raw);
    this.#idents.set(sessionId, raw.ident);
    return {
      v: 1, app: this.app, sessionId, cwd: raw.cwd, transcriptPath: raw.file, startedAt: raw.startedAt, endedAt: raw.endedAt,
      storeRoot: this.storeRoot, storeKind: this.storeKind, files: raw.file ? [this.rel(raw.file)] : [], access,
      branch: raw.branch, headSha: raw.headSha, title: raw.title, model: raw.model, imported: raw.imported,
    };
  }

  async readItems(sessionId: string, fromOffset: number, limit: number): Promise<ItemBatch> {
    const meta = await this.sessionMeta(sessionId);   // access re-checked on every read (two-layer gate)
    if (!meta.access.allow) throw new AdapterError('access-denied', `session not readable: ${meta.access.reason}`, meta.access.reason);
    if (limit <= 0 || meta.transcriptPath === null) return { items: [], nextOffset: fromOffset, drift: [], thinkingDropped: 0 };
    return this.jsonlItems(meta, fromOffset, limit);
  }

  async readRecords(sessionId: string, fromOffset: number, limit: number): Promise<RecordBatch> {
    const batch = await this.readItems(sessionId, fromOffset, limit);
    let last: number | null = null;
    let fallback: number | null = null;
    const fb = async (): Promise<number> => {
      if (last !== null) return last;
      if (fallback === null) {
        const meta = await this.sessionMeta(sessionId);
        fallback = meta.startedAt ?? (meta.transcriptPath ? (await lstatStoreFile(this.storeRoot, meta.transcriptPath))?.mtimeMs ?? this.now() : this.now());
      }
      return Math.trunc(fallback);
    };
    const records = [];
    for (const it of batch.items) {
      const r = toAdapterRecord(it.record, await fb());
      last = r.at;
      records.push(r);
    }
    return { records, nextOffset: batch.nextOffset };
  }

  /** Raise (once per session/kind/type/keypath) and return a drift signal. */
  protected drift(sessionId: string | null, d: Omit<DriftSignal, 'v' | 'app' | 'sessionId' | 'at' | 'action'>, out?: DriftSignal[]): void {
    const sig: DriftSignal = { v: 1, app: this.app, sessionId, at: this.now(), action: 'session-restricted', ...d };
    out?.push(sig);
    const key = `${sessionId}\0${d.kind}\0${d.recordType}\0${d.keypath}`;
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    this.o.onDrift?.(sig);
  }

  /** Opens the transcript through store-fs; it must still be the file whose metadata decided access (review Minor 1). */
  protected opener(file: string, id: { dev: number; ino: number } | null): () => Promise<import('node:fs/promises').FileHandle> {
    return async () => {
      const { fh, st } = await openStoreFile(this.storeRoot, file);
      if (id && (id.dev !== st.dev || id.ino !== st.ino)) {
        await fh.close();
        throw new AdapterError('access-denied', 'transcript replaced since its metadata was read', 'cwd-mismatch-on-reread');
      }
      return fh;
    };
  }

  private async jsonlItems(meta: HubSessionMeta, fromOffset: number, limit: number): Promise<ItemBatch> {
    const file = meta.transcriptPath!;
    const open = this.opener(file, this.#idents.get(meta.sessionId) ?? null);
    const relFile = this.rel(file);
    const check = (this.#check ??= compileShapes(this.shapes));
    const handler = this.lineHandler(meta);
    const recheck = meta.access.allow && meta.access.reason === 'lab-session';
    const { lineStart, itemsDone } = decodeOffset(fromOffset);
    const items: AdapterItem[] = [];
    const drift: DriftSignal[] = [];
    let thinkingDropped = 0;
    let lineNo: number | null = lineStart === 0 ? 0 : null;
    const key = (start: number) => `${meta.sessionId}\0${start}`;
    // Wrapper state = the handler's state + the last recorded cwd (lab reads: re-checked before anything is emitted).
    const initialCwd = this.linesCarryCwd ? null : meta.cwd;
    let state: WrappedState = lineStart === 0 ? { h: handler.initial(), cwd: initialCwd }
      : this.#states.has(key(lineStart)) ? structuredClone(this.#states.get(key(lineStart)) as WrappedState)
      : await this.warmUp(open, lineStart, handler, initialCwd);
    let lastBefore: { start: number; state: WrappedState } | null = null;
    const done = (): ItemBatch => {
      if (lastBefore) {
        if (this.#states.size >= STATE_CACHE_MAX) this.#states.delete(this.#states.keys().next().value!);
        this.#states.set(key(lastBefore.start), lastBefore.state);
      }
      return { items, nextOffset: items.length ? items[items.length - 1].record.resumeOffset : fromOffset, drift, thinkingDropped };
    };
    for await (const line of readLines(open, lineStart)) {
      if (lineNo !== null) lineNo++;
      const src = { file: relFile, offset: line.start };
      if (line.text === null) { this.drift(meta.sessionId, { kind: 'line-too-long', recordType: null, keypath: null, expectedType: null, seenType: null, source: src }, drift); continue; }
      if (line.text.trim() === '') continue;
      const obj = parseObject(line.text);
      if (!obj) { this.drift(meta.sessionId, { kind: 'unparseable-line', recordType: null, keypath: null, expectedType: null, seenType: null, source: src }, drift); continue; }
      const before = structuredClone(state);
      // A line the handler or shapeOf cannot take (pathological nesting, too many keys) is skipped with a drift signal,
      // never fails the session (review I1). The handler runs on a copy of the state so a throw leaves state intact.
      let res: ReturnType<LineHandler['handle']>;
      let shape: string[];
      try {
        const h = structuredClone(state.h);
        res = handler.handle(obj, h);
        shape = shapeOf(obj, '', openPrefixes(this.shapes, res.recordType));
        if (shapeTruncated(shape)) throw new Error('shape-too-complex');
        state.h = h;
      } catch {
        this.drift(meta.sessionId, { kind: 'shape-too-complex', recordType: null, keypath: null, expectedType: null, seenType: null, source: src }, drift);
        continue;
      }
      if (res.cwd !== null) state.cwd = res.cwd;
      for (const i of check(res.recordType, shape)) this.drift(meta.sessionId, { ...i, source: src }, drift);
      if (recheck && res.drafts.length > 0 && (state.cwd === null || !isLabCwd(state.cwd, this.o.labRoot))) {
        // spec §7.5: the record reader re-checks the cwd. Nothing is returned from a line whose effective cwd (its own,
        // else the last one seen, incl. the replayed prefix) is missing or outside the lab, nor after it.
        if (items.length > 0) return done();
        throw new AdapterError('access-denied', state.cwd === null ? 'no recorded cwd before this record' : 'recorded cwd left the lab',
          state.cwd === null ? 'cwd-missing' : 'cwd-mismatch-on-reread');
      }
      thinkingDropped += res.thinking;
      let drafts = res.drafts;
      if (drafts.length > ITEMS_PER_LINE) {
        this.drift(meta.sessionId, { kind: 'too-many-items', recordType: res.recordType, keypath: null, expectedType: null, seenType: String(drafts.length), source: src }, drift);
        drafts = drafts.slice(0, ITEMS_PER_LINE);
      }
      for (let k = 0; k < drafts.length; k++) {
        if (line.start === lineStart && k < itemsDone) continue;
        const d = drafts[k];
        const base = res.nativeId ?? `${relFile}#${line.start}`;
        const sourceKey = k === 0 ? base : `${base}#${k}`;
        const record: NormalisedRecord = {
          v: 1, id: eventId(this.app, meta.sessionId, 'record', { recordId: sourceKey }), app: this.app, sessionId: meta.sessionId,
          resumeOffset: encodeOffset(line.start, k), at: d.at !== undefined ? d.at : res.at, kind: d.kind,
          source: { ...src, line: lineNo, sourceKey }, isSidechain: d.isSidechain ?? res.isSidechain,
          cwd: d.cwd !== undefined ? d.cwd : res.cwd, text: d.text, tool: d.tool, edit: d.edit, plan: d.plan, shape,
          result: d.result?.output ? { ...d.result, output: { bytes: d.result.output.bytes, ref: { ...src, line: lineNo, sourceKey } } } : d.result,
        };
        items.push({ record, transient: { toolOutput: d.toolOutput ?? null, thinkingBlocks: k === 0 ? res.thinking : 0 } });
        lastBefore = { start: line.start, state: before };
        if (items.length >= limit) return done();
      }
    }
    return done();
  }

  /** Rebuild the wrapper state as of `lineStart` by replaying the file prefix (no items, no drift reported). */
  private async warmUp(open: () => Promise<import('node:fs/promises').FileHandle>, lineStart: number, handler: LineHandler, cwd: string | null): Promise<WrappedState> {
    const state: WrappedState = { h: handler.initial(), cwd };
    for await (const line of readLines(open, 0)) {
      if (line.start >= lineStart) break;
      const obj = line.text ? parseObject(line.text) : null;
      if (!obj) continue;
      let r: ReturnType<LineHandler['handle']>;
      try {   // same accept/skip decision as jsonlItems, so the replayed state matches
        const h = structuredClone(state.h);
        r = handler.handle(obj, h);
        if (shapeTruncated(shapeOf(obj, '', openPrefixes(this.shapes, r.recordType)))) continue;
        state.h = h;
      } catch { continue; }
      if (r.cwd !== null) state.cwd = r.cwd;
    }
    return state;
  }
}
