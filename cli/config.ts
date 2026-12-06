// Where the CLI keeps its files (XDG).
//
//   config    $XDG_CONFIG_HOME/drop/ (the credentials of each drop the CLI logged in to)
//   data      $XDG_DATA_HOME/drop/ (drop serve's SQLite, Objects and secrets)
//
// Override with DROP_CONFIG_DIR and DROP_DATA_DIR (for tests and development)

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Scope } from '../shared/api'

// drop serve's data (SQLite, Object store, secrets)
export function dataDir(): string {
  return (
    process.env.DROP_DATA_DIR ??
    join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'drop')
  )
}

export function configDir(): string {
  return (
    process.env.DROP_CONFIG_DIR ??
    join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'drop')
  )
}

export class ConfigError extends Error {}

// The client token drop serve keeps in its data directory for the CLI on the same machine
export const clientTokenPath = (dir: string) => join(dir, 'client-token')

// The default port of drop serve, and so the drop the CLI talks to when nothing else is set
export const LOCAL_PORT = 8789
export const LOCAL_URL = `http://127.0.0.1:${LOCAL_PORT}`

// What drop auth login got from one drop (ADR-017). The token is the client token itself
export interface HostCredential {
  token: string
  id: string
  name: string
  scopes: Scope[]
}

export interface Credentials {
  // The drop commands use when neither --url nor DROP_URL names one
  default?: string
  hosts: Record<string, HostCredential>
}

const credentialsPath = () => join(configDir(), 'credentials.json')

export function readCredentials(): Credentials {
  const path = credentialsPath()
  if (!existsSync(path)) return { hosts: {} }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<Credentials>
  return { ...parsed, hosts: parsed.hosts ?? {} }
}

// The file holds tokens, so only the user can read it
export function writeCredentials(creds: Credentials): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  const path = credentialsPath()
  writeFileSync(path, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
}

// The origin of a drop as the user wrote it (https://drop.example.com/ -> https://drop.example.com)
export function normalizeUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError(`invalid url: ${raw}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError(`invalid url: ${raw}`)
  }
  // The login's code and the token travel in the clear over http, so only to this machine
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol === 'http:' && !loopback) {
    throw new ConfigError(`use https for ${url.host} (http is only for this machine)`)
  }
  return url.origin
}
