// packages/core/test/security/command-scan.test.ts — Task 5.2 detection: production tools through wrappers, separators,
// substitutions and nested shells; secret-file arguments; the Codex text form. Data only: nothing here is executed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SECRET_PATTERNS } from '../../src/pathclass.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extractTextFormCalls, scanCommand, scanTextFormCall } from '../../src/security/command-scan.ts';
import { DEFAULT_PRODUCTION_TOOLS } from '../../src/security/policy.ts';

const rules = { productionTools: DEFAULT_PRODUCTION_TOOLS, secretPatterns: DEFAULT_SECRET_PATTERNS };
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const nest = (inner: string, n: number) => { let c = inner; for (let i = 0; i < n; i++) c = `sh -c ${q(c)}`; return c; };
const tools = (c: string) => scanCommand(c, rules).productionTools;
const secrets = (c: string) => scanCommand(c, rules).secretPatterns;

test('production tools are found directly and through every wrapper and separator', () => {
  const cases: Array<[string, string[]]> = [
    ['rds-connect fake-prod-0 -c "select 1"', ['rds-connect']],
    ['/usr/local/bin/psql -h db.fake-stage.example.invalid', ['psql']],
    ['sudo -u deploy aws logs tail fake-group', ['aws']],
    ['env AWS_PROFILE=fake-prod-0 FOO=1 chamber read fake key', ['chamber']],
    ['FOO=1 BAR=2 cw-logs fake-stage', ['cw-logs']],
    ['timeout 30 nice -n 5 nohup time cp-read fake-prod-1 status', ['cp-read']],
    ['git status && psql -c "select 1" ; echo done', ['psql']],
    ['ls | xargs -I {} aws s3 ls {}', ['aws']],
    ['echo $(rds-connect fake-stage -c "select 1")', ['rds-connect']],
    ['echo "result: `cw-logs fake-stage`"', ['cw-logs']],
    ["bash -lc 'cd /tmp && rds-connect fake-prod-0 -c \"select 1\"'", ['rds-connect']],
    ['sh -c "sudo psql -c 1"', ['psql']],
    ['zsh -c "sh -c \\"aws sts get-caller-identity\\""', ['aws']],
    ['(cd x; aws s3 ls) & psql', ['aws', 'psql']],
    ['AWS ec2 describe-instances', ['aws']],
    ['command -p aws --version', ['aws']],
  ];
  for (const [cmd, want] of cases) assert.deepEqual(tools(cmd), want, cmd);
});

test('mentions are not runs: arguments, strings and lookalike names do not taint', () => {
  for (const cmd of ['echo aws', 'grep -r rds-connect docs/', 'cat notes-about-psql.md', 'git commit -m "use aws later"',
    'awsume fake', 'lab-rds-connect fake-stage', 'man psql', 'which chamber', 'npm run aws-docs']) {
    assert.deepEqual(tools(cmd), [], cmd);
  }
});

test('known limit (best effort, expected-miss): a tool reached through an interpreter or a script is not seen', () => {
  assert.deepEqual(tools('python3 -c "import os; os.system(\'aws s3 ls\')"'), []);
  assert.deepEqual(tools('./scripts/deploy.sh'), []);
});

test('secret files named anywhere in a command are found by pattern (never by content)', () => {
  assert.deepEqual(secrets('cat .env'), ['.env*']);
  assert.deepEqual(secrets('source ./config/.env.production && npm start'), ['.env*']);
  assert.deepEqual(secrets('docker run --env-file=.env.local app'), ['.env*']);
  assert.deepEqual(secrets('head -5 ~/.ssh/id_ed25519'), ['id_ed25519*']);
  assert.deepEqual(secrets('openssl x509 -in certs/server.pem -noout'), ['*.pem']);
  assert.deepEqual(secrets('node app.js < .env'), ['.env*']);
  assert.deepEqual(secrets('cat ~/.kube/config'), ['**/.kube/config']);
  assert.deepEqual(secrets('cat README.md src/env.ts'), []);
  assert.deepEqual(secrets('curl https://example.invalid/.env'), [], 'a URL is not a local file');
  assert.deepEqual(secrets('cat file:///Users/fake/dev/lab-repo/.env'), ['.env*'], 'a file: URL is a local file (round-1 Minor 4)');
  assert.deepEqual(secrets('open file://localhost/Users/fake/k%2Epem'), ['*.pem']);
});

test('text form: every [external_agent_tool_call: …] body is extracted, brackets and JSON strings respected', () => {
  const text = [
    'Imported from Claude.',
    '[external_agent_tool_call: Bash {"command":"rds-connect fake-prod-0 -c \\"select [1]\\""}]',
    'then',
    '[external_agent_tool_call: Read {"file_path":"/Users/fake/dev/lab-repo/.env"}] and',
    '[external_agent_tool_call: Bash {"command":"ls"}]',
  ].join('\n');
  const bodies = extractTextFormCalls(text);
  assert.equal(bodies.length, 3);
  assert.deepEqual(scanTextFormCall(bodies[0], rules).productionTools, ['rds-connect']);
  assert.deepEqual(scanTextFormCall(bodies[1], rules).secretPatterns, ['.env*']);
  assert.deepEqual(scanTextFormCall(bodies[2], rules), { productionTools: [], secretPatterns: [] });
  assert.deepEqual(extractTextFormCalls('no calls here'), []);
  assert.equal(extractTextFormCalls('[external_agent_tool_call: Bash {"command":"aws s3 ls"').length, 1, 'unterminated: rest of text');
});

test('limits fail closed: too deep or too long reports tool unknown (it taints)', () => {
  assert.deepEqual(tools(nest('ls', 12)), ['unknown']);
  assert.deepEqual(tools(nest(`${DEFAULT_PRODUCTION_TOOLS[4]} s3 ls`, 4)), [DEFAULT_PRODUCTION_TOOLS[4]], 'nested within the limit');
  assert.deepEqual(tools('a'.repeat(200000) + ' | aws'), ['aws'], 'long but under the limit: scanned');
  assert.deepEqual(tools('x'.repeat(1 << 21)), ['unknown']);
});

test('review I3: keywords, eval, find -exec, container/remote exec, pipes and here-strings into shells, runners', () => {
  const T = (n: number) => DEFAULT_PRODUCTION_TOOLS[n % DEFAULT_PRODUCTION_TOOLS.length];   // built at run time
  const cases: Array<[string, string]> = [
    [`if true; then ${T(0)} fake-stage -c 1; fi`, T(0)],
    [`for i in 1 2; do ${T(1)} fake-stage; done`, T(1)],
    [`while true; do ${T(3)} -c 1; break; done`, T(3)],
    [`case x in x) ${T(4)} s3 ls ;; esac`, T(4)],
    [`eval "${T(5)} read fake key"`, T(5)],
    [`bash -o pipefail -c "${T(0)} fake-stage -c 1"`, T(0)],
    [`find . -name x -exec ${T(3)} -f {} \\;`, T(3)],
    [`find . -execdir ${T(4)} s3 cp {} x +`, T(4)],
    [`watch -n 5 "${T(1)} fake-stage"`, T(1)],
    [`echo "${T(4)} s3 ls" | sh`, T(4)],
    [`bash <<< "${T(3)} -c 1"`, T(3)],
    [`script -q /dev/null ${T(0)} fake-stage -c 1`, T(0)],
    [`/usr/bin/env -S "${T(5)} read fake key"`, T(5)],
    [`"$(which ${T(3)})" -c 1`, T(3)],
    [`docker exec -it db ${T(3)} -U x`, T(3)],
    [`docker compose exec -T db ${T(3)} -c 1`, T(3)],
    [`kubectl exec -it pod-0 -- ${T(3)} -c 1`, T(3)],
    [`ssh -i key.pem -p 22 bastion.fake-stage.example.invalid ${T(3)} -c 1`, T(3)],
    [`npx -y ${T(4)} s3 ls`, T(4)],
    [`pnpm dlx ${T(4)} s3 ls`, T(4)],
  ];
  for (const [cmd, want] of cases) assert.ok(tools(cmd).includes(want), `${cmd} → ${JSON.stringify(tools(cmd))}`);
});

test('review Minor 10: a Codex argv array is joined with shell quoting and scanned', () => {
  assert.deepEqual(tools(JSON.stringify([DEFAULT_PRODUCTION_TOOLS[3], '-c', 'select 1'])), [DEFAULT_PRODUCTION_TOOLS[3]]);
  assert.deepEqual(tools(JSON.stringify(['bash', '-lc', `${DEFAULT_PRODUCTION_TOOLS[4]} s3 ls`])), [DEFAULT_PRODUCTION_TOOLS[4]]);
  assert.deepEqual(scanTextFormCall(`shell ${JSON.stringify({ command: [DEFAULT_PRODUCTION_TOOLS[0], 'x'] })}`, rules).productionTools,
    [DEFAULT_PRODUCTION_TOOLS[0]]);
});

test('one corpus, two scanners: every production-tool case in M2\'s guard corpus is found by M5 (M2 decision 4)', () => {
  const corpus = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../testdata/guard-corpus.json', import.meta.url)), 'utf8')) as
    { commands: { id: string; command: string; flags?: string[]; expectedMiss?: boolean }[] };
  let checked = 0;
  let extra = 0;
  for (const c of corpus.commands) {
    const want = (c.flags ?? []).filter((f) => f.startsWith('production-tool:')).map((f) => f.slice('production-tool:'.length));
    const got = tools(c.command);
    if (c.expectedMiss) continue;
    for (const w of want) { assert.ok(got.includes(w), `${c.id}: M2 flags ${w}, M5 found ${JSON.stringify(got)}`); checked++; }
    if (want.length === 0 && got.length > 0) extra++;
  }
  assert.ok(checked >= 9, `checked ${checked}`);
  assert.ok(extra <= 20, `M5 is more conservative than M2 on ${extra} case(s); each is an over-taint, never an under-taint`);
});
