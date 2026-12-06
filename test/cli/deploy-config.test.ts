// scripts/deploy-config.ts: the instance's values (repository variables in CI) applied to the
// neutral wrangler.toml. Runs in the Bun project (it reads wrangler.toml with Bun.TOML)
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DeployConfigError, deployConfig } from '../../scripts/deploy-config'

const base = Bun.TOML.parse(
  readFileSync(join(import.meta.dirname, '../../wrangler.toml'), 'utf8'),
) as Parameters<typeof deployConfig>[0]

const env = {
  DROP_DOMAIN: 'drop.example.dev',
  D1_DATABASE_ID: 'c0a1aa74-255a-4743-a0e6-2ca590b1fb21',
  ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
  ACCESS_AUD: 'aud-1234',
}

describe('deploy config', () => {
  it('keeps the repository wrangler.toml neutral', () => {
    expect(base.routes).toBeUndefined()
  })

  it('applies the domain and the D1 id', () => {
    const config = deployConfig(base, env)
    expect(config.routes).toEqual([{ pattern: 'drop.example.dev', custom_domain: true }])
    expect(config.d1_databases?.[0]?.database_id).toBe(env.D1_DATABASE_ID)
    expect(config.d1_databases?.[0]?.binding).toBe('DB')
    expect(config.vars).toMatchObject({
      ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
      ACCESS_AUD: 'aud-1234',
    })
    // everything else comes from wrangler.toml unchanged
    expect(config.assets).toEqual(base.assets)
    expect(config.name).toBe(base.name)
  })

  it('takes optional names for the Worker, D1 and R2', () => {
    const config = deployConfig(base, {
      ...env,
      WORKER_NAME: 'my-drop',
      D1_DATABASE_NAME: 'my-db',
      R2_BUCKET: 'my-files',
    })
    expect(config.name).toBe('my-drop')
    expect(config.d1_databases?.[0]?.database_name).toBe('my-db')
    expect(config.r2_buckets?.[0]?.bucket_name).toBe('my-files')
  })

  it('adds the MCP host, its KV and its Access audience only when MCP_HOST is set', () => {
    const without = deployConfig(base, env)
    expect(without.kv_namespaces ?? []).toEqual([])
    expect(without.vars?.MCP_HOST).toBeUndefined()
    expect(without.vars?.DROP_ORIGIN).toBe('https://drop.example.dev')

    const kvId = 'a'.repeat(32)
    const config = deployConfig(base, {
      ...env,
      MCP_HOST: 'mcp.drop.example.dev',
      OAUTH_KV_ID: kvId,
      ACCESS_MCP_AUD: 'mcp-aud',
    })
    expect(config.routes).toEqual([
      { pattern: 'drop.example.dev', custom_domain: true },
      { pattern: 'mcp.drop.example.dev', custom_domain: true },
    ])
    expect(config.kv_namespaces).toEqual([{ binding: 'OAUTH_KV', id: kvId }])
    expect(config.vars).toMatchObject({
      MCP_HOST: 'mcp.drop.example.dev',
      ACCESS_MCP_AUD: 'mcp-aud',
    })

    for (const bad of [
      { MCP_HOST: 'mcp.drop.example.dev', ACCESS_MCP_AUD: 'mcp-aud' },
      { MCP_HOST: 'mcp.drop.example.dev', OAUTH_KV_ID: kvId },
      { MCP_HOST: 'mcp.drop.example.dev', OAUTH_KV_ID: 'kv', ACCESS_MCP_AUD: 'mcp-aud' },
      { MCP_HOST: 'drop.example.dev', OAUTH_KV_ID: kvId, ACCESS_MCP_AUD: 'mcp-aud' },
    ]) {
      expect(() => deployConfig(base, { ...env, ...bad }), JSON.stringify(bad)).toThrow(
        DeployConfigError,
      )
    }
  })

  it('refuses to build a config that would deploy with placeholders', () => {
    for (const bad of [
      { ...env, DROP_DOMAIN: '' },
      { ...env, DROP_DOMAIN: 'https://drop.example.dev' },
      { ...env, D1_DATABASE_ID: undefined },
      { ...env, D1_DATABASE_ID: 'drop-db' },
      { ...env, ACCESS_TEAM_DOMAIN: undefined },
      { ...env, ACCESS_TEAM_DOMAIN: 'evil.example' },
      { ...env, ACCESS_AUD: '' },
    ]) {
      expect(() => deployConfig(base, bad), JSON.stringify(bad)).toThrow(DeployConfigError)
    }
  })
})
