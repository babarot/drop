// The admin API's request and response types are in shared/api.ts.

// How many versions to keep. Any excess is pruned oldest first on write (version numbers are never
// reused)
export const MAX_VERSIONS = 20
