// packages/core/test/security/audit.test.ts — Task 5.5: append-only CRC-framed audit log; ids/kinds/counts only; content
// is handed back only after its audit record is on disk (fail closed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ulid } from '../../src/ids.ts';
import type { AuditRecordV1 } from '../../src/security/audit.ts';
import { appendAudit, auditMatches, readAudit, respondWithContent, validateAuditRecord } from '../../src/security/audit.ts';
import { tmp } from './helpers.ts';

const AT = Date.UTC(2026, 10, 13, 12, 0, 0);
function record(over: Partial<AuditRecordV1> = {}): AuditRecordV1 {
  return { v: 1, id: ulid(AT), at: AT, kind: 'content-response', caller: { surface: 'mcp', app: 'claude', sessionId: 'c-1' },
    operation: 'get_session', items: [{ app: 'codex', sessionId: 's-1', recordId: 'rec-1', kind: 'prompt', decision: 'content', releaseId: null, redactions: 2 }],
    bytes: 120, note: null, ...over };
}

test('append + read back; one file per UTC month; 0600; CRC framed', () => {
  const dir = tmp('audit');
  assert.ok(appendAudit(dir, record()).ok);
  assert.ok(appendAudit(dir, record({ id: ulid(AT + 40 * 86400000), at: AT + 40 * 86400000 })).ok);
  assert.deepEqual(readdirSync(dir).sort(), ['audit-2026-11.ndjson', 'audit-2026-12.ndjson']);
  const f = join(dir, 'audit-2026-11.ndjson');
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.match(readFileSync(f, 'utf8'), /^\{.*\}\t[0-9a-f]{8}\n$/);
  const r = readAudit(dir);
  assert.equal(r.records.length, 2);
  assert.equal(r.corrupt, 0);
});

test('corrupt and invalid lines are counted, never parsed; good lines still read', () => {
  const dir = tmp('audit-corrupt');
  appendAudit(dir, record());
  const f = join(dir, 'audit-2026-11.ndjson');
  appendFileSync(f, '{"v":1,"half-written\n');
  appendFileSync(f, '{"v":1}\t00000000\n');
  appendAudit(dir, record({ id: ulid(AT) }));
  const r = readAudit(dir);
  assert.equal(r.records.length, 2);
  assert.equal(r.corrupt, 2);
});

test('validation keeps content out: no free text anywhere in a record', () => {
  const bad: Array<Partial<AuditRecordV1> | Record<string, unknown>> = [
    { operation: 'get session with text' }, { note: 'user said: hello' }, { id: 'not-a-ulid' },
    { caller: { surface: 'mcp', app: 'claude', sessionId: 'has spaces and words' } },
    { items: [{ app: 'codex', sessionId: 's-1', recordId: 'rec 1 with text', kind: 'prompt', decision: 'content', releaseId: null, redactions: 0 }] },
    { items: [{ app: 'codex', sessionId: 's-1', recordId: null, kind: 'prompt', decision: 'content', releaseId: null, redactions: 0, text: 'leak' }] },
    { kind: 'something-else' as AuditRecordV1['kind'] }, { bytes: -1 },
  ];
  for (const b of bad) assert.equal(validateAuditRecord({ ...record(), ...b }).ok, false, JSON.stringify(b));
  assert.equal(validateAuditRecord({ ...record(), content: 'x' }).ok, false, 'unknown key');
  assert.equal(appendAudit(tmp('audit-bad'), record({ note: 'free text' })).ok, false);
});

test('respondWithContent: items and bytes come from the returned parts; audit first; a failed audit drops the content', () => {
  const dir = tmp('audit-respond');
  const base = (() => { const { items: _i, bytes: _b, ...rest } = record(); return rest; })();
  const item = record().items[0];
  const parts = [{ item, text: 'redacted content' }, { item: { ...item, recordId: 'rec-2' }, text: 'more ü' }];
  const r = respondWithContent(dir, base, parts);
  assert.deepEqual(r, { ok: true, value: ['redacted content', 'more ü'] });
  const a = readAudit(dir).records;
  assert.equal(a.length, 1);
  assert.equal(a[0].items.length, 2);
  assert.equal(a[0].bytes, Buffer.byteLength('redacted content') + Buffer.byteLength('more ü'));
  assert.ok(auditMatches(a[0], r.ok ? r.value : []));
  assert.equal(auditMatches(a[0], ['redacted content']), false, 'a response with other content does not match its record');

  // review I9: empty parts, or a part that is not a content decision, is refused (no unaccounted content)
  assert.equal((respondWithContent(dir, base, []) as { error: string }).error, 'invalid');
  assert.equal((respondWithContent(dir, base, [{ item: { ...item, decision: 'metadata-only' }, text: 'x' }]) as { error: string }).error, 'invalid');

  const blocked = join(tmp('audit-blocked'), 'audit');
  writeFileSync(blocked, 'a file where the audit dir should be');
  const f = respondWithContent(blocked, base, parts);
  assert.deepEqual(f.ok ? 'leaked' : f.error, 'audit-failed');
  const ro = join(tmp('audit-ro'), 'audit');
  mkdirSync(ro, { mode: 0o500 });
  assert.equal(respondWithContent(ro, base, parts).ok, false);
});

test('M10-Q5: unknown-agent is a caller value of its own', () => {
  assert.ok(validateAuditRecord(record({ caller: { surface: 'mcp', app: 'unknown-agent', sessionId: null } })).ok);
});
