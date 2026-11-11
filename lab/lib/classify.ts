// lab/lib/classify.ts
export type HookStatus = 'unsupported' | 'confirmed' | 'confirmed-missing-fields' | 'config-error' | 'untriggered' | 'not-exercised';
export interface RunEvidence {
  scenario: string;
  expects: string[];
  events: Record<string, { count: number; session: boolean }>;
  unsupported: string[];   // from diagnoseHooks over the run's stderr + stdout
  ran: boolean;            // the app was actually launched
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
    const expected = ran.filter((r) => firedAny(r) && r.expects.includes(e)).map((r) => r.scenario);
    out[e] = expected.length > 0
      ? { status: 'untriggered', reason: `expected in ${expected.join(', ')}, where other hooks fired` }
      : { status: 'not-exercised', reason: 'no run with working hooks was designed to trigger it' };
  }
  return out;
}
