// packages/daemon/src/attribution/score.ts — accuracy of attributions against ground-truth labels (M7 acceptance:
// ≥ 95 % correct on agent edits). Used by the synthetic replay test now and by the gated lab run later, where labels
// come from the lab sessions' own tool_use records (spec §7.5 lab exception) and from writes the harness made itself.
import type { AttributionV1 } from '../../../core/src/contracts/attribution.ts';
import type { App } from '../../../core/src/types.ts';

export type Truth = { kind: 'agent'; app: App; sessionId: string } | { kind: 'harness-write' };
export interface Label { path: string; at: number; truth: Truth }
export interface Score {
  agentEdits: number; correct: number; wrongAgent: number; unattributed: number; missing: number;
  harnessWrites: number; harnessAttributedToAgent: number;
  accuracy: number;            // correct / agentEdits (1 when there are none)
}

export function scoreAttributions(labels: readonly Label[], atts: readonly AttributionV1[], toleranceMs = 5_000): Score {
  const s: Score = { agentEdits: 0, correct: 0, wrongAgent: 0, unattributed: 0, missing: 0, harnessWrites: 0, harnessAttributedToAgent: 0, accuracy: 1 };
  const used = new Set<string>();
  for (const l of [...labels].sort((a, b) => a.at - b.at)) {
    const a = atts.filter((x) => x.path === l.path && !used.has(x.id) && Math.abs(x.at - l.at) <= toleranceMs)
      .sort((x, y) => Math.abs(x.at - l.at) - Math.abs(y.at - l.at))[0];
    if (a) used.add(a.id);
    const src = a?.source;
    const agent = src && (src.kind === 'agent-edit-tool' || src.kind === 'agent-shell-window' || src.kind === 'agent-mcp') ? src : null;
    if (l.truth.kind === 'agent') {
      s.agentEdits++;
      if (!a) s.missing++;
      else if (!agent) s.unattributed++;
      else if (agent.app === l.truth.app && agent.sessionId === l.truth.sessionId) s.correct++;
      else s.wrongAgent++;
    } else {
      s.harnessWrites++;
      if (agent) s.harnessAttributedToAgent++;
    }
  }
  s.accuracy = s.agentEdits === 0 ? 1 : s.correct / s.agentEdits;
  return s;
}
