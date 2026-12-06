// Where the CLI keeps its files (XDG).
//
//   data      $XDG_DATA_HOME/drop/ (drop serve's SQLite, Objects and secrets)
//
// Override with DROP_DATA_DIR (for tests and development)

import { homedir } from 'node:os'
import { join } from 'node:path'

// drop serve's data (SQLite, Object store, secrets)
export function dataDir(): string {
  return (
    process.env.DROP_DATA_DIR ??
    join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'drop')
  )
}

export class ConfigError extends Error {}
