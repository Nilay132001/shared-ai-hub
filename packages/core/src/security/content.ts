// packages/core/src/security/content.ts — what the reconciler may store for one record once M5 enables content
// (spec §7.2; m5-policy.md §9). Metadata is always stored; text only for untainted, drift-free records of internal/open
// projects, from synthetic/lab stores or a real store with the gate open, and always redacted. Thinking and tool output
// are never stored. Pure.
import { redactForRelease } from '../redact.ts';
import type { RedactContext } from '../redact.ts';
import type { AccessLevel, App } from '../types.ts';
import type { GateState } from './gate-types.ts';
import { historyGateOpen } from './gate-types.ts';
import type { StoreKind } from './policy.ts';
import type { TaintInput } from './taint.ts';

export type StorageWhy = 'content' | 'thinking' | 'tool-output' | 'tainted' | 'restricted' | 'gate' | 'drift' | 'empty';
export interface StorageDecision { text: string | null; tainted: 0 | 1; why: StorageWhy; redactions: number }

const TEXT_KINDS = new Set(['user_prompt', 'assistant_text', 'plan', 'subagent_summary', 'model_error',
  'user', 'assistant']);   // M4 HubRecordKind, plus M3's coarse kinds for stub adapters

export function decideRecordStorage(i: { app: App; input: TaintInput; tainted: boolean; access: AccessLevel; store: StoreKind;
  gate: GateState; drift: boolean; redactCtx: RedactContext }): StorageDecision {
  const t: 0 | 1 = i.tainted ? 1 : 0;
  const meta = (why: StorageWhy): StorageDecision => ({ text: null, tainted: t, why, redactions: 0 });
  if (i.input.kind === 'thinking') return meta('thinking');
  if (i.input.kind === 'tool_result' || i.input.kind === 'tool-output') return meta('tool-output');
  if (i.store === 'real' && !historyGateOpen(i.gate, i.app)) return meta('gate');
  if (i.tainted) return meta('tainted');
  if (i.drift) return meta('drift');
  if (i.access !== 'internal' && i.access !== 'open') return meta('restricted');
  const raw = TEXT_KINDS.has(i.input.kind) ? i.input.text
    : i.input.kind === 'tool_call' && i.input.tool !== null ? i.input.tool.command : null;
  if (raw === null || raw === '') return meta('empty');
  const r = redactForRelease(raw, i.redactCtx);
  return { text: r.text, tainted: 0, why: 'content', redactions: r.count };
}
