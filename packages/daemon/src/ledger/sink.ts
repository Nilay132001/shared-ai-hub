// packages/daemon/src/ledger/sink.ts — M8's `ContentSink` (`m8-ledger`, m5-policy §9, contract m8-ledger.md §2a), kept in
// its own small module so `security/sinks.ts` (imported by aihubd and the CLI) pulls in only the ledger store.
// Both hooks run inside M5's write transaction (applyTaint / purgeContent / enforceGate / ingestSessionContent), before
// M5's secure_delete / VACUUM / checkpoint tail. A database without the ledger tables (older schema) holds no ledger
// text, so it returns 0 there instead of failing M5's purge.
import type { DatabaseSync } from 'node:sqlite';
import type { App } from '../../../core/src/types.ts';
import type { ContentSink } from '../security/store.ts';
import { ledgerPurgeText, ledgerRetroTaint } from './store.ts';

const hasLedger = (db: DatabaseSync) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'item_text'").get() !== undefined;

export const ledgerSink: ContentSink = Object.freeze({
  name: 'm8-ledger',
  retroTaint: (db: DatabaseSync, app: App, sessionId: string, st: { fromAt: number | null }, now: number) =>
    hasLedger(db) ? ledgerRetroTaint(db, app, sessionId, st.fromAt, now) : 0,
  purge: (db: DatabaseSync, scope: 'all' | { app: App; sessionId: string }, now: number) =>
    hasLedger(db) ? ledgerPurgeText(db, scope, now) : 0,
});
