// The Workers backend: D1 + R2 + Cloudflare Access (production, wrangler dev and tests)

import type { BatchItem } from 'drizzle-orm/batch'
import { drizzle } from 'drizzle-orm/d1'
import { developmentAuth, testAuth } from '../middleware/admin'
import { accessAuth } from './access-auth'
import {
  type AuthProvider,
  type Backend,
  type BlobBody,
  type BlobMeta,
  type BlobStore,
  ChecksumMismatchError,
  type Db,
} from './types'

// The Worker's bindings and vars (wrangler.toml)
export interface Env {
  DB: D1Database
  BUCKET: R2Bucket
  ASSETS: Fetcher
  // The Access application that protects the admin (ADR-021). Without them nobody is the admin
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
  PREVIEW_SECRET: string
  ENVIRONMENT?: string
  // The remote MCP server (ADR-022). Without all of these the MCP host is not served
  // The MCP server's own host name, and the admin app's origin (https://<domain>) for Site URLs
  MCP_HOST?: string
  DROP_ORIGIN?: string
  // The Access application on the MCP host's /authorize
  ACCESS_MCP_AUD?: string
  // Where the OAuth library keeps grants and tokens
  OAUTH_KV?: KVNamespace
  // Redirect URIs allowed besides loopback addresses, comma separated (claude.ai's callback, say)
  MCP_REDIRECT_ALLOWLIST?: string
}

// Accept a structural type with only the needed waitUntil, to absorb the type difference between
// Hono's c.executionCtx and the Workers ExecutionContext
interface WaitUntilCtx {
  waitUntil(promise: Promise<unknown>): void
}

function r2Blobs(bucket: R2Bucket): BlobStore {
  const meta = (o: R2Object): BlobMeta => ({ size: o.size, etag: o.httpEtag })
  return {
    async put(key, body, sha256) {
      try {
        // With the onlyIf wildcard, an existing key is not overwritten and null comes back
        const put = await bucket.put(key, body, { sha256, onlyIf: { etagDoesNotMatch: '*' } })
        return put === null ? 'exists' : 'created'
      } catch (e) {
        if (e instanceof Error && /checksum|sha-?256/i.test(e.message))
          throw new ChecksumMismatchError()
        throw e
      }
    },
    async get(key, opts) {
      const obj = await bucket.get(key, { onlyIf: opts?.conditional, range: opts?.range })
      if (!obj) return null
      // When onlyIf (If-None-Match) matches, an R2Object without a body comes back
      if (!('body' in obj) || obj.body === null) return meta(obj)
      const b = obj as R2ObjectBody
      return {
        ...meta(b),
        body: b.body,
        arrayBuffer: () => b.arrayBuffer(),
        text: () => b.text(),
      } satisfies BlobBody
    },
    async head(key) {
      const obj = await bucket.head(key)
      return obj ? meta(obj) : null
    },
    async *list(prefix) {
      // 1000 per call, so loop until the cursor runs out
      let cursor: string | undefined
      do {
        const res = await bucket.list({ prefix, cursor })
        for (const o of res.objects) yield { key: o.key, size: o.size }
        cursor = res.truncated ? res.cursor : undefined
      } while (cursor)
    },
    async delete(keys) {
      // delete takes up to 1000 keys per call
      for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000))
    },
  }
}

export function authFor(env: Env): AuthProvider {
  if (env.ENVIRONMENT === 'development') return developmentAuth
  if (env.ENVIRONMENT === 'test') return testAuth
  return accessAuth({
    teamDomain: env.ACCESS_TEAM_DOMAIN ?? '',
    audience: env.ACCESS_AUD ?? '',
  })
}

export function workersBackend(env: Env, ctx: WaitUntilCtx): Backend {
  const orm = drizzle(env.DB)
  return {
    db: {
      orm: orm as unknown as Db,
      atomic: (queries) => orm.batch(queries as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]),
    },
    blobs: r2Blobs(env.BUCKET),
    auth: authFor(env),
    assets: env.ASSETS,
    previewSecret: env.PREVIEW_SECRET,
    defer: (promise) => ctx.waitUntil(promise),
  }
}
