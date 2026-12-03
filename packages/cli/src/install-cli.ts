// packages/cli/src/install-cli.ts — `aihub install …` (M12; m10-functions §5: install_plan / install_apply /
// install_uninstall / install_restore are CLI-only, never MCP tools and never socket methods — `install` is a reserved CLI
// root, dispatched by main.ts). --home and --hub-home are REQUIRED (no default): the real home additionally needs
// --real-home, and every --real-home run is a Nilay STOP. Commands that write app configs (apply, uninstall, restore with
// --discard-later-changes) first pass M5's human pre-check (`requireHumanApproval`, injected as `approve`) and consume the
// token for exactly that action, AFTER the cheap checks (fresh token, manifest present) so nobody approves a run that then
// refuses (review M12R-M2). With --real-home even the read-only commands (inventory, plan, verify, restore preview) pass
// the pre-check (`install_real_home_read`) before ANY file is touched (review M12R-I1): reading the real configs is itself
// a Nilay-only act.
// Exit codes (aihub convention): 0 done, 1 refused/failed, 64 usage. Output: one JSON document (stdout on 0, stderr else).
import { join } from 'node:path';
import type { Approve } from '../../core/src/security/approval.ts';
import { consumeHumanApproval } from '../../core/src/security/approval.ts';
import { apply, dryRun, InstallRefused, inventory, readManifest, restoreFromBackup, restorePreview, uninstall, verify, type Ctx } from './install/install.ts';
import { renderLabClaude } from './install/lab-render.ts';

export const INSTALL_USAGE = [
  'usage: aihub install <inventory|plan|verify|uninstall|restore> --home <abs> --hub-home <abs> [--real-home]',
  '       aihub install apply --home <abs> --hub-home <abs> --token <token from plan> [--real-home]',
  '       aihub install restore --home <abs> --hub-home <abs> --discard-later-changes --token <token from the preview>',
  '       aihub install lab-render --out <abs dir inside ~/Developer/aihub-lab> --hub-home <abs>',
].join('\n') + '\n';

export interface InstallCliDeps { approve: Approve; out(s: string): void; err(s: string): void }

const FLAGS = new Set(['--home', '--hub-home', '--token', '--out']);
const SWITCHES = new Set(['--real-home', '--discard-later-changes']);

function parse(argv: string[]): { cmd: string; v: Map<string, string>; s: Set<string> } | null {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) return null;
  const v = new Map<string, string>();
  const s = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (SWITCHES.has(a) && !s.has(a)) s.add(a);
    else if (FLAGS.has(a) && !v.has(a) && rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) v.set(a, rest[++i]);
    else return null;
  }
  return { cmd, v, s };
}

/** M5 pre-check for one install action; false (and a refusal printed) unless a human approved exactly this action. */
function approved(d: InstallCliDeps, action: 'install_apply' | 'install_uninstall' | 'install_restore' | 'install_real_home_read'): boolean {
  const a = d.approve(action);
  if (!a.ok) { d.err(`${JSON.stringify({ refused: `not-approved (${a.error})`, action })}\n`); return false; }
  if (!consumeHumanApproval(a.value, action)) { d.err(`${JSON.stringify({ refused: 'approval token not valid', action })}\n`); return false; }
  return true;
}

export function runInstallCli(argv: string[], d: InstallCliDeps): number {
  const p = parse(argv);
  if (p === null) { d.err(INSTALL_USAGE); return 64; }
  const { cmd, v, s } = p;
  const hub = v.get('--hub-home');
  const done = (r: unknown): number => { d.out(`${JSON.stringify(r, null, 2)}\n`); return 0; };
  const fail = (e: unknown): number => {
    d.err(`${JSON.stringify(e instanceof InstallRefused ? { refused: e.message } : { error: (e as Error).message })}\n`);
    return 1;
  };
  if (cmd === 'lab-render') {                         // lab-only output; reads and writes no home config (M14-I8)
    if (v.get('--out') === undefined || hub === undefined || v.has('--home') || v.has('--token') || s.size > 0) { d.err(INSTALL_USAGE); return 64; }
    const b = join(hub, 'bin');
    try { return done(renderLabClaude({ out: v.get('--out')!, hookBinary: join(b, 'aihub-hook'), mcpBinary: join(b, 'aihub-mcp') })); }
    catch (e) { return fail(e); }
  }
  const home = v.get('--home');
  if (home === undefined || hub === undefined || v.has('--out')) { d.err(INSTALL_USAGE); return 64; }
  const ctx: Ctx = { home, hubHome: hub, allowRealHome: s.has('--real-home') };
  const hook = join(hub, 'bin', 'aihub-hook');
  const mcp = join(hub, 'bin', 'aihub-mcp');
  const token = v.get('--token');
  const writes = cmd === 'apply' || cmd === 'uninstall' || (cmd === 'restore' && s.has('--discard-later-changes'));
  if (ctx.allowRealHome && !writes && !approved(d, 'install_real_home_read')) return 1;   // before any read (M12R-I1)
  try {
    switch (cmd) {
      case 'inventory': return done(inventory(ctx));
      case 'plan': {
        const r = dryRun(ctx, hook, mcp);
        return done({ ok: r.ok, token: r.token, refusals: r.refusals, warnings: r.warnings,
          insertions: r.files.map((f) => ({ target: f.target, existedBefore: f.existedBefore, insertions: f.insertions })) });
      }
      case 'apply': {
        if (token === undefined) { d.err(`${INSTALL_USAGE}apply needs --token from plan\n`); return 64; }
        const pre = dryRun(ctx, hook, mcp);                // cheap check before the prompt (M12R-M2); apply re-checks
        if (!pre.ok || pre.token !== token) throw new InstallRefused('token mismatch: run plan again (files changed or plan refused)');
        if (!approved(d, 'install_apply')) return 1;
        return done(apply(ctx, hook, mcp, token));
      }
      case 'verify': return done(verify(ctx));
      case 'uninstall':
        if (readManifest(hub) === null) throw new InstallRefused('no install manifest: nothing to uninstall');
        if (!approved(d, 'install_uninstall')) return 1;
        return done(uninstall(ctx));
      case 'restore': {
        if (!s.has('--discard-later-changes')) return done({ restored: false, preview: restorePreview(ctx) });
        if (token === undefined) { d.err(`${INSTALL_USAGE}restore --discard-later-changes needs --token from the preview\n`); return 64; }
        if (restorePreview(ctx).token !== token) throw new InstallRefused('token mismatch: run restore (preview) again');
        if (!approved(d, 'install_restore')) return 1;
        return done(restoreFromBackup(ctx, { discardLaterChanges: true, token }));
      }
      default: d.err(INSTALL_USAGE); return 64;
    }
  } catch (e) { return fail(e); }
}
