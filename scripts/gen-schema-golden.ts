// scripts/gen-schema-golden.ts — writes packages/daemon/test/fixtures/schema-v<N>.sql = the schema after migrations
// 1..N (m3-interfaces v5 migration-append rule; M3's db.test.ts compares every golden). Usage:
//   node scripts/gen-schema-golden.ts <N>
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, schemaSql } from '../packages/daemon/src/db.ts';
import { MIGRATIONS } from '../packages/daemon/src/schema.ts';

const n = Number(process.argv[2]);
if (!Number.isSafeInteger(n) || !MIGRATIONS.some((m) => m.version === n)) { console.error('usage: gen-schema-golden.ts <existing migration version>'); process.exit(2); }
const db = openDb(join(mkdtempSync(join(tmpdir(), 'aih-golden-')), 'g.sqlite'), MIGRATIONS.filter((m) => m.version <= n));
const out = new URL(`../packages/daemon/test/fixtures/schema-v${n}.sql`, import.meta.url);
writeFileSync(out, schemaSql(db));
db.close();
console.log(`wrote packages/daemon/test/fixtures/schema-v${n}.sql`);
