// packages/core/src/shape.ts — the spool's `shape` field (M2 contract §1): key/type paths of a hook payload, never values,
// and (fix round 1, security review C1) never data-derived key names either. The Swift fast path implements the same rules
// (HookInput.shapeOf); testdata/vectors/shape.json keeps them equal.
//
// Rules: keys sorted (UTF-16 order), depth ≤ 5, ≤ 200 entries, arrays as `<path>:array` plus their first element.
// - top-level keys keep their name when plain (letters, digits, `_`, ≤ 41 chars, not starting with a digit), else `<key>`;
// - tool output (`tool_response`, `tool_output`, `toolResponse`, `tool_result`, `output`) is recorded as its type only;
// - below the top level a key keeps its name only if it is on the allow-list for its parent (`tool_input`/`toolInput`,
//   `effort`, `token_usage`); every other nested key is `<key>`.

export const OUTPUT_KEYS: readonly string[] = Object.freeze(['tool_response', 'tool_output', 'toolResponse', 'tool_result', 'output']);

export const NESTED_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  tool_input: ['command', 'cmd', 'content', 'cwd', 'description', 'edits', 'file_path', 'glob', 'input', 'limit', 'new_string',
    'notebook_path', 'offset', 'old_string', 'path', 'patch', 'pattern', 'prompt', 'query', 'replace_all', 'run_in_background',
    'target_file', 'timeout', 'url'],
  effort: ['level'],
  token_usage: ['cache_write_input_tokens', 'cached_input_tokens', 'input_tokens', 'output_tokens', 'reasoning_output_tokens',
    'total_tokens'],
});

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function walk(v: unknown, prefix: string, depth: number, parent: string | null, out: string[]): void {
  if (depth > 5 || out.length >= 200) return;
  if (Array.isArray(v)) {
    out.push(`${prefix}:array`);
    if (v.length > 0) walk(v[0], `${prefix}[]`, depth + 1, null, out);
    return;
  }
  if (v !== null && typeof v === 'object') {
    const allowed = parent === null ? null : (NESTED_KEYS[parent === 'toolInput' ? 'tool_input' : parent] ?? []);
    const top = prefix === '';
    const display = (k: string) => (top ? (PLAIN_KEY.test(k) ? k : '<key>') : (allowed !== null && allowed.includes(k) ? k : '<key>'));
    // ordered by the displayed name first, so a hidden key's position does not hint at its spelling
    const keys = Object.keys(v).map((k) => [display(k), k] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    for (const [name, k] of keys) {
      if (out.length >= 200) return;
      const child = (v as Record<string, unknown>)[k];
      const path = top ? name : `${prefix}.${name}`;
      if (top && OUTPUT_KEYS.includes(k)) { out.push(`${path}:${typeName(child)}`); continue; }
      walk(child, path, depth + 1, top && name !== '<key>' ? k : null, out);
    }
    return;
  }
  out.push(`${prefix}:${typeName(v)}`);
}

export function hookShapeOf(payload: unknown): string[] {
  const out: string[] = [];
  walk(payload, '', 0, null, out);
  return out;
}
