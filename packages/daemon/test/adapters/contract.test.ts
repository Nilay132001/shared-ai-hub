// Task 4.1 — the adapter contract suite (m3-interfaces.md §2 + m4-records.md), run against every M4 adapter on its
// synthetic store. Each property is one test per app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AdapterError, toAdapterRecord } from '../../src/adapters/record.ts';
import type { AdapterRecord } from '../../src/adapter.ts';
import { APPS_UNDER_TEST, buildStore } from './stores.ts';

const SEED = 4100;
const M3_KINDS = new Set(['user', 'assistant', 'tool_use', 'tool_result', 'plan', 'meta', 'unknown']);

async function pageAll(a: { readRecords(id: string, from: number, limit: number): Promise<{ records: AdapterRecord[]; nextOffset: number }> }, id: string, limit: number) {
  const out: AdapterRecord[] = [];
  let from = 0;
  for (let i = 0; i < 10_000; i++) {
    const b = await a.readRecords(id, from, limit);
    if (b.records.length === 0) { assert.equal(b.nextOffset, from, 'empty batch keeps fromOffset'); return out; }
    assert.equal(b.nextOffset, b.records.at(-1)!.offset, 'nextOffset = offset of the last record');
    out.push(...b.records);
    from = b.nextOffset;
  }
  throw new Error('did not terminate');
}

for (const app of APPS_UNDER_TEST) {
  test(`${app}: offsets > 0 and strictly increasing; at is a number; kinds are M3 kinds`, async () => {
    const st = buildStore(app, SEED);
    const a = st.make();
    for (const s of st.sessions) {
      const recs = await pageAll(a, s.id, 1000);
      assert.equal(recs.length, s.kinds.length, `${s.name} count`);
      recs.forEach((r, i) => {
        assert.ok(r.offset > 0 && Number.isSafeInteger(r.offset));
        if (i > 0) assert.ok(r.offset > recs[i - 1].offset, `${s.name} monotonic`);
        assert.ok(typeof r.at === 'number' && Number.isFinite(r.at));
        assert.ok(M3_KINDS.has(r.kind));
        assert.ok(r.recordId.length > 0);
      });
      assert.equal(new Set(recs.map((r) => r.recordId)).size, recs.length, `${s.name} record ids unique`);
    }
  });

  test(`${app}: limit 1, 2 and "all" give the same records`, async () => {
    const st = buildStore(app, SEED);
    const a = st.make();
    for (const s of st.sessions) {
      const all = await pageAll(a, s.id, 1000);
      assert.deepEqual(await pageAll(a, s.id, 1), all, `${s.name} limit 1`);
      assert.deepEqual(await pageAll(a, s.id, 2), all, `${s.name} limit 2`);
      // A fresh adapter per page (as after a daemon restart) rebuilds the parser state by replaying the prefix.
      const fresh = { readRecords: (id: string, from: number, limit: number) => st.make().readRecords(id, from, limit) };
      assert.deepEqual(await pageAll(fresh, s.id, 1), all, `${s.name} limit 1, fresh adapter each page`);
    }
  });

  test(`${app}: readRecords is the projection of readItems; re-reading gives identical ids`, async () => {
    const st = buildStore(app, SEED);
    const a = st.make();
    for (const s of st.sessions) {
      const items = (await a.readItems(s.id, 0, 1000)).items;
      const recs = (await a.readRecords(s.id, 0, 1000)).records;
      assert.equal(items.length, recs.length);
      items.forEach((it, i) => {
        const proj = toAdapterRecord(it.record, recs[i].at);
        assert.deepEqual(proj, recs[i]);
        if (it.record.at !== null) assert.equal(recs[i].at, it.record.at, 'a recorded time is never replaced');
        assert.equal(it.record.app, app);
        assert.equal(it.record.sessionId, s.id);
        assert.ok(!('thinking' in it.record));
      });
      assert.deepEqual((await a.readItems(s.id, 0, 1000)).items.map((i) => i.record.id), items.map((i) => i.record.id));
    }
  });

  test(`${app}: limit <= 0 → empty batch; reading past the end → empty; appended record is read incrementally`, async () => {
    const st = buildStore(app, SEED);
    const a = st.make();
    const s = st.sessions.find((x) => x.rel !== null && x.name !== 'truncated-tail')!;
    assert.deepEqual(await a.readRecords(s.id, 0, 0), { records: [], nextOffset: 0 });
    const all = await pageAll(a, s.id, 1000);
    const end = all.at(-1)!.offset;
    assert.deepEqual(await a.readRecords(s.id, end, 10), { records: [], nextOffset: end });
    st.append(s.id, 'appended later with no hook');
    const more = await a.readRecords(s.id, end, 10);
    assert.equal(more.records.length, 1);
    assert.equal(more.records[0].kind, 'user');
    assert.ok(more.records[0].offset > end);
  });

  test(`${app}: unknown / invalid session ids → AdapterError session-missing; never-ingest → unlisted and access-denied`, async () => {
    const st = buildStore(app, SEED);
    const blocked = st.sessions[0].id;
    const a = st.make({ neverIngest: (ap, id) => ap === app && id === blocked });
    for (const bad of ['no-such-session', '../etc', 'a/b', '']) {
      await assert.rejects(a.readRecords(bad, 0, 10), (e: unknown) => e instanceof AdapterError && e.code === 'session-missing', bad);
    }
    assert.ok(!(await a.listSessions(0)).some((x) => x.sessionId === blocked));
    await assert.rejects(a.sessionMeta(blocked), (e: unknown) => e instanceof AdapterError && e.code === 'access-denied' && e.reason === 'never-ingest');
    await assert.rejects(a.readRecords(blocked, 0, 10), (e: unknown) => e instanceof AdapterError && e.reason === 'never-ingest');
  });

  test(`${app}: listSessions(since) filters by activity; formatFingerprint is stable`, async () => {
    const st = buildStore(app, SEED);
    const a = st.make();
    const list = await a.listSessions(0);
    assert.equal(list.length, st.sessions.length);
    const maxAt = Math.max(...list.map((s) => s.updatedAt));
    assert.deepEqual((await a.listSessions(maxAt + 1)).length, 0);
    const fp = await a.formatFingerprint();
    assert.match(fp, /^[a-z-]+\/v1:[0-9a-f]{64}$/);
    assert.equal(await st.make().formatFingerprint(), fp);
  });

  test(`${app}: SessionMeta carries the M3 fields plus the M4 extension`, async () => {
    const st = buildStore(app, SEED);
    const a = st.make();
    const m = await a.sessionMeta(st.sessions[0].id);
    for (const k of ['app', 'sessionId', 'cwd', 'transcriptPath', 'startedAt', 'endedAt', 'v', 'storeRoot', 'storeKind', 'files', 'access']) assert.ok(k in m, k);
    assert.equal(m.app, app);
    assert.equal(m.storeKind, 'synthetic');
  });
}
