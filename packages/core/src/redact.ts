// packages/core/src/redact.ts — the hub's single redaction entry point (spec §7.1 step 3). Every hub module that redacts
// imports from here, never from vendor-companion directly; packages/core/test/redact.test.ts enforces that.
// Redaction is best effort: it reduces risk and never guarantees that every secret is gone (REDACTION_NOTICE).
export { redactToolOutput, type Redact } from './vendor-companion/src/jail/redact.ts';
export { redact, redactText, REDACTION_NOTICE, type RedactResult } from './vendor-companion/src/jail/redactor.ts';
