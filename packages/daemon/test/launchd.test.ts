// Every test uses a temp LaunchAgents dir or a FAKE user home with a recording `exec`: the real ~/Library/LaunchAgents
// and launchctl are never touched (Nilay 2026-11-13: no real install, no launchd change).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installAgent, installedCopy, LAUNCHD_LABEL, VENDOR_FILES, renderPlist, uninstallAgent } from '../src/launchd.ts';
import type { AgentOptions } from '../src/launchd.ts';
import { rpcCall } from '../src/client.ts';
import { DAEMON_NODE_FLAGS } from '../src/peercred.ts';
import { tempHome, waitForPing } from './helpers.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

function opts(over: Partial<AgentOptions> = {}) {
  const calls: string[][] = [];
  const o: AgentOptions = {
    userHome: tempHome(), hubHome: tempHome(), approve: false, uid: 501,
    exec: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stderr: '' }; },
    nodePath: process.execPath, sourceRoot: REPO, ...over,
  };
  return { o, calls };
}

test('renderPlist: label, program, AIHUB_HOME, AIHUB_LAUNCHD, throttle, logs; XML-escaped; plutil -lint accepts it', () => {
  const xml = renderPlist({ nodePath: '/n', mainPath: '/a & b/<main>.ts', hubHome: '/h' });
  assert.match(xml, /<key>Label<\/key><string>local\.aihub\.aihubd<\/string>/);
  assert.match(xml, /<string>\/a &amp; b\/&lt;main&gt;\.ts<\/string>/);
  assert.match(xml, /<key>AIHUB_HOME<\/key><string>\/h<\/string>/);
  assert.match(xml, /<key>AIHUB_LAUNCHD<\/key><string>1<\/string>/);
  assert.match(xml, /<key>ThrottleInterval<\/key><integer>10<\/integer>/);
  assert.match(xml, /<string>\/n<\/string>\s*<string>--experimental-ffi<\/string>\s*<string>--disable-warning=ExperimentalWarning<\/string>\s*<string>\/a &amp; b/, 'the daemon runs with the peer-credential flags (v6)');
  assert.match(xml, /<key>SuccessfulExit<\/key><false\/>/);
  assert.match(xml, /<string>\/h\/logs\/launchd\.err\.log<\/string>/);
  const f = join(tempHome(), 'x.plist');
  writeFileSync(f, xml);
  if (existsSync('/usr/bin/plutil')) {
    const r = spawnSync('/usr/bin/plutil', ['-lint', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
});

test('installedCopy: core + daemon sources only (no tests, only the vendored files the daemon imports), content-addressed under <hub>/app', () => {
  const hub = tempHome();
  const c = installedCopy(REPO, hub);
  assert.ok(c.files.includes('packages/daemon/src/main.ts'));
  assert.ok(c.files.includes('packages/core/src/paths.ts'));
  assert.ok(c.files.every((f) => f.endsWith('.ts') && !f.includes('/test/')));
  assert.ok(c.files.filter((f) => f.includes('vendor-companion')).every((f) => VENDOR_FILES.includes(f)), 'only the vendored files the daemon imports');
  assert.match(c.appDir, new RegExp(`^${hub}/app/[0-9a-f]{16}$`));
  assert.equal(installedCopy(REPO, hub).appDir, c.appDir, 'same sources → same directory');
});

test('installedCopy: every relative import reachable from main.ts is in the copy', () => {
  const c = installedCopy(REPO, tempHome());
  const have = new Set(c.files);
  const seen = new Set<string>();
  const todo = ['packages/daemon/src/main.ts'];
  while (todo.length) {
    const f = todo.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    assert.ok(have.has(f), `installed copy is missing ${f}`);
    const src = readFileSync(join(REPO, f), 'utf8');
    // Static value imports/re-exports only: `import type` is erased, and dynamic import() is lazy by design (the
    // vendored redactor is deliberately absent; fn/bind.ts loads it on demand).
    for (const m of src.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s*['"](\.{1,2}\/[^'"]+\.ts)['"]/gm)) todo.push(relative(REPO, resolve(REPO, dirname(f), m[1])));
  }
});

test('install into a temp LaunchAgents dir: dry run writes nothing; --approve copies the daemon under the hub home and the plist runs that copy; launchctl never runs', () => {
  const dir = join(tempHome(), 'LaunchAgents');
  const { o, calls } = opts({ launchAgentsDir: dir });
  const dry = installAgent(o);
  assert.equal(dry.done, false);
  assert.match(dry.actions[0], new RegExp(`^copy \\d+ files from .* -> ${dry.appDir}$`));
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(join(o.hubHome, 'app')), false);
  const r = installAgent({ ...o, approve: true });
  assert.equal(r.done, true);
  assert.equal(statSync(r.plistPath).mode & 0o777, 0o644);
  const mainPath = join(r.appDir, 'packages', 'daemon', 'src', 'main.ts');
  assert.equal(readFileSync(r.plistPath, 'utf8'), renderPlist({ nodePath: o.nodePath, mainPath, hubHome: o.hubHome }));
  assert.ok(!readFileSync(r.plistPath, 'utf8').includes(REPO), 'the plist never points into the checkout');
  assert.equal(readFileSync(join(r.appDir, 'packages', 'daemon', 'src', 'ingest.ts'), 'utf8'), readFileSync(join(REPO, 'packages', 'daemon', 'src', 'ingest.ts'), 'utf8'));
  assert.ok(existsSync(join(o.hubHome, 'logs')), 'install creates the logs dir the plist points at');
  assert.deepEqual(readdirSync(join(o.hubHome, 'app')), [r.appDir.split('/').pop()], 'no staging leftovers');
  assert.equal(installAgent({ ...o, approve: true }).done, true, 'identical re-install is a no-op');
  assert.deepEqual(calls, []);
});

test('the installed copy runs on its own: aihubd from <hub>/app answers ping', async () => {
  const { o } = opts({ launchAgentsDir: join(tempHome(), 'LaunchAgents'), approve: true });
  const r = installAgent(o);
  const home = tempHome();
  const child = spawn(process.execPath, [...DAEMON_NODE_FLAGS, join(r.appDir, 'packages', 'daemon', 'src', 'main.ts')], { env: { ...process.env, AIHUB_HOME: home }, stdio: 'ignore' });
  const exited = new Promise<number | null>((res) => child.on('exit', res));
  try {
    await waitForPing(join(home, 'run', 'aihubd.sock'));
    assert.equal(((await rpcCall(join(home, 'run', 'aihubd.sock'), 'ping')) as { pid: number }).pid, child.pid);
  } finally {
    child.kill('SIGTERM');
  }
  assert.equal(await exited, 0);
});

test('changing the checkout after install never changes the installed copy; a reinstall gets a new directory and is refused while the old plist is in place', () => {
  const src = tempHome();
  cpSync(join(REPO, 'packages', 'core', 'src'), join(src, 'packages', 'core', 'src'), { recursive: true });
  cpSync(join(REPO, 'packages', 'daemon', 'src'), join(src, 'packages', 'daemon', 'src'), { recursive: true });
  const dir = join(tempHome(), 'LaunchAgents');
  const { o } = opts({ launchAgentsDir: dir, sourceRoot: src, approve: true });
  const first = installAgent(o);
  const before = readFileSync(join(first.appDir, 'packages', 'daemon', 'src', 'log.ts'), 'utf8');
  writeFileSync(join(src, 'packages', 'daemon', 'src', 'log.ts'), before + '\n// edited in the checkout\n');
  assert.equal(readFileSync(join(first.appDir, 'packages', 'daemon', 'src', 'log.ts'), 'utf8'), before);
  const second = installAgent(o);
  assert.notEqual(second.appDir, first.appDir);
  assert.equal(second.done, false);
  assert.match(second.message, /exists with different content/);
  assert.equal(existsSync(second.appDir), false, 'a refused install copies nothing (no unused app dir accumulates)');
  assert.deepEqual(readdirSync(join(o.hubHome, 'app')), [first.appDir.split('/').pop()]);
});

test('install refuses to overwrite a different existing plist', () => {
  const dir = join(tempHome(), 'LaunchAgents');
  mkdirSync(dir);
  writeFileSync(join(dir, `${LAUNCHD_LABEL}.plist`), 'someone else');
  const { o } = opts({ launchAgentsDir: dir, approve: true });
  const r = installAgent(o);
  assert.equal(r.done, false);
  assert.match(r.message, /refused/);
  assert.equal(readFileSync(r.plistPath, 'utf8'), 'someone else');
});

test('the (fake) real LaunchAgents domain: launchctl only with approve, with the exact arguments; print before re-bootstrap', () => {
  const { o, calls } = opts();
  const plist = join(o.userHome, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  const dry = installAgent(o);
  assert.equal(dry.done, false);
  assert.ok(dry.actions.includes(`launchctl bootstrap gui/501 ${plist}`));
  assert.deepEqual(calls, []);
  assert.equal(installAgent({ ...o, approve: true }).message, 'installed and loaded');
  assert.equal(installAgent({ ...o, approve: true }).message, 'already installed and loaded');
  assert.deepEqual(calls, [['launchctl', 'bootstrap', 'gui/501', plist], ['launchctl', 'print', `gui/501/${LAUNCHD_LABEL}`]]);
  assert.equal(uninstallAgent(o).done, false, 'uninstall dry run');
  assert.equal(uninstallAgent({ ...o, approve: true }).done, true);
  assert.deepEqual(calls[2], ['launchctl', 'bootout', `gui/501/${LAUNCHD_LABEL}`]);
});

test('real domain: a case variant or symlink of ~/Library/LaunchAgents counts as the real domain', () => {
  const { o, calls } = opts({ approve: true });
  mkdirSync(join(o.userHome, 'Library', 'LaunchAgents'), { recursive: true });
  const r = installAgent({ ...o, launchAgentsDir: join(o.userHome, 'library', 'launchagents') });
  assert.equal(r.done, true);
  assert.equal(calls[0][1], 'bootstrap', 'launchctl is part of the (gated) real-domain install');
});

test('a failing launchctl bootstrap is reported, not hidden', () => {
  const { o } = opts({ approve: true, exec: () => ({ status: 5, stderr: 'Bootstrap failed: 5: Input/output error\n' }) });
  const r = installAgent(o);
  assert.equal(r.done, false);
  assert.match(r.message, /bootstrap failed \(5\)/);
});

test('uninstall moves the plist into the hub backups and leaves the installed copy (never deletes); nothing installed → nothing to do', () => {
  const dir = join(tempHome(), 'LaunchAgents');
  const { o, calls } = opts({ launchAgentsDir: dir });
  assert.equal(uninstallAgent({ ...o, approve: true }).message, 'not installed: nothing to do');
  const ins = installAgent({ ...o, approve: true });
  const content = readFileSync(ins.plistPath, 'utf8');
  assert.equal(uninstallAgent(o).done, false);
  assert.equal(existsSync(ins.plistPath), true, 'dry run leaves it');
  assert.equal(uninstallAgent({ ...o, approve: true }).done, true);
  assert.equal(existsSync(ins.plistPath), false);
  const backups = readdirSync(join(o.hubHome, 'backups', 'launchd'));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(o.hubHome, 'backups', 'launchd', backups[0]), 'utf8'), content);
  assert.ok(existsSync(ins.appDir), 'installed copy kept');
  assert.deepEqual(calls, []);
});

test('I1: a domain that cannot be determined (dangling Library symlink) is REFUSED: no plist, no copy, no exec; dry run notes it', () => {
  const userHome = tempHome();
  symlinkSync(join(tempHome(), 'nowhere'), join(userHome, 'Library'));
  const dir = join(tempHome(), 'LaunchAgents');
  const { o, calls } = opts({ userHome, launchAgentsDir: dir, approve: true });
  const r = installAgent(o);
  assert.equal(r.done, false);
  assert.match(r.message, /cannot determine whether .* is ~\/Library\/LaunchAgents; refused/);
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(join(o.hubHome, 'app')), false);
  assert.deepEqual(calls, []);
  const dry = installAgent({ ...o, approve: false });
  assert.equal(dry.done, false);
  assert.ok(dry.actions.some((a) => /undetermined/.test(a)));
  // uninstall: even with a plist present in the temp dir, nothing is moved and bootout never runs
  mkdirSync(dir);
  writeFileSync(join(dir, `${LAUNCHD_LABEL}.plist`), 'x');
  const u = uninstallAgent(o);
  assert.equal(u.done, false);
  assert.match(u.message, /refused/);
  assert.equal(existsSync(join(dir, `${LAUNCHD_LABEL}.plist`)), true);
  assert.deepEqual(calls, []);
});

test('I2: the real domain is matched against every user home (extraUserHomes), so a fake $HOME cannot hide the real dir', () => {
  const homeB = tempHome();
  mkdirSync(join(homeB, 'Library', 'LaunchAgents'), { recursive: true });
  const { o, calls } = opts({ approve: true, extraUserHomes: [homeB], launchAgentsDir: join(homeB, 'Library', 'LaunchAgents') });
  const r = installAgent(o);
  assert.equal(r.done, true);
  assert.equal(r.message, 'installed and loaded');
  assert.equal(calls[0][1], 'bootstrap');
  assert.equal(uninstallAgent(o).done, true);
  assert.equal(calls.at(-1)![1], 'bootout');
});

test('M1: a symlink to the fake real LaunchAgents dir counts as the real domain', () => {
  const { o, calls } = opts({ approve: true });
  mkdirSync(join(o.userHome, 'Library', 'LaunchAgents'), { recursive: true });
  const link = join(tempHome(), 'link');
  symlinkSync(join(o.userHome, 'Library', 'LaunchAgents'), link);
  const r = installAgent({ ...o, launchAgentsDir: link });
  assert.equal(r.done, true);
  assert.equal(calls[0][1], 'bootstrap');
});

test('review m3: an approved target that is a parent or child of a home\'s Library/LaunchAgents (but not equal) is refused; nothing written or run', () => {
  const homeB = tempHome();
  for (const over of [
    (o: AgentOptions) => join(o.userHome, 'Library'),
    (o: AgentOptions) => join(o.userHome, 'Library', 'LaunchAgents', 'x'),
    () => join(homeB, 'LIBRARY'),
    () => join(homeB, 'Library', 'LaunchAgents', 'sub', 'deeper'),
  ]) {
    const { o, calls } = opts({ approve: true, extraUserHomes: [homeB] });
    const dir = over(o);
    const r = installAgent({ ...o, launchAgentsDir: dir });
    assert.equal(r.done, false, dir);
    assert.match(r.message, /overlaps .*Library\/LaunchAgents.*refused/);
    assert.equal(existsSync(join(dir, `${LAUNCHD_LABEL}.plist`)), false);
    assert.equal(existsSync(r.appDir), false, 'no installed copy either');
    const u = uninstallAgent({ ...o, launchAgentsDir: dir });
    assert.equal(u.done, false);
    assert.match(u.message, /refused/);
    assert.deepEqual(calls, []);
    assert.equal(installAgent({ ...o, approve: false, launchAgentsDir: dir }).done, false, 'dry run still allowed');
  }
  const { o } = opts({ approve: true });
  assert.equal(installAgent({ ...o, launchAgentsDir: join(tempHome(), 'Library', 'LaunchAgents') }).done, true, 'an unrelated temp dir is fine');
});

test('review m3: a real-domain --approve is refused when the process home differs from the account home (faked $HOME)', () => {
  const { o, calls } = opts({ approve: true });
  const r = installAgent({ ...o, homes: { process: o.userHome, account: tempHome() } });
  assert.equal(r.done, false);
  assert.match(r.message, /home .* differs from the account home .*refused/);
  assert.deepEqual(calls, []);
  assert.equal(existsSync(r.plistPath), false);
  const u = uninstallAgent({ ...o, homes: { process: o.userHome, account: tempHome() } });
  assert.equal(u.done, false);
  assert.deepEqual(calls, []);
  const ok = installAgent({ ...o, homes: { process: o.userHome, account: o.userHome } });
  assert.equal(ok.done, true, 'equal homes: allowed');
  const notReal = installAgent({ ...o, launchAgentsDir: join(tempHome(), 'agents'), homes: { process: o.userHome, account: tempHome() } });
  assert.equal(notReal.done, true, 'a non-real target is not affected');
});
