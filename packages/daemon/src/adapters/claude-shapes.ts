// packages/daemon/src/adapters/claude-shapes.ts — known Claude JSONL record shapes (store 'claude-jsonl'). Provenance per
// field (review Minor 3): record types and the fields the vendored Companion parser reads are 'vendored-parser'; every
// other allowed field is listed in `assumed` (not read by the vendored parser, not measured: M0 recorded hook payloads
// only). The key/type-only extraction over lab-cwd sessions (plan Task 4.8, separate go) replaces them. The synthetic
// generator builds records from these same shapes, so drift tests use mutated records (contract m4-records.md §5).
import type { KnownRecordType, KnownShapes } from './shape.ts';

const COMMON_PARSER = ['type:string', 'uuid:string', 'timestamp:string', 'cwd:string', 'gitBranch:string', 'isSidechain:boolean'];
const COMMON_ASSUMED = ['parentUuid:string', 'parentUuid:null', 'sessionId:string', 'version:string', 'userType:string'];
const COMMON = [...COMMON_PARSER, ...COMMON_ASSUMED];
const keypaths = (fields: string[]) => [...new Set(fields.map((f) => f.slice(0, f.lastIndexOf(':'))))];

// Claude's own silent record types (vendored parser KNOWN_SILENT): whole record open, carry no context.
const SILENT = ['attachment', 'custom-title', 'agent-name', 'last-prompt', 'file-history-snapshot', 'queue-operation', 'atis-latch',
  'tools-used', 'file-history-delta', 'bridge-session', 'pr-link', 'relocated', 'cost-state', 'mode', 'isolation-latch', 'worktree-state'];

const types: KnownRecordType[] = [
  {
    type: 'user', provenance: 'vendored-parser',
    fields: [...COMMON, 'isMeta:boolean', 'message:object', 'message.role:string', 'message.content:string', 'message.content:array',
      'message.content[]:object', 'message.content[].type:string', 'message.content[].text:string',
      'message.content[].tool_use_id:string', 'message.content[].content:string', 'message.content[].content:array',
      'message.content[].is_error:boolean', 'toolUseResult:object', 'toolUseResult:string'],
    required: ['type', 'message', 'message.content'],
    open: ['message.content[].content[]', 'toolUseResult.'],
    assumed: [...keypaths(COMMON_ASSUMED), 'message.role'],
  },
  {
    type: 'assistant', provenance: 'vendored-parser',
    fields: [...COMMON, 'requestId:string', 'message:object', 'message.id:string', 'message.role:string', 'message.model:string',
      'message.type:string', 'message.stop_reason:string', 'message.stop_reason:null', 'message.content:array', 'message.content:string',
      'message.content[]:object', 'message.content[].type:string', 'message.content[].text:string',
      'message.content[].thinking:string', 'message.content[].signature:string', 'message.content[].data:string',
      'message.content[].id:string', 'message.content[].name:string', 'message.content[].input:object', 'message.usage:object'],
    required: ['type', 'message', 'message.content'],
    open: ['message.content[].input.', 'message.usage.'],
    assumed: [...keypaths(COMMON_ASSUMED), 'requestId', 'message.id', 'message.role', 'message.model', 'message.type', 'message.stop_reason',
      'message.content[].signature', 'message.content[].data', 'message.usage'],
  },
  { type: 'summary', provenance: 'vendored-parser', fields: ['type:string', 'summary:string', 'leafUuid:string'], required: ['type'], open: [], assumed: ['summary', 'leafUuid'] },
  { type: 'system', provenance: 'vendored-parser', fields: [...COMMON, 'subtype:string', 'content:string', 'level:string', 'isMeta:boolean'], required: ['type'], open: [],
    assumed: [...keypaths(COMMON_ASSUMED), 'subtype', 'content', 'level', 'isMeta'] },
  ...SILENT.map((t): KnownRecordType => ({ type: t, provenance: 'vendored-parser', fields: ['type:string'], required: ['type'], open: [''] })),
];

export const CLAUDE_SHAPES: KnownShapes = Object.freeze({ v: 1, store: 'claude-jsonl', version: 1, types }) as KnownShapes;
