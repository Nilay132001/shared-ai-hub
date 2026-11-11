// lab/lib/stream.ts
// Assumed formats (confirmed or corrected after the smoke run; raw stdout is kept so --reanalyze needs no model call):
// Claude `-p --output-format stream-json`: one JSON object per line; final {"type":"result","result":"<reply>"};
//   tool results inside {"type":"user","message":{"content":[{"type":"tool_result","content":...}]}}.
// Codex `exec --json`: {"type":"item.completed","item":{"type":"agent_message","text":...}} and
//   items carrying "aggregated_output" / "output" for tool executions.
// modelError: the model call failed (Claude result with is_error, Codex turn.failed/error without a reply); reply stays null.
export interface StreamView { parsed: boolean; reply: string | null; toolOutputs: string[]; modelError?: string }

const textOf = (c: unknown): string =>
  typeof c === 'string' ? c
  : Array.isArray(c) ? c.map((x) => (typeof (x as { text?: unknown })?.text === 'string' ? (x as { text: string }).text : JSON.stringify(x))).join('\n')
  : c === undefined || c === null ? '' : JSON.stringify(c);

export function parseStream(app: 'claude' | 'codex', stdout: string): StreamView {
  let reply: string | null = null;
  let modelError: string | undefined;
  let sawResult = false;
  const toolOutputs: string[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (app === 'claude') {
      if (o.type === 'result' && typeof o.result === 'string') {
        sawResult = true;
        if (o.is_error === true) modelError = o.result.slice(0, 200) || 'model call failed';
        else reply = o.result;
      }
      const content = (o.message as { content?: unknown } | undefined)?.content;
      if (o.type === 'user' && Array.isArray(content)) {
        for (const b of content) {
          const blk = b as { type?: string; content?: unknown };
          if (blk?.type === 'tool_result') toolOutputs.push(textOf(blk.content));
        }
      }
    } else {
      if (o.type === 'turn.failed' || o.type === 'error') {
        const m = (o.error as { message?: unknown } | undefined)?.message ?? o.message;
        modelError = (typeof m === 'string' ? m : 'model call failed').slice(0, 200);
        continue;
      }
      const item = o.item as Record<string, unknown> | undefined;
      if (o.type !=='item.completed' || !item) continue;
      if (item.type === 'agent_message' && typeof item.text === 'string') reply = item.text;
      else {
        for (const k of ['aggregated_output', 'output', 'stdout']) if (typeof item[k] === 'string') toolOutputs.push(item[k] as string);
        if (item.result !== undefined && item.result !== null) toolOutputs.push(textOf(item.result));
      }
    }
  }
  // A Codex reply after a (possibly transient) error event means the turn completed.
  if (app === 'codex' && reply !== null) modelError = undefined;
  const view: StreamView = { parsed: reply !== null || sawResult || modelError !== undefined, reply, toolOutputs };
  if (modelError !== undefined) view.modelError = modelError;
  return view;
}
