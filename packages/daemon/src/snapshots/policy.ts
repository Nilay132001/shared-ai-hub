// packages/daemon/src/snapshots/policy.ts — the policy's `secretPatterns` for snapshot exclusion (review C2). The format
// is M2's (`config/policy.compiled.json`, m2-formats §3); validation is M5's TS mirror of the M2 strict reader
// (`validateCompiledPolicy`, packages/core/src/security/policy.ts), injected so M6 never redefines the format.
// Missing file → [] (M2's documented built-in default = the floor list, which secretMatcher always adds).
// Unreadable or invalid file → PolicyInvalidError: captures are refused (`policy-invalid`), never a silent floor-only run.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PolicyInvalidError } from './engine.ts';

export type CompiledPolicyValidator = (x: unknown) => { ok: true; value: { secretPatterns: readonly string[] } } | { ok: false; [k: string]: unknown };
export const POLICY_FILE = 'policy.compiled.json';
const MAX_POLICY_BYTES = 1 << 20;     // M2 §3: read with a 1 MiB cap

export function policySecretPatterns(configDir: string, validate: CompiledPolicyValidator): () => readonly string[] {
  const file = join(configDir, POLICY_FILE);
  let key = '';
  let cached: readonly string[] = [];
  return () => {
    let st;
    try { st = statSync(file); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') { key = 'absent'; cached = []; return cached; }
      throw new PolicyInvalidError(`policy unreadable: ${(e as NodeJS.ErrnoException).code}`);
    }
    if (!st.isFile() || st.size > MAX_POLICY_BYTES) throw new PolicyInvalidError('policy is not a regular file under 1 MiB');
    const k = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (k === key) return cached;
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new PolicyInvalidError('policy is not JSON'); }
    const v = validate(parsed);
    if (!v.ok) throw new PolicyInvalidError('policy failed validation');
    key = k; cached = [...v.value.secretPatterns];
    return cached;
  };
}
