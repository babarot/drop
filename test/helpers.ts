// Shared steps for preparing Sites and files in tests. Adding and deleting files goes through PATCH
// /api/sites/:id/tree, as in the admin UI

import { env, SELF } from 'cloudflare:test'
import { expect } from 'vitest'
import type { SiteFilesResponse, SiteMeta } from '../shared/api'
import type { Backend } from '../src/backend/types'
import { type Env, workersBackend } from '../src/backend/workers'

export const CSRF = { 'X-Drop-Request': '1' }
export const JSON_HEADERS = { ...CSRF, 'Content-Type': 'application/json' }

// Source names are unique, and the storage of a test file is shared by its tests, so the second
// upload of the same file name in a file gets a numbered name (test-2.html). A name used once keeps
// its Source name, for the tests that check it
const usedNames = new Map<string, number>()
function uniqueFileName(name: string): string {
  const n = (usedNames.get(name) ?? 0) + 1
  usedNames.set(name, n)
  if (n === 1) return name
  const dot = name.lastIndexOf('.')
  return dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`
}

export async function upload(html = '<h1>hello</h1>', name = 'test.html'): Promise<SiteMeta> {
  const form = new FormData()
  form.append('file', new File([html], uniqueFileName(name), { type: 'text/html' }))
  const res = await SELF.fetch('https://drop.test/api/sites', {
    method: 'POST',
    headers: CSRF,
    body: form,
  })
  expect(res.status).toBe(201)
  return res.json()
}

// The current Version of a Site, to pass as base when a test changes it. 1 for a missing Site, so
// that the request still reaches the server's 404
export async function latestBase(id: string): Promise<number> {
  const res = await SELF.fetch(`https://drop.test/api/sites/${id}`, { headers: CSRF })
  if (res.status === 404) return 1
  return ((await res.json()) as SiteMeta).version
}

export async function publish(id: string): Promise<void> {
  const res = await SELF.fetch(`https://drop.test/api/sites/${id}`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ published: true }),
  })
  expect(res.status).toBe(200)
}

export async function sha256Hex(body: string | Uint8Array): Promise<string> {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function currentTree(id: string): Promise<SiteFilesResponse> {
  const res = await SELF.fetch(`https://drop.test/api/sites/${id}/files`, { headers: CSRF })
  expect(res.status).toBe(200)
  return res.json()
}

// Apply a change to the current tree (creates a new Version). put contents are stored as Objects
// first
export async function patchTree(
  id: string,
  change: { put?: Record<string, string | Uint8Array>; delete?: string[]; entry?: string },
): Promise<Response> {
  const { version } = await currentTree(id)
  const put = []
  for (const [path, body] of Object.entries(change.put ?? {})) {
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
    const sha256 = await sha256Hex(bytes)
    const res = await SELF.fetch(`https://drop.test/api/sites/${id}/objects/${sha256}`, {
      method: 'PUT',
      headers: CSRF,
      body: bytes,
    })
    expect([200, 201]).toContain(res.status)
    put.push({ path, sha256, size: bytes.length })
  }
  return SELF.fetch(`https://drop.test/api/sites/${id}/tree`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ base: version, put, delete: change.delete, entry: change.entry }),
  })
}

// Add a file (replaces it at the same Path). Creates a new Version
export async function addFile(id: string, path: string, body: string | Uint8Array): Promise<void> {
  const res = await patchTree(id, { put: { [path]: body } })
  expect(res.status).toBe(200)
}

// Get a private site's preview token via preview-url
export async function previewToken(id: string): Promise<string> {
  const res = await SELF.fetch(`https://drop.test/api/sites/${id}/preview-url`, { headers: CSRF })
  expect(res.status).toBe(200)
  const { url } = (await res.json()) as { url: string }
  const token = url.match(/\/t\/([A-Za-z0-9_.-]+)\//)?.[1]
  expect(token).toBeDefined()
  return token as string
}

// When a test uses the Backend directly (e.g. calling commitVersion). In the Bun project,
// test/bun/cloudflare-test.ts puts the Bun backend on env
export function testBackend(): Backend {
  if ('__backend' in env) return (env as { __backend: Backend }).__backend
  // PREVIEW_SECRET is a secret, so it is in the generated type (Cloudflare.Env) only where
  // .dev.vars exists. The value comes from the bindings in vitest.config.ts
  return workersBackend(env as unknown as Env, { waitUntil() {} })
}
