// packages/cli/src/main.ts — `aihub` CLI. M3: `aihub daemon install|uninstall [--approve] [--launch-agents-dir DIR]`;
// M5: history/release/policy; M11: `aihub worktree create` (lab only, worktree-cli.ts); M12: `aihub install …`
// (CLI-only, install-cli.ts); M10: every other root goes to the generated function commands (fn-cli.ts).
// Exit codes: 0 done, 2 dry run (approval required), 1 refused/failed, 64 usage.
import { spawnSync } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { hubHome } from '../../core/src/paths.ts';
import { processApprove } from '../../core/src/security/approval.ts';
import { installAgent, uninstallAgent } from '../../daemon/src/launchd.ts';
import type { Exec } from '../../daemon/src/launchd.ts';
import { runInstallCli } from './install-cli.ts';
import { runSecurityCli } from './security-cli.ts';
import { realSecurityDeps } from './security-deps.ts';
import { runWorktreeCli } from './worktree-cli.ts';

// The real install (no --launch-agents-dir) is a Nilay-only STOP; tests always pass a temp --launch-agents-dir.
const USAGE = 'usage: aihub daemon install|uninstall [--approve] [--launch-agents-dir DIR]\n';
const args = process.argv.slice(2);
const exec: Exec = (cmd, a) => {
  const r = spawnSync(cmd === 'launchctl' ? '/bin/launchctl' : cmd, a, { encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr ?? '' };
};

function main(): number {
  if (args[0] === 'history' || args[0] === 'release' || args[0] === 'policy') return runSecurityCli(args, realSecurityDeps());
  if (args[0] === 'worktree') return runWorktreeCli(args.slice(1), { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });
  if (args[0] === 'install') return runInstallCli(args.slice(1), { approve: processApprove, out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });
  if (args[0] !== 'daemon') return -1;                                  // function commands: fn-cli.ts (M10)
  if (args[1] !== 'install' && args[1] !== 'uninstall') { process.stderr.write(USAGE); return 64; }
  let approve = false;
  let launchAgentsDir: string | undefined;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--approve') approve = true;
    else if (args[i] === '--launch-agents-dir' && args[i + 1] && !args[i + 1].startsWith('--')) launchAgentsDir = args[++i];
    else { process.stderr.write(USAGE); return 64; }
  }
  const opts = {
    userHome: homedir(), extraUserHomes: [userInfo().homedir], hubHome: hubHome(), launchAgentsDir, approve, uid: process.getuid!(), exec,
    nodePath: process.execPath, sourceRoot: fileURLToPath(new URL('../../../', import.meta.url)),
  };
  const r = args[1] === 'install' ? installAgent(opts) : uninstallAgent(opts);
  process.stdout.write(`${r.message}\n${r.actions.map((a) => `  ${r.done ? 'did' : 'would'}: ${a}`).join('\n')}${r.actions.length ? '\n' : ''}`);
  if (r.done) return 0;
  return r.message.startsWith('dry run') ? 2 : 1;
}

const code = main();
if (code !== -1) process.exit(code);
else {
  const { cliMain } = await import('./fn-cli.ts');
  const { rpcCall } = await import('../../daemon/src/client.ts');
  const { daemonPaths } = await import('../../daemon/src/daemon-paths.ts');
  const sock = daemonPaths(hubHome()).socket;
  process.exit(await cliMain(args, { cwd: process.cwd(), now: Date.now, out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s), call: (m, p) => rpcCall(sock, m, p, 10_000) }));
}
