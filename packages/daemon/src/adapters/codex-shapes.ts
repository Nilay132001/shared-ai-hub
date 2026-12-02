// packages/daemon/src/adapters/codex-shapes.ts — known Codex rollout record shapes (store 'codex-rollout') and the
// assumed `threads` columns. EVERYTHING here is 'assumed': M0 measured Codex hook payloads only, never a rollout or the
// state DB. The key/type-only extraction over lab-cwd sessions (plan Task 4.8, separate go) replaces these. Record
// type = `<type>/<payload.type>` (e.g. `response_item/message`), or `<type>` when the payload has no type.
import type { KnownRecordType, KnownShapes } from './shape.ts';

const t = (type: string, fields: string[], required: string[] = [], open: string[] = []): KnownRecordType =>
  ({ type, provenance: 'assumed', fields: ['timestamp:string', 'type:string', 'payload:object', ...fields], required: ['type', 'payload', ...required], open });

const types: KnownRecordType[] = [
  t('session_meta', ['payload.id:string', 'payload.timestamp:string', 'payload.cwd:string', 'payload.originator:string',
    'payload.cli_version:string', 'payload.instructions:string', 'payload.instructions:null', 'payload.git:object',
    'payload.git.branch:string', 'payload.git.commit_hash:string', 'payload.git.repository_url:string'], ['payload.id']),
  t('turn_context', ['payload.cwd:string', 'payload.model:string', 'payload.approval_policy:string', 'payload.sandbox_policy:object',
    'payload.effort:string'], [], ['payload.sandbox_policy.']),
  t('response_item/message', ['payload.type:string', 'payload.role:string', 'payload.content:array', 'payload.content[]:object',
    'payload.content[].type:string', 'payload.content[].text:string', 'payload.id:string'], ['payload.role', 'payload.content']),
  t('response_item/reasoning', ['payload.type:string', 'payload.id:string', 'payload.summary:array', 'payload.encrypted_content:string',
    'payload.content:array', 'payload.content:null'], [], ['payload.summary[]', 'payload.content[]']),
  t('response_item/function_call', ['payload.type:string', 'payload.name:string', 'payload.arguments:string', 'payload.call_id:string',
    'payload.id:string'], ['payload.name', 'payload.call_id']),
  t('response_item/function_call_output', ['payload.type:string', 'payload.call_id:string', 'payload.output:string'], ['payload.call_id']),
  t('event_msg/user_message', ['payload.type:string', 'payload.message:string', 'payload.kind:string'], []),
  t('event_msg/agent_message', ['payload.type:string', 'payload.message:string'], []),
  t('event_msg/agent_reasoning', ['payload.type:string', 'payload.text:string'], []),
  t('event_msg/token_count', ['payload.type:string', 'payload.info:object', 'payload.info:null'], [], ['payload.info.']),
  t('event_msg/task_started', ['payload.type:string', 'payload.turn_id:string'], []),
  t('event_msg/task_complete', ['payload.type:string', 'payload.turn_id:string', 'payload.last_agent_message:string', 'payload.last_agent_message:null'], []),
  t('event_msg/error', ['payload.type:string', 'payload.message:string'], []),
  t('event_msg/turn_aborted', ['payload.type:string', 'payload.reason:string'], []),
];

export const CODEX_SHAPES: KnownShapes = Object.freeze({ v: 1, store: 'codex-rollout', version: 1, types }) as KnownShapes;

/** Assumed `threads` columns the adapter needs (master plan P1: the real names are unverified). */
export const THREADS_REQUIRED = ['id', 'cwd', 'rollout_path', 'updated_at'] as const;
export const THREADS_OPTIONAL = ['created_at', 'title', 'git_branch', 'git_sha', 'model', 'archived'] as const;
/** Assumed: `created_at` / `updated_at` are epoch SECONDS. */
export const THREADS_TIME_UNIT_MS = 1000;
export const IMPORTS_FILE = 'external_agent_session_imports.json';
export const STATE_DB = 'state_5.sqlite';
/** Assumed text form of an imported tool call: one line `[external_agent_tool_call: <Name> <JSON input>]`. */
export const TEXT_FORM_RE = /^\s*\[external_agent_tool_call:\s*([A-Za-z0-9_.:-]+)(?:\s+(.*))?\]\s*$/;
