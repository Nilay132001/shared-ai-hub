// packages/daemon/src/security/reconcile.ts — what the M3 reconciler needs from M5 each tick (Task 5.12, m5-policy.md §3.1,
// §9): the per-app gate read from the trusted (root-owned) approvals store, the never-ingest list, the policy view, the
// taint rules, the redaction context and the one shared sink list. `createSecurityState` caches one snapshot per tick so
// the M4 adapters' `gateOpen` / `neverIngest` hooks and the reconciler see the same gate within a tick.
// Nothing here writes: the gate and releases are written only by the installed helper (never by the daemon).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadProjectsConfig } from '../../../core/src/config.ts';
import { DEFAULT_SECRET_PATTERNS } from '../../../core/src/pathclass.ts';
import type { RedactContext } from '../../../core/src/redact.ts';
import type { App } from '../../../core/src/types.ts';
import type { ApprovalsStore } from '../../../core/src/security/approvals.ts';
import { readGate } from '../../../core/src/security/gate.ts';
import type { GateState } from '../../../core/src/security/gate-types.ts';
import { historyGateOpen } from '../../../core/src/security/gate-types.ts';
import { loadNeverIngest, NEVER_INGEST_FILE } from '../../../core/src/security/never-ingest.ts';
import type { NeverIngestList } from '../../../core/src/security/never-ingest.ts';
import { COMPILED_POLICY_FILE, DEFAULT_PRODUCTION_TOOLS, parsePolicySettings, policyView, validateCompiledPolicy } from '../../../core/src/security/policy.ts';
import type { PolicyView } from '../../../core/src/security/policy.ts';
import type { SpoolView, TaintMarkerView, TaintRules } from '../../../core/src/security/taint.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { Result } from '../../../core/src/security/common.ts';
import type { AdapterItem } from '../adapters/record.ts';
import { toTaintInput } from './m4-input.ts';
import { ingestSessionContent } from './pipeline.ts';
import type { SessionContentInput, SessionContentResult } from './pipeline.ts';
import { checkpointDurable, enforceGate } from './store.ts';
import type { ContentSink } from './store.ts';

export interface ReconcilerSecurity {
  readGate(): GateState;
  loadNever(): NeverIngestList | null;          // null = missing/invalid → every non-synthetic store is blocked
  view(): PolicyView;
  rules(): TaintRules;
  redactCtx: RedactContext;
  sinks: readonly ContentSink[];                // contentSinks() in the daemon; M8/M9 add theirs there
  /** This session's spool events with flags (M3 `events`). Not wired yet: while absent, real-store content is metadata
   *  only (impl review I3, docs/m5-report.md). */
  spool?(app: App, sessionId: string): readonly SpoolView[];
  /** The M2 taint marker `state/taint/<sessionKey>.json`, if valid. Not wired yet: same fail-closed rule as `spool`. */
  marker?(app: App, sessionId: string): TaintMarkerView | null;
}

export interface SecurityState {
  readonly deps: ReconcilerSecurity;
  /** Re-read gate, never-ingest list, policy and rules (start of every tick). */
  refresh(): void;
  readonly gate: GateState;
  readonly never: NeverIngestList | null;
  readonly view: PolicyView;
  readonly rules: TaintRules;
  gateOpen(app: App): boolean;
  /** By session id only; the import-source check needs the session's metadata (the reconciler does it). */
  neverIngest(app: App, sessionId: string): boolean;
  /** The M5 functions the reconciler calls, bound to this snapshot (injected so M3 modules import M5 types only). */
  toTaintInput(item: AdapterItem): ReturnType<typeof toTaintInput>;
  ingest(db: DatabaseSync, s: SessionContentInput, now: number): SessionContentResult;
  enforceGate(db: DatabaseSync): Result<{ purgedApps: App[] }, 'busy' | 'io-error'>;
  checkpointDurable(db: DatabaseSync): boolean;
}

export function createSecurityState(deps: ReconcilerSecurity): SecurityState {
  let gate: GateState = { state: 'closed', why: 'no-gate' };
  let never: NeverIngestList | null = null;
  let view: PolicyView | null = null;
  let rules: TaintRules | null = null;
  let loaded = false;
  const ensure = () => { if (!loaded) s.refresh(); };
  const s: SecurityState = {
    deps,
    refresh() {
      loaded = true;
      try { gate = deps.readGate(); } catch { gate = { state: 'invalid', reason: 'unreadable' }; }   // fail closed
      try { never = deps.loadNever(); } catch { never = null; }
      view = deps.view();
      rules = deps.rules();
    },
    get gate() { ensure(); return gate; },
    get never() { ensure(); return never; },
    get view() { ensure(); return view!; },
    get rules() { ensure(); return rules!; },
    gateOpen(app) { ensure(); return historyGateOpen(gate, app); },
    // a missing list: say "listed" for nothing here — the reconciler blocks non-synthetic stores itself (pipeline rule)
    neverIngest(app, sessionId) { ensure(); return never !== null && never.has(app, sessionId); },
    toTaintInput,
    ingest(db, input, now) {
      ensure();
      return ingestSessionContent(db, input, { view: view!, gate, never, rules: rules!, redactCtx: deps.redactCtx, now, sinks: deps.sinks });
    },
    enforceGate(db) { ensure(); return enforceGate(db, gate, deps.sinks); },
    checkpointDurable: (db) => checkpointDurable(db),
  };
  return s;
}

const readText = (f: string): string | null => { try { return readFileSync(f, 'utf8'); } catch { return null; } };

/** The real deps from the hub home's config dir and an approvals store (the daemon passes `systemApprovalsStore()`;
 *  tests pass a test store). Reads only. */
export function securityFromConfig(o: { configDir: string; store: ApprovalsStore; redactCtx: RedactContext; sinks: readonly ContentSink[] }): ReconcilerSecurity {
  return {
    readGate: () => readGate({ configDir: o.configDir, store: o.store }),
    loadNever: () => { const r = loadNeverIngest(join(o.configDir, NEVER_INGEST_FILE)); return r.ok ? r.value : null; },
    view: () => policyView(loadProjectsConfig(join(o.configDir, 'projects.toml'))),
    rules: () => {
      // compiled policy (M2 format, written by M5) → tools and patterns; missing/invalid → the built-in floor
      let productionTools: readonly string[] = DEFAULT_PRODUCTION_TOOLS;
      let secretPatterns: readonly string[] = DEFAULT_SECRET_PATTERNS;
      const pt = readText(join(o.configDir, COMPILED_POLICY_FILE));
      if (pt !== null) {
        try {
          const v = validateCompiledPolicy(JSON.parse(pt));
          if (v.ok) {
            productionTools = [...new Set([...DEFAULT_PRODUCTION_TOOLS, ...v.value.productionTools])];
            secretPatterns = [...new Set([...DEFAULT_SECRET_PATTERNS, ...v.value.secretPatterns])];
          }
        } catch { /* invalid JSON → floor */ }
      }
      const st = readText(join(o.configDir, 'policy-settings.json'));
      const settings = st === null ? null : parsePolicySettings(st);
      return { productionTools, secretPatterns, productionMcpServers: settings?.ok ? settings.value.productionMcpServers : [] };
    },
    redactCtx: o.redactCtx,
    sinks: o.sinks,
  };
}
