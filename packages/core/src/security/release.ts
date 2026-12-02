// FORWARD DECLARATION (types only) so tsc passes after Task 5.1, whose policy.ts and test helpers import these types.
// The owning M5 task replaces this whole file with its complete version. (Task 5.4+5.7b)
import type { App } from '../types.ts';

export interface ReleaseV1 {
  v: 1; id: string; session: { app: App; sessionId: string }; toApps: (App | 'user')[];
  grantedAt: number; grantedBy: number; grantedVia: 'sudo' | 'app';
}
export interface ReleaseLookup { active(app: App, sessionId: string, toApp: App | 'user'): ReleaseV1 | null }
