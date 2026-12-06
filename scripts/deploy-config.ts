// Build the deploy configuration for one drop instance (ADR-005). wrangler.toml in the repository is
// neutral: no domain and a placeholder D1 id. The instance's values come from the
// environment (GitHub repository variables in CI) and are written to wrangler.deploy.json, which
// `wrangler deploy --config wrangler.deploy.json` uses. Nothing here is a secret; secrets stay in
// GitHub Secrets (for CI) and `wrangler secret` (for the Worker).
//
// Required: DROP_DOMAIN, D1_DATABASE_ID, ACCESS_TEAM_DOMAIN, ACCESS_AUD (the Cloudflare Access
// application that protects the admin, ADR-021)
// Optional: WORKER_NAME, D1_DATABASE_NAME, R2_BUCKET (default to the names in wrangler.toml)
// The remote MCP server (ADR-022), optional as a whole: MCP_HOST, and with it OAUTH_KV_ID and
// ACCESS_MCP_AUD; MCP_REDIRECT_ALLOWLIST is optional

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

type Config = Record<string, unknown> & {
  d1_databases?: Record<string, unknown>[]
  r2_buckets?: Record<string, unknown>[]
  kv_namespaces?: Record<string, unknown>[]
  routes?: { pattern: string; custom_domain: boolean }[]
  vars?: Record<string, string>
}

export class DeployConfigError extends Error {}

const D1_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const KV_ID = /^[0-9a-f]{32}$/
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
const TEAM_DOMAIN = /^[a-z0-9-]+\.cloudflareaccess\.com$/

// The base config with the instance's values applied. Throws when a required value is missing or
// malformed, so a deploy never goes out with the placeholder D1 id or without a domain
export function deployConfig(base: Config, env: Record<string, string | undefined>): Config {
  const need = (name: string): string => {
    const value = env[name]?.trim()
    if (!value) throw new DeployConfigError(`${name} is not set`)
    return value
  }
  const domain = need('DROP_DOMAIN').toLowerCase()
  if (!DOMAIN.test(domain)) throw new DeployConfigError(`DROP_DOMAIN is not a host name: ${domain}`)
  const databaseId = need('D1_DATABASE_ID').toLowerCase()
  if (!D1_ID.test(databaseId)) throw new DeployConfigError('D1_DATABASE_ID is not a D1 database id')
  const teamDomain = need('ACCESS_TEAM_DOMAIN').toLowerCase()
  if (!TEAM_DOMAIN.test(teamDomain)) {
    throw new DeployConfigError(
      `ACCESS_TEAM_DOMAIN is not <team>.cloudflareaccess.com: ${teamDomain}`,
    )
  }
  const audience = need('ACCESS_AUD')

  // The MCP host, when there is one: its own custom domain, the OAuth KV and its Access application
  const mcpHost = env.MCP_HOST?.trim().toLowerCase() ?? ''
  const vars: Record<string, string> = {
    ...base.vars,
    ACCESS_TEAM_DOMAIN: teamDomain,
    ACCESS_AUD: audience,
    DROP_ORIGIN: `https://${domain}`,
  }
  const routes = [{ pattern: domain, custom_domain: true }]
  let kv: Record<string, unknown>[] = []
  if (mcpHost !== '') {
    if (!DOMAIN.test(mcpHost))
      throw new DeployConfigError(`MCP_HOST is not a host name: ${mcpHost}`)
    if (mcpHost === domain) throw new DeployConfigError('MCP_HOST must differ from DROP_DOMAIN')
    const kvId = need('OAUTH_KV_ID').toLowerCase()
    if (!KV_ID.test(kvId)) throw new DeployConfigError('OAUTH_KV_ID is not a KV namespace id')
    const oauthKv = base.kv_namespaces?.find((k) => k.binding === 'OAUTH_KV')
    if (!oauthKv) throw new DeployConfigError('wrangler.toml has no OAUTH_KV namespace')
    kv = [{ ...oauthKv, id: kvId }]
    routes.push({ pattern: mcpHost, custom_domain: true })
    vars.MCP_HOST = mcpHost
    vars.ACCESS_MCP_AUD = need('ACCESS_MCP_AUD')
    const extra = env.MCP_REDIRECT_ALLOWLIST?.trim()
    if (extra) vars.MCP_REDIRECT_ALLOWLIST = extra
  }

  const [database, ...otherDatabases] = base.d1_databases ?? []
  const [bucket, ...otherBuckets] = base.r2_buckets ?? []
  if (!database || !bucket)
    throw new DeployConfigError('wrangler.toml has no D1 database or R2 bucket')

  return {
    ...base,
    name: env.WORKER_NAME?.trim() || base.name,
    routes,
    d1_databases: [
      {
        ...database,
        database_name: env.D1_DATABASE_NAME?.trim() || database.database_name,
        database_id: databaseId,
      },
      ...otherDatabases,
    ],
    r2_buckets: [
      { ...bucket, bucket_name: env.R2_BUCKET?.trim() || bucket.bucket_name },
      ...otherBuckets,
    ],
    // Without an MCP host the OAuth KV is not bound, and the MCP server stays off
    kv_namespaces: [...(base.kv_namespaces ?? []).filter((k) => k.binding !== 'OAUTH_KV'), ...kv],
    vars,
  }
}

if (import.meta.main) {
  const repo = fileURLToPath(new URL('..', import.meta.url))
  const base = Bun.TOML.parse(readFileSync(join(repo, 'wrangler.toml'), 'utf8')) as Config
  try {
    const config = deployConfig(base, process.env)
    writeFileSync(join(repo, 'wrangler.deploy.json'), `${JSON.stringify(config, null, 2)}\n`)
    const database = config.d1_databases?.[0]
    console.log(
      `wrangler.deploy.json: ${config.name} on ${process.env.DROP_DOMAIN}, ` +
        `D1 ${database?.database_name}`,
    )
  } catch (e) {
    if (!(e instanceof DeployConfigError)) throw e
    console.error(`deploy config: ${e.message}`)
    process.exit(1)
  }
}
