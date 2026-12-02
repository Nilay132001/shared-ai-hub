// packages/daemon/src/security/m4-input.ts — M4 AdapterItem → M5 TaintInput (m5-policy.md §3.1). Only this file knows M4's shape.
import type { TaintInput } from '../../../core/src/security/taint.ts';
import type { AdapterItem } from '../adapters/record.ts';   // M4 path as merged (the plan's `../adapters/types.ts` does not exist)

export function toTaintInput(item: AdapterItem): TaintInput & { recordId: string } {
  const r = item.record;
  return {
    recordId: r.source.sourceKey, offset: r.resumeOffset, at: r.at, kind: r.kind, text: r.text,
    tool: r.tool && { name: r.tool.name, form: r.tool.form, command: r.tool.command, paths: r.tool.paths,
      toolUseId: r.tool.toolUseId, mcp: r.tool.mcp },          // a Codex argv array is accepted as is (scanCommand joins it)
    toolOutput: item.transient.toolOutput,
  };
}
