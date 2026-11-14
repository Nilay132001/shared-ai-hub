// lab/run-lab.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readLog, type App, type HookRecord } from './lib/record.ts';
import { runApp } from './lib/run.ts';
import { summarize, transcriptLatency } from './lib/analysis.ts';
import { scanTranscript } from './lib/transcript-scan.ts';
import { parseStream } from './lib/stream.ts';
import { diagnoseHooks, smokeGateOk } from './lib/classify.ts';
import { isPost } from './lib/probes.ts';
import { reserveRun } from './lib/budget.ts';
import { DEFAULT_LAB_ROOT, validateToken, safeLabDir, checkLabDir, safeWriteFile } from './lib/paths.ts';
import { CANARY, makeLabRepo, type LabRepo, type SetupInfo } from './make-lab-repo.ts';
import { FlakyProxy } from './flaky-proxy.ts';
import { RECORDER, writeClaudeSettings, labPlanFile, configuredEvents } from './configs.ts';
import { SCENARIOS, codexNoTimeoutResult, type Scenario, type Stage, type ProxyEvidence } from './scenarios.ts';
import { CODEX_BIN, envForLab } from './lab-policy.ts';
import { basePlan, claudeModel, extraEnv, launchCommand } from './lib/launch.ts';
import { planDryRun, renderDryRun, fsDryRunDeps } from './lib/dry-run.ts';
import { PLAN_FILE } from './lib/plan.ts';
import { verifyCodexHome } from './prepare-codex-home.ts';

const HUB = fileURLToPath(new URL('..', import.meta.url));
const DIAG = /hook|config|unknown|invalid|unsupported|unrecogni[sz]ed/i;

const { values } = parseArgs({ options: {
  app: { type: 'string' }, run: { type: 'string' }, stage: { type: 'string' }, scenario: { type: 'string' },
  'max-runs': { type: 'string', default: '12' }, 'raise-budget': { type: 'string' },
  'allow-long': { type: 'boolean', default: false }, rerun: { type: 'boolean', default: false }, reanalyze: { type: 'boolean', default: false },
  'dry-run': { type: 'boolean', default: false },
} });
const app = values.app as App;
if (app !== 'claude' && app !== 'codex') throw new Error('--app must be claude or codex (Cursor uses prepare-cursor.ts)');
const runId = validateToken('run id', values.run ?? '');
const stage = values.stage as Stage;
if (!['smoke', 'core', 'long'].includes(stage)) throw new Error('--stage must be smoke, core or long');
if (values.scenario) validateToken('scenario', values.scenario.toLowerCase());
const launching = !values.reanalyze;

// --dry-run: report gates, budget and the exact launch plan. Read-only: no lab dir (not even lab-results/<run>), no budget
// reservation, no result file, no proxy, no launch, no `--version` call. Must stay ahead of every mkdir/write below.
if (values['dry-run']) {
  if (values.reanalyze) throw new Error('--dry-run cannot be combined with --reanalyze');
  const dir = join(HUB, 'lab-results', runId);
  const plan = planDryRun({
    app, stage, scenario: values.scenario, allowLong: values['allow-long'], rerun: values.rerun, maxRuns: Number(values['max-runs']),
    raiseTo: values['raise-budget'] ? Number(values['raise-budget']) : undefined, model: claudeModel(process.env), parentEnv: process.env,
  }, fsDryRunDeps(dir, () => verifyCodexHome(DEFAULT_LAB_ROOT, RECORDER)));
  console.log(renderDryRun(app, runId, stage, plan));
  process.exit(0);
}

if (launching && stage === 'long' && !values['allow-long']) throw new Error('long scenarios need --allow-long (up to 15 minutes each)');
const outDir = join(HUB, 'lab-results', runId);
mkdirSync(outDir, { recursive: true });
const budgetFile = join(outDir, 'budget.json');

if (launching && stage !== 'smoke') {
  const smoke = join(outDir, `${app}-H13.json`);
  const r = existsSync(smoke) ? JSON.parse(readFileSync(smoke, 'utf8')) : null;
  if (!smokeGateOk(r)) throw new Error(`run the smoke stage for ${app} first: it must exit 0, parse its stream, record no model error, and fire hooks`);
}

interface Saved {
  version: string; launched: boolean; exitCode: number | null; signal: string | null; durationMs: number;
  triggered: boolean; triggeredAt: number | null; transcriptGrowth: { path: string; t: number; size: number }[];
  proxy: ProxyEvidence | null; setup: SetupInfo | null; initialHead: string;
  survivors: number[]; error?: string;
}

const readIf = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
// Result JSON is committed: strip absolute paths from free-text error strings.
const redactPaths = (t: string) => t.replace(/(?:[A-Za-z]:)?(?:[\\/][^\s"'`:,;()[\]]+){2,}/g, '<path>');

function analyze(s: Scenario, lab: LabRepo, labName: string, rawDir: string, saved: Saved) {
  const log = join(lab.root, 'hooks.log');
  const { records, corrupt } = readLog(log);
  const stdout = readIf(join(rawDir, 'stdout.txt'));
  const stderr = readIf(join(rawDir, 'stderr.txt'));
  const view = parseStream(app as 'claude' | 'codex', stdout);
  const withT = records.find((r) => r.transcriptPath && r.cwd);
  const scan = withT ? scanTranscript(withT.transcriptPath!, withT.cwd, lab.root, { ...CANARY })
    : { scanned: false, reason: 'no transcript path or cwd in hook payloads', hits: {} };
  // Parsed tool outputs count as evidence only if the parser found some whenever post-tool hooks fired.
  const toolOutputs = view.parsed && view.modelError === undefined && (view.toolOutputs.length > 0 || !records.some(isPost)) ? view.toolOutputs : null;
  const configured = configuredEvents(app, s.plan(basePlan(log)));
  return {
    scenario: s.id, title: s.title, stage: s.stage, app, version: saved.version, labName, ran: saved.launched,
    exitCode: saved.exitCode, signal: saved.signal, durationMs: saved.durationMs, triggered: saved.triggered,
    survivors: saved.survivors?.length ?? 0, error: saved.error ? redactPaths(saved.error) : null,
    summary: summarize(records), corruptLines: corrupt, transcriptLatencyMs: transcriptLatency(records, saved.transcriptGrowth),
    configured, expects: s.expects[app],
    unsupportedEvents: diagnoseHooks(`${stderr}\n${stdout}`.split('\n').filter((l) => DIAG.test(l)), configured),
    streamParsed: view.parsed,
    modelError: view.modelError === undefined ? null : redactPaths(view.modelError),
    resultEvidence: scan.scanned ? 'transcript' : toolOutputs !== null ? 'parsed tool output' : `none (${scan.reason})`,
    check: s.check({
      app, lab, reply: view.parsed ? view.reply : null, toolOutputs, records, setup: saved.setup,
      modelError: view.modelError, triggered: saved.triggered, triggeredAt: saved.triggeredAt, proxy: saved.proxy,
      transcriptHits: scan.hits, transcriptScanned: scan.scanned, transcriptPath: scan.scanned ? withT!.transcriptPath : null,
    }),
    sessionIds: [...new Set(records.map((r) => r.sessionId).filter(Boolean))],
  };
}

// If analysis throws, still leave a result file so --reanalyze can find the lab and a plain run does not relaunch.
function safeAnalyze(s: Scenario, lab: LabRepo, labName: string, rawDir: string, saved: Saved): Record<string, unknown> {
  try {
    return analyze(s, lab, labName, rawDir, saved);
  } catch (e) {
    const analysisError = redactPaths(String(e));
    console.log(`${app} ${s.id}: analysis failed: ${analysisError}`);
    return { scenario: s.id, title: s.title, stage: s.stage, app, version: saved.version, labName, ran: saved.launched, analysisError };
  }
}

function existingLab(labName: string): { lab: LabRepo; rawDir: string; saved: Saved } {
  const root = checkLabDir(DEFAULT_LAB_ROOT, runId, labName);
  const rawDir = checkLabDir(DEFAULT_LAB_ROOT, runId, labName, 'raw');
  const saved = JSON.parse(readFileSync(join(rawDir, 'run.json'), 'utf8')) as Saved;
  const lab: LabRepo = { root, repo: join(root, 'repo'), remote: join(root, 'remote'), fakeTranscripts: join(root, 'fake-transcripts'),
    bin: join(root, 'bin'), initialHead: saved.initialHead };
  return { lab, rawDir, saved };
}

// Codex runs use the stable, reviewed hooks.json in the lab CODEX_HOME (never ~/.codex). Stops before any launch if
// it is missing or differs from what prepare-codex-home.ts writes. Credentials are not read.
const codexHome = launching && app === 'codex' ? verifyCodexHome(DEFAULT_LAB_ROOT, RECORDER) : '';

const version = !launching ? ''
  : app === 'claude' ? execFileSync('claude', ['--version']).toString().trim()
  : execFileSync(CODEX_BIN, ['--version'], { env: envForLab(process.env, { CODEX_HOME: codexHome }) }).toString().trim();
const selected = SCENARIOS.filter((s) => s.stage === stage && (!values.scenario || s.id.toLowerCase() === values.scenario.toLowerCase()));
if (values.scenario && selected.length === 0) throw new Error(`scenario ${values.scenario} is not in stage ${stage}`);

for (const s of selected) {
  const resultFile = join(outDir, `${app}-${s.id}.json`);
  const prior = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : null;

  if (values.reanalyze) {
    if (!prior) { console.log(`${app} ${s.id}: no result to re-analyze`); continue; }
    if (!prior.labName) { console.log(`${app} ${s.id}: not exercised, nothing to re-analyze`); continue; }
    const { lab, rawDir, saved } = existingLab(prior.labName);
    writeFileSync(resultFile, JSON.stringify(safeAnalyze(s, lab, prior.labName, rawDir, saved), null, 2));
    console.log(`${app} ${s.id}: re-analyzed from raw output (no model call)`);
    continue;
  }
  if (prior && !values.rerun) { console.log(`${app} ${s.id}: result exists, skipped (use --rerun)`); continue; }
  if (app === 'codex' && s.plan(basePlan('')).noTimeout) {
    // The stable hooks.json always carries a timeout; "no timeout field" cannot be expressed per run. No lab, no budget.
    writeFileSync(resultFile, JSON.stringify(codexNoTimeoutResult(s, version), null, 2));
    console.log(`${app} ${s.id}: not exercised (stable lab hooks always set a timeout); result written, not launched (no model call)`);
    continue;
  }

  const labName = `${app}-${s.id.toLowerCase()}${values.rerun ? `-r${Date.now()}` : ''}`;
  const lab = makeLabRepo(DEFAULT_LAB_ROOT, runId, labName);
  const rawDir = safeLabDir(DEFAULT_LAB_ROOT, runId, labName, 'raw');
  const log = join(lab.root, 'hooks.log');
  const setup = s.setup ? s.setup(lab) : null;
  const plan = s.plan(basePlan(log));
  const saved: Saved = { version, launched: false, exitCode: null, signal: null, durationMs: 0, triggered: false, triggeredAt: null,
    transcriptGrowth: [], proxy: null, setup, initialHead: lab.initialHead, survivors: [] };

  if (setup && !setup.ok) {
    safeWriteFile(lab.root, join(rawDir, 'run.json'), JSON.stringify(saved));
    writeFileSync(resultFile, JSON.stringify(safeAnalyze(s, lab, labName, rawDir, saved), null, 2));
    console.log(`${app} ${s.id}: precondition failed, not launched (no model call)`);
    continue;
  }

  const planFile = app === 'codex' ? safeWriteFile(lab.root, join(lab.root, PLAN_FILE), JSON.stringify(labPlanFile(app, plan), null, 2)) : '';

  reserveRun(budgetFile, app, s.id, { maxRuns: Number(values['max-runs']),
    raiseTo: values['raise-budget'] ? Number(values['raise-budget']) : undefined });

  let proxy: FlakyProxy | null = null;
  let proxyPort: number | undefined;
  if (s.useProxy) {
    proxy = new FlakyProxy();
    proxyPort = await proxy.start();
  }
  // Allowlisted child environment (lab-policy.ts), never a copy of process.env.
  const env = envForLab(process.env, extraEnv(app, s, { codexHome, planFile }, proxyPort));

  const { cmd, args } = launchCommand(app, s, { dirs: lab, model: claudeModel(process.env),
    settings: app === 'claude' ? writeClaudeSettings(lab.root, rawDir, plan, lab) : '' });

  const when = s.trigger?.after === 'first-post'
    ? (rs: HookRecord[]) => rs.some((r) => r.event === 'PostToolUse')
    : () => existsSync(join(lab.repo, 'slow.started'));
  const res = await runApp({
    cmd, args: [...args], cwd: lab.repo, env, timeoutMs: s.timeoutMs, log,
    trigger: s.trigger ? { when, action: s.trigger.action === 'trip-proxy' ? 'callback' : s.trigger.action, callback: () => proxy?.trip() } : undefined,
  });
  await proxy?.stop();

  safeWriteFile(lab.root, join(rawDir, 'stdout.txt'), res.stdout);
  safeWriteFile(lab.root, join(rawDir, 'stderr.txt'), res.stderr);
  const done: Saved = { ...saved, launched: true, exitCode: res.exitCode, signal: res.signal, durationMs: res.durationMs,
    triggered: res.triggered, triggeredAt: res.triggeredAt, transcriptGrowth: res.transcriptGrowth,
    survivors: res.survivors, error: res.error,
    proxy: proxy ? { hostsAtTrip: proxy.hostsAtTrip, cutHosts: proxy.cutHosts, refusedHosts: proxy.refusedHosts } : null };
  safeWriteFile(lab.root, join(rawDir, 'run.json'), JSON.stringify(done));
  const result = safeAnalyze(s, lab, labName, rawDir, done);
  writeFileSync(resultFile, JSON.stringify(result, null, 2));
  if (result.analysisError) continue;
  console.log(`${app} ${s.id}: exit=${res.exitCode} signal=${res.signal} survivors=${res.survivors.length}${res.error ? ' error=yes' : ''} hooks=${readLog(log).records.length} check=${JSON.stringify(result.check).slice(0, 160)}`);
}
