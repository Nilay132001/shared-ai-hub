// FORWARD DECLARATION (types only) so tsc passes after Task 5.1, whose policy.ts and test helpers import these types.
// The owning M5 task replaces this whole file with its complete version. (Task 5.6)
import type { App } from '../types.ts';

export interface NeverIngestList {
  has(app: App, sessionId: string): boolean;
  hasImportSource(id: string): boolean;
  readonly size: number;
  readonly sha256: string;
}
