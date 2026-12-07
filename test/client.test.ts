import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { ApiError, createClient, StaleBaseError } from '../shared/client'
import { sendPatch, sendTree } from '../shared/upload'

// The shared API client against the real routes: what the admin app relies on

const client = createClient({
  baseUrl: 'https://drop.test',
  fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
    SELF.fetch(input as string, init)) as typeof fetch,
})

const blob = (body: string) => new Blob([body])

describe('shared API client', () => {
  it('creates a Site from a tree, changes it and reads it back', async () => {
    const name = `client-${crypto.randomUUID()}`
    const site = await sendTree(client, { create: { sourceName: name } }, 'index.html', [
      { path: 'index.html', file: blob('<title>Client</title>') },
      { path: 'css/a.css', file: blob('a') },
    ])
    expect(site.title).toBe('Client')
    expect(site.version).toBe(1)

    expect((await client.findSitesBySourceName(name)).map((s) => s.id)).toEqual([site.id])

    const changed = await sendPatch(client, site.id, 1, {
      put: [{ path: 'b.txt', file: blob('b') }],
      delete: ['css/a.css'],
    })
    expect(changed.version).toBe(2)
    const files = await client.getFiles(site.id)
    expect(files.files.map((f) => f.path)).toEqual(['b.txt', 'index.html'])
    expect(await client.readFileText(site.id, 2, 'b.txt')).toBe('b')
  })

  it('refuses a Source name that looks like a URL, on every way of creating a Site', async () => {
    const name = `https://drop.test/p/${crypto.randomUUID()}`
    const tree = sendTree(client, { create: { sourceName: name } }, 'index.html', [
      { path: 'index.html', file: blob('x') },
    ])
    await expect(tree).rejects.toThrow(/cannot start with http/)
    await expect(
      client.createSite(new File(['x'], 'index.html'), { sourceName: ` HTTP://x` }),
    ).rejects.toThrow(/cannot start with http/)
    const plain = await client.createSite(new File(['x'], 'index.html'), {
      sourceName: `client-${crypto.randomUUID()}`,
    })
    expect(plain.version).toBe(1)
  })

  it('throws StaleBaseError for a change on an old Version, and ApiError for a taken name', async () => {
    const name = `client-${crypto.randomUUID()}`
    const site = await sendTree(client, { create: { sourceName: name } }, 'index.html', [
      { path: 'index.html', file: blob('v1') },
    ])
    await sendPatch(client, site.id, 1, { put: [{ path: 'a.txt', file: blob('a') }] })
    await expect(
      sendPatch(client, site.id, 1, { put: [{ path: 'b.txt', file: blob('b') }] }),
    ).rejects.toBeInstanceOf(StaleBaseError)

    const taken = sendTree(client, { create: { sourceName: name } }, 'index.html', [
      { path: 'index.html', file: blob('other') },
    ])
    await expect(taken).rejects.toBeInstanceOf(ApiError)
    await expect(taken).rejects.not.toBeInstanceOf(StaleBaseError)
    await expect(taken).rejects.toMatchObject({ status: 409 })
  })

  it('sends the CSRF header with every request', async () => {
    // Without it every /api route answers 403, so a working client proves it is sent
    const folder = await client.createFolder(`client-${crypto.randomUUID()}`)
    expect((await client.listFolders()).folders.some((f) => f.id === folder.id)).toBe(true)
    await client.deleteFolder(folder.id)
  })
})
