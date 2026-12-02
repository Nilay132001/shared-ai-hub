// packages/core/src/security/gate-types.ts — Task 5.7 gate file and states (m5-policy.md §7.1). Types plus the one
// predicate every adapter uses; kept apart from gate.ts so policy.ts can import them without a cycle.
import type { App } from '../types.ts';

export type ChecklistId = 'policy-tests' | 'taint-tests' | 'redaction-tests' | 'audit-tests' | 'import-vetting-tests'
  | 'never-ingest-loaded' | 'policy-file-present';
export const CHECKLIST_IDS: readonly ChecklistId[] = Object.freeze(['policy-tests', 'taint-tests', 'redaction-tests',
  'audit-tests', 'import-vetting-tests', 'never-ingest-loaded', 'policy-file-present']);

/** A record of what was green when the gate was opened. Evidence from the working tree is a record, not a control. */
export interface ChecklistItem { id: ChecklistId; ok: true; evidence: string }

/** Lives ONLY in the trusted approvals store, written by the installed helper (swift-approvals) through sudo. The helper
 *  reads the hub-home inputs itself and binds the hash of every file the access decision depends on (review R-I1):
 *  an absent optional file is the literal `absent`. Byte format: canonical JSON, testdata/approvals/gate.v1.json. */
export interface HistoryGateV1 {
  v: 1;
  openedAt: number;
  openedBy: number;                     // SUDO_UID of the human who authenticated
  openedVia: 'sudo' | 'app';
  checklist: ChecklistItem[];
  policySha256: string;                 // config/policy.compiled.json
  neverIngestSha256: string;            // config/never-ingest.json
  projectsSha256: string;               // config/projects.toml (or 'absent')
  settingsSha256: string;               // config/policy-settings.json (or 'absent')
  layersSha256: string;                 // config/layers.json (or 'absent')
  firstPass: 'metadata-only';
  apps: App[];
}

export type GateInvalidReason = 'unparseable' | 'unknown-version' | 'unknown-field' | 'checklist-incomplete'
  | 'policy-hash-mismatch' | 'never-ingest-hash-mismatch' | 'projects-hash-mismatch' | 'settings-hash-mismatch'
  | 'layers-hash-mismatch' | 'untrusted-store' | 'unreadable';

export type GateState =
  | { state: 'closed'; why: 'no-gate' | 'closed-by-user' }
  | { state: 'open'; file: HistoryGateV1 }
  | { state: 'invalid'; reason: GateInvalidReason };

/** Replaces M3's constant `historyGateOpen() === false` (m3-interfaces §2): open only for a valid gate that names `app`. */
export const historyGateOpen = (g: GateState, app: App): boolean => g.state === 'open' && g.file.apps.includes(app);
