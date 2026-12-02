// FORWARD DECLARATION (types only) so tsc passes after Task 5.1, whose policy.ts and test helpers import these types.
// The owning M5 task replaces this whole file with its complete version. (Task 5.7a)
export interface ApprovalsStore { readonly dir: string; readonly trustedUid: number }
