// packages/daemon/test/adapters/stores.ts — builds one synthetic store per app and the matching adapter, for the
// contract suite and the cross-app tests (4.1, 4.5–4.7).
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { materializeText } from '../../../fixtures/src/secrets.ts';
import { makeTempRoot } from '../../../fixtures/src/tree.ts';
import type { App } from '../../../core/src/types.ts';
import type { AdapterOptions, BaseAdapter } from '../../src/adapters/base.ts';
import { ClaudeAdapter } from '../../src/adapters/claude.ts';
import { CodexAdapter } from '../../src/adapters/codex.ts';
import { CursorAdapter } from '../../src/adapters/cursor.ts';
import { claudeScenarios, writeClaudeStore } from './gen/claude-gen.ts';
import { codexScenarios, writeCodexStore } from './gen/codex-gen.ts';
import { cursorScenarios, writeCursorStore } from './gen/cursor-gen.ts';

export interface BuiltStore {
  app: App;
  root: string;
  seed: number;
  sessions: { name: string; id: string; rel: string | null; kinds: string[] }[];
  make(o?: Partial<AdapterOptions>): BaseAdapter;
  /** Append one well-formed record line to a session's transcript (a session written with no hooks). */
  append(id: string, text: string): void;
}

export function buildStore(app: App, seed: number): BuiltStore {
  const root = makeTempRoot(`st-${app}`);
  let sessions: BuiltStore['sessions'];
  let line: (text: string) => Record<string, unknown>;
  if (app === 'claude') {
    const scs = claudeScenarios(seed);
    writeClaudeStore(root, scs, seed);
    sessions = scs.map((s) => ({ name: s.name, id: s.session.sessionId, rel: s.session.rel(), kinds: s.expect.kinds }));
    line = (text) => ({ type: 'user', uuid: `u-${text.length}-${Date.now()}`, timestamp: new Date().toISOString(), cwd: '/Users/fake/dev/lab-repo', message: { role: 'user', content: text } });
  } else if (app === 'codex') {
    const scs = codexScenarios(seed);
    writeCodexStore(root, scs, seed);
    sessions = scs.map((s) => ({ name: s.name, id: s.session.id, rel: s.rollout === 'yes' ? s.session.rel() : null, kinds: s.expect.kinds }));
    line = (text) => ({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  } else {
    const scs = cursorScenarios(seed);
    writeCursorStore(root, scs, seed);
    sessions = scs.map((s) => ({ name: s.name, id: s.session.id, rel: s.session.rel(), kinds: s.expect.kinds }));
    line = (text) => ({ role: 'user', message: { content: [{ type: 'text', text }] } });
  }
  const Ctor = app === 'claude' ? ClaudeAdapter : app === 'codex' ? CodexAdapter : CursorAdapter;
  return {
    app, root, seed, sessions,
    make: (o = {}) => new Ctor({ storeRoot: root, ...o }),
    append(id, text) {
      const s = sessions.find((x) => x.id === id);
      if (!s?.rel) throw new Error('no transcript for ' + id);
      appendFileSync(join(root, s.rel), materializeText(JSON.stringify(line(text)) + '\n', { seed }));
    },
  };
}

export const APPS_UNDER_TEST: App[] = ['claude', 'codex', 'cursor'];
