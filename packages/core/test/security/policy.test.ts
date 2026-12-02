// packages/core/test/security/policy.test.ts — Task 5.1: decideAccess (spec §7.1 step 1, §7.2; m5-policy.md §1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProjectsToml } from '../../src/config.ts';
import type { AccessRequest, ContentKind } from '../../src/security/policy.ts';
import { decideAccess, policyView } from '../../src/security/policy.ts';
import type { NeverIngestList } from '../../src/security/never-ingest.ts';
import type { ReleaseLookup, ReleaseV1 } from '../../src/security/release.ts';
import type { GateState } from '../../src/security/gate-types.ts';
import { LAB, OPEN, SECRET, SHARE, view } from './helpers.ts';

// the real list (never-ingest.ts) matches ASCII case-insensitively; this stub does the same
const NEVER: NeverIngestList = { has: (app, id) => app === 'codex' && id.toLowerCase() === 'listed-1', hasImportSource: () => false, size: 1, sha256: '0'.repeat(64) };
const CLOSED: GateState = { state: 'closed', why: 'no-gate' };
const NO_RELEASES: ReleaseLookup = { active: () => null };
const OPEN_GATE = { state: 'open', file: { apps: ['claude', 'codex', 'cursor'] } } as unknown as GateState;

function req(over: { caller?: Partial<AccessRequest['caller']>; subject?: Partial<AccessRequest['subject']> } = {}): AccessRequest {
  return {
    caller: { app: 'claude', proven: true, surface: 'mcp', projectRoot: LAB, sessionId: 'c-1', ...over.caller },
    subject: { app: 'codex', sessionId: 's-1', projectRoot: LAB, kind: 'prompt', store: 'synthetic', tainted: false, drift: false, importedFrom: null, ...over.subject },
  };
}
const decide = (r: AccessRequest, rel: ReleaseLookup = NO_RELEASES, gate: GateState = CLOSED, never: NeverIngestList | null = NEVER) =>
  decideAccess(r, view(), never, gate, rel);

test('internal project, same project, allowed provider: content, always redacted', () => {
  assert.deepEqual(decide(req()), { allow: 'content', mustRedact: true, releaseId: null, reason: 'internal-project' });
  assert.deepEqual(decide(req({ caller: { projectRoot: OPEN }, subject: { projectRoot: OPEN } })),
    { allow: 'content', mustRedact: true, releaseId: null, reason: 'open-project' });
});

test('restricted by default: an unknown project gives metadata only, and so does a declared restricted one', () => {
  const unknown = '/Users/fake/dev/never-registered';
  assert.deepEqual(decide(req({ caller: { app: 'user', surface: 'cli', projectRoot: unknown }, subject: { projectRoot: unknown } })),
    { allow: 'metadata-only', reason: 'cross-project-metadata-only' }, 'an unknown project is never the same project: a user gets metadata only');
  assert.deepEqual(decide(req({ caller: { projectRoot: SECRET }, subject: { projectRoot: SECRET } })),
    { allow: 'metadata-only', reason: 'restricted-project' });
  // a malformed projects.toml makes every project restricted (M1 rule)
  const broken = policyView(parseProjectsToml('[projects."relative"]\naccess = "open"\n'));
  assert.equal(broken.project(LAB).access, 'restricted');
});

test('cross-project reads are denied (content and metadata) unless the caller project allows them', () => {
  assert.deepEqual(decide(req({ caller: { projectRoot: OPEN } })), { allow: 'none', reason: 'cross-project-read-off' });
  assert.deepEqual(decide(req({ caller: { projectRoot: OPEN }, subject: { kind: 'metadata' } })), { allow: 'none', reason: 'cross-project-read-off' });
  assert.equal(decide(req({ caller: { projectRoot: SHARE } })).allow, 'content');   // share-repo has cross_project_reads
  // a subdirectory of the project is the same project (longest prefix)
  assert.equal(decide(req({ caller: { projectRoot: `${LAB}/packages/x` } })).allow, 'content');
});

test('thinking never; never-ingest never; real store with the gate closed never', () => {
  for (const g of [CLOSED, OPEN_GATE]) assert.deepEqual(decide(req({ subject: { kind: 'thinking' } }), NO_RELEASES, g), { allow: 'none', reason: 'thinking-never' });
  assert.deepEqual(decide(req({ subject: { sessionId: 'LISTED-1' } })), { allow: 'none', reason: 'never-ingest' }, 'case-insensitive');
  assert.deepEqual(decide(req({ subject: { store: 'real' } })), { allow: 'none', reason: 'gate-closed' });
  assert.deepEqual(decide(req({ subject: { store: 'lab' } }), NO_RELEASES, CLOSED, null), { allow: 'none', reason: 'never-ingest' },
    'a missing/invalid never-ingest list blocks every non-synthetic store, lab sessions included');
  assert.equal(decide(req({ subject: { store: 'real' } }), NO_RELEASES, OPEN_GATE).allow, 'content');
  for (const g of [{ state: 'closed', why: 'closed-by-user' }, { state: 'invalid', reason: 'unparseable' }] as GateState[]) {
    assert.deepEqual(decide(req({ subject: { store: 'real' } }), NO_RELEASES, g), { allow: 'none', reason: 'gate-closed' });
  }
});

test('taint, drift, providers and tool output on packets', () => {
  assert.deepEqual(decide(req({ subject: { tainted: true } })), { allow: 'metadata-only', reason: 'tainted-session' });
  assert.deepEqual(decide(req({ subject: { drift: true } })), { allow: 'metadata-only', reason: 'drift' });
  assert.deepEqual(decide(req({ caller: { app: 'cursor' } })), { allow: 'metadata-only', reason: 'provider-not-allowed' });
  assert.equal(decide(req({ caller: { app: 'user', surface: 'cli' } })).allow, 'content', 'a proven user is not a provider');
  for (const surface of ['packet', 'briefing'] as const) {
    assert.deepEqual(decide(req({ caller: { surface }, subject: { kind: 'tool-output' } })), { allow: 'metadata-only', reason: 'tool-output-on-demand' });
  }
  assert.equal(decide(req({ subject: { kind: 'tool-output' } })).allow, 'content', 'on demand over MCP: redacted content');
  assert.deepEqual(decide(req({ subject: { kind: 'metadata', tainted: true, projectRoot: LAB } })), { allow: 'metadata-only', reason: 'metadata' });
});

test('a release lets restricted or tainted content flow to the released apps only; never past drift, gate or never-ingest', () => {
  const rel: ReleaseV1 = { v: 1, id: '01HZZZZZZZZZZZZZZZZZZZZZZZ', session: { app: 'codex', sessionId: 's-1' }, toApps: ['claude'],
    grantedAt: 1, grantedBy: 501, grantedVia: 'sudo' };
  const lookup: ReleaseLookup = { active: (app, id, to) => (app === 'codex' && id === 's-1' && to === 'claude' ? rel : null) };
  const tainted = req({ subject: { tainted: true } });
  assert.deepEqual(decide(tainted, lookup), { allow: 'content', mustRedact: true, releaseId: rel.id, reason: 'released' });
  const restricted = req({ caller: { projectRoot: SECRET }, subject: { projectRoot: SECRET } });
  assert.equal(decide(restricted, lookup).allow, 'content');
  assert.equal(decide(req({ caller: { app: 'codex' }, subject: { tainted: true } }), lookup).allow, 'metadata-only', 'codex was not released to');
  assert.equal(decide(req({ subject: { tainted: true, drift: true } }), lookup).allow, 'metadata-only');
  assert.equal(decide(req({ subject: { tainted: true, store: 'real' } }), lookup).allow, 'none');
});

test('every content kind other than thinking can only be content, metadata-only or none — never unredacted', () => {
  const kinds: ContentKind[] = ['metadata', 'prompt', 'reply', 'plan', 'command', 'tool-output', 'thinking', 'diff', 'file-content'];
  for (const kind of kinds) for (const tainted of [false, true]) for (const projectRoot of [LAB, SECRET, OPEN, null]) {
    const d = decide(req({ caller: { projectRoot }, subject: { kind, tainted, projectRoot } }));
    if (d.allow === 'content') assert.equal(d.mustRedact, true);
    if (tainted && d.allow === 'content') assert.fail(`tainted ${kind} in ${projectRoot} returned content without a release`);
    if (projectRoot === SECRET || projectRoot === null) assert.notEqual(d.allow, 'content', `${kind} in ${projectRoot}`);
  }
});

test('review I2: user counts only when proven on cli/app; across projects a user gets metadata, never content', () => {
  assert.deepEqual(decide(req({ caller: { app: 'user', surface: 'cli', projectRoot: OPEN } })),
    { allow: 'metadata-only', reason: 'cross-project-metadata-only' });
  assert.deepEqual(decide(req({ caller: { app: 'user', surface: 'cli', projectRoot: OPEN }, subject: { kind: 'metadata' } })),
    { allow: 'metadata-only', reason: 'metadata' });
  // unproven, or over MCP: treated as unknown-agent (what every app may see; cursor is not a LAB provider)
  assert.deepEqual(decide(req({ caller: { app: 'user', proven: false, surface: 'cli' } })), { allow: 'metadata-only', reason: 'provider-not-allowed' });
  assert.deepEqual(decide(req({ caller: { app: 'user', surface: 'mcp' } })), { allow: 'metadata-only', reason: 'provider-not-allowed' });
});

test('unknown-agent: the most restrictive decision over every app, with no releases (M10 v3 §1)', () => {
  assert.equal(decide(req({ caller: { app: 'unknown-agent', proven: false, projectRoot: OPEN }, subject: { projectRoot: OPEN } })).allow, 'content',
    'an open project shared with every app');
  assert.equal(decide(req({ caller: { app: 'unknown-agent', proven: false } })).allow, 'metadata-only', 'LAB excludes cursor');
  assert.equal(decide(req({ caller: { app: 'unknown-agent', proven: false, projectRoot: null }, subject: { projectRoot: OPEN } })).allow, 'none',
    'no caller project → cross-project → none');
  const rel: ReleaseLookup = { active: () => ({ v: 1, id: '01HZZZZZZZZZZZZZZZZZZZZZZZ', session: { app: 'codex', sessionId: 's-1' },
    toApps: ['claude', 'codex', 'cursor', 'user'], grantedAt: 1, grantedBy: 501, grantedVia: 'sudo' }) };
  assert.equal(decide(req({ caller: { app: 'unknown-agent', proven: false }, subject: { tainted: true } }), rel).allow, 'metadata-only',
    'releases never apply to an unproven caller');
});

test('review I5: an imported thread whose source is on the list is never-ingest; review I8: the gate is per app', () => {
  const list: NeverIngestList = { has: () => false, hasImportSource: (id) => id === 'p1-source', size: 1, sha256: '0'.repeat(64) };
  assert.deepEqual(decideAccess(req({ subject: { importedFrom: { app: 'claude', externalSessionId: 'p1-source' } } }), view(), list, CLOSED, NO_RELEASES),
    { allow: 'none', reason: 'never-ingest' });
  assert.equal(decideAccess(req({ subject: { importedFrom: { app: 'claude', externalSessionId: 'other' } } }), view(), list, CLOSED, NO_RELEASES).allow, 'content');
  const claudeOnly = { state: 'open', file: { apps: ['claude'] } } as unknown as GateState;
  assert.deepEqual(decide(req({ subject: { app: 'codex', store: 'real' } }), NO_RELEASES, claudeOnly), { allow: 'none', reason: 'gate-closed' });
  assert.equal(decide(req({ subject: { app: 'claude', store: 'real' } }), NO_RELEASES, claudeOnly).allow, 'content');
});

test('review Minor 5: project lookup is lexical (no filesystem access) and matches raw prefixes like the M2 reader', () => {
  const v = view();
  assert.equal(v.project(`${LAB}/../lab-repo/src`).root, LAB);
  assert.equal(v.project(`${LAB}-2`).known, false);
  assert.equal(v.project('relative/path').known, false);
});
