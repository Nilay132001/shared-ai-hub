// packages/cli/src/main.ts — `aihub` CLI. M3 adds only `aihub daemon install|uninstall [--approve] [--launch-agents-dir DIR]`.
// Exit codes: 0 done, 2 dry run (approval required), 1 refused/failed, 64 usage.
import { spawnSync } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { hubHome } from '../../core/src/paths.ts';
import { installAgent, uninstallAgent } from '../../daemon/src/launchd.ts';
import type { Exec } from '../../daemon/src/launchd.ts';
import { runSecurityCli } from './security-cli.ts';
import { realSecurityDeps } from './security-deps.ts';

// The real install (no --launch-agents-dir) is a Nilay-only STOP; tests always pass a temp --launch-agents-dir.
const USAGE = 'usage: aihub daemon install|uninstall [--approve] [--launch-agents-dir DIR]\n';
const args = process.argv.slice(2);
const exec: Exec = (cmd, a) => {
  const r = spawnSync(cmd === 'launchctl' ? '/bin/launchctl' : cmd, a, { encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr ?? '' };
};

function main(): number {
  if (args[0] === 'history' || args[0] === 'release' || args[0] === 'policy') return runSecurityCli(args, realSecurityDeps());
  if (args[0] !== 'daemon' || (args[1] !== 'install' && args[1] !== 'uninstall')) { process.stderr.write(USAGE); return 64; }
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

process.exit(main());
