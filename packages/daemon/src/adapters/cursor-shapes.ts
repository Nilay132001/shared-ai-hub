// packages/daemon/src/adapters/cursor-shapes.ts — known Cursor agent-transcript shapes (store 'cursor-agent-transcript').
// ALL 'assumed': the Cursor M0 smoke saw hook payloads only (no transcript record). Record type = `role`. No timestamps
// and no tool results (spec §3). Tab edits and checkpoints are BLOCKED (Cursor M0 phases not run): no shapes here.
import type { KnownRecordType, KnownShapes } from './shape.ts';

const msg = (role: string): KnownRecordType => ({
  type: role, provenance: 'assumed',
  fields: ['role:string', 'message:object', 'message.content:string', 'message.content:array', 'message.content[]:object',
    'message.content[].type:string', 'message.content[].text:string', 'message.content[].name:string', 'message.content[].id:string',
    'message.content[].input:object'],
  required: ['role', 'message'],
  open: ['message.content[].input.'],
});

export const CURSOR_SHAPES: KnownShapes = Object.freeze({ v: 1, store: 'cursor-agent-transcript', version: 1, types: [msg('user'), msg('assistant')] }) as KnownShapes;

/** Assumed tool names. */
export const CURSOR_SHELL_TOOLS = new Set(['Shell', 'run_terminal_cmd']);
export const CURSOR_EDIT_TOOLS = new Set(['Write', 'StrReplace', 'Edit', 'MultiEdit', 'search_replace', 'edit_file', 'Delete']);
/** Assumed terminal file format: `$ <command>` lines, then output, then `exit code: <n>`. */
export const TERMINAL_CMD_RE = /^\$ (.+)$/;
export const TERMINAL_EXIT_RE = /^exit code: (-?\d+)$/i;
