// lab/lib/classify.ts
export type HookStatus = 'unsupported' | 'confirmed' | 'confirmed-missing-fields' | 'config-error' | 'untriggered' | 'not-exercised';
export interface RunEvidence {
  scenario: string;
  expects: string[];
  events: Record<string, { count: number; session: boolean }>;
  unsupported: string[];   // from diagnoseHooks over the run's stderr + stdout
  ran: boolean;            // the app was actually launched
  modelFailed?: boolean;   // the model call failed: events that did not fire say nothing about the hooks
}

// Cursor is launched by hand: a phase ran if it left a hook log or Nilay pasted its replies.
export const cursorRan = (logExists: boolean, repliesPresent: boolean): boolean => logExists || repliesPresent;

// The smoke result must show a clean run before core/long may spend budget.
export function smokeGateOk(r: { ran?: boolean; exitCode?: number | null; streamParsed?: boolean; modelError?: string | null; summary?: { events?: object } } | null): boolean {
  return !!r && r.ran === true && Object.keys(r.summary?.events ?? {}).length > 0
    && r.exitCode === 0 && r.streamParsed === true && !r.modelError;
}

const esc =(s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BAD = /\b(unknown|invalid|unsupported|unrecognized|unrecognised|not supported)\b/i;

export function diagnoseHooks(lines: string[], events: string[]): string[] {
  return events.filter((e) => {
    const re = new RegExp(`\\b${esc(e)}\\b`);
    return lines.some((l) => BAD.test(l) && re.test(l));
  });
}

export function classifyHooks(configured: string[], runs: RunEvidence[]): Record<string, { status: HookStatus; reason: string }> {
  const ran = runs.filter((r) => r.ran);
  const firedAny = (r: RunEvidence) => Object.values(r.events).some((x) => x.count > 0);
  const anyFired = ran.some(firedAny);
  const out: Record<string, { status: HookStatus; reason: string }> = {};
  for (const e of configured) {
    const flagged = ran.some((r) => r.unsupported.includes(e));
    const fired = ran.filter((r) => r.events[e]?.count);
    if (fired.length > 0) {
      const note = flagged ? '; a diagnostic line also named it unknown or invalid (conflict)' : '';
      out[e] = fired.every((r) => r.events[e].session)
        ? { status: 'confirmed', reason: `fired in ${fired.map((r) => r.scenario).join(', ')}${note}` }
        : { status: 'confirmed-missing-fields', reason: `fired without a session id${note}` };
      continue;
    }
    if (flagged) { out[e] = { status: 'unsupported', reason: 'the app reported the event as unknown or invalid' }; continue; }
    if (ran.length === 0) { out[e] = { status: 'not-exercised', reason: 'no run launched' }; continue; }
    if (!anyFired) { out[e] = { status: 'config-error', reason: 'no hook fired in any launched run: configuration not loaded or rejected' }; continue; }
    const expected = ran.filter((r) => !r.modelFailed && firedAny(r) && r.expects.includes(e)).map((r) => r.scenario);
    const failed = ran.filter((r) => r.modelFailed && r.expects.includes(e)).map((r) => r.scenario);
    out[e] = expected.length > 0
      ? { status: 'untriggered', reason: `expected in ${expected.join(', ')}, where other hooks fired` }
      : failed.length > 0
        ? { status: 'not-exercised', reason: `model call failed in ${failed.join(', ')}, so the event could not be triggered` }
        : { status: 'not-exercised', reason: 'no run with working hooks was designed to trigger it' };
  }
  return out;
}
