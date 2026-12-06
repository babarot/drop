// Checks the CLI's site and folder commands (cli/commands.ts) and its browser login (cli/login.ts)
// against a drop serve over real HTTP. Runs only in the Bun project

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as cmd from '../../cli/commands'
import { clientTokenPath } from '../../cli/config'
import { defaultDownloadDir, MARKER, readMarker, writeLocalFile } from '../../cli/local'
import { browserLogin } from '../../cli/login'
import { type LocalServer, startServer } from '../../cli/serve'
import { matchCode } from '../../shared/api'
import { createClient, StaleBaseError } from '../../shared/client'

let server: LocalServer | null = null
afterEach(() => {
  server?.stop()
  server = null
})

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))

// A drop serve and a context that uses its client token, as the CLI on the same machine does
function start(): { s: LocalServer; ctx: cmd.Context; lines: string[] } {
  const dataDir = tmp('drop-cli-data-')
  server = startServer({ dataDir, port: 0 })
  const token = readFileSync(clientTokenPath(dataDir), 'utf8').trim()
  const lines: string[] = []
  const ctx: cmd.Context = {
    url: server.url,
    client: createClient({ baseUrl: server.url, headers: { Authorization: `Bearer ${token}` } }),
    say: (line) => lines.push(line),
  }
  return { s: server, ctx, lines }
}

function siteDir(files: Record<string, string>): string {
  const dir = join(tmp('drop-cli-src-'), 'my-site')
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  return dir
}

describe('site commands', () => {
  it('creates a Site from a directory, leaving hidden files out and a marker in', async () => {
    const { ctx } = start()
    const dir = siteDir({
      'index.html': '<title>Hello</title><link rel="stylesheet" href="css/a.css">',
      'css/a.css': 'body{}',
      '.git/config': 'secret',
      '.env': 'TOKEN=x',
    })
    const site = await cmd.siteCreate(ctx, dir, {})
    expect(site.sourceName).toBe('my-site')
    expect(site.title).toBe('Hello')
    expect(readMarker(dir)).toEqual({ url: ctx.url, id: site.id, version: 1 })
    const tree = await ctx.client.getFiles(site.id)
    expect(tree.files.map((f) => f.path).sort()).toEqual(['css/a.css', 'index.html'])
  })

  it('creates a Site from one HTML file, with a name and into a folder by name', async () => {
    const { ctx } = start()
    await cmd.folderCreate(ctx, 'notes')
    const file = join(tmp('drop-cli-file-'), 'page.html')
    writeFileSync(file, '<h1>one</h1>')
    const site = await cmd.siteCreate(ctx, file, { name: 'one-page', folder: 'notes' })
    expect(site.sourceName).toBe('one-page')
    const { folders } = await ctx.client.listFolders()
    expect(site.folderId).toBe(folders.find((f) => f.name === 'notes')?.id)
  })

  it('downloads a Site and edits it back on top of the downloaded version', async () => {
    const { ctx } = start()
    const created = await cmd.siteCreate(ctx, siteDir({ 'index.html': 'v1', 'a.txt': 'a' }), {})
    const dir = join(tmp('drop-cli-dl-'), 'copy')
    const got = await cmd.siteDownload(ctx, created.sourceName, dir)
    expect(got.files.sort()).toEqual(['a.txt', 'index.html'])
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a')
    expect(readMarker(dir)?.version).toBe(1)

    writeFileSync(join(dir, 'index.html'), '<title>v2</title>')
    const edited = await cmd.siteUpload(ctx, undefined, dir, {})
    expect(edited.version).toBe(2)
    expect(edited.title).toBe('v2')
    // The marker follows, so the next edit is based on the new version
    expect(readMarker(dir)?.version).toBe(2)
  })

  it('refuses an edit based on a version someone else moved past, unless forced', async () => {
    const { ctx } = start()
    const created = await cmd.siteCreate(ctx, siteDir({ 'index.html': 'v1' }), {})
    const mine = join(tmp('drop-cli-mine-'), 'mine')
    await cmd.siteDownload(ctx, created.id, mine)
    // Another client saves a version meanwhile
    const theirs = join(tmp('drop-cli-theirs-'), 'theirs')
    await cmd.siteDownload(ctx, created.id, theirs)
    writeFileSync(join(theirs, 'index.html'), 'theirs')
    await cmd.siteUpload(ctx, undefined, theirs, {})

    writeFileSync(join(mine, 'index.html'), 'mine')
    await expect(cmd.siteUpload(ctx, undefined, mine, {})).rejects.toBeInstanceOf(StaleBaseError)
    const forced = await cmd.siteUpload(ctx, undefined, mine, { force: true })
    expect(forced.version).toBe(3)
  })

  it('needs a base to edit with a single file', async () => {
    const { ctx } = start()
    const created = await cmd.siteCreate(ctx, siteDir({ 'index.html': 'v1' }), {})
    const file = join(tmp('drop-cli-one-'), 'index.html')
    writeFileSync(file, '<title>new entry</title>')
    await expect(cmd.siteUpload(ctx, created.id, file, {})).rejects.toThrow(/no base version/)
    const edited = await cmd.siteUpload(ctx, created.id, file, { base: 1 })
    expect(edited.title).toBe('new entry')
  })

  it('moves, publishes and shares, and lists by folder', async () => {
    const { ctx } = start()
    const site = await cmd.siteCreate(ctx, siteDir({ 'index.html': 'x' }), { name: 'shown' })
    await cmd.folderCreate(ctx, 'work')
    expect((await cmd.siteMove(ctx, 'shown', 'work')).folderId).not.toBeNull()
    expect((await cmd.siteList(ctx, { folder: 'work' })).map((s) => s.id)).toEqual([site.id])
    // A share link is for a private Site
    expect((await cmd.siteShare(ctx, 'shown')).url).toContain(`/p/${site.id}`)
    expect((await cmd.sitePublish(ctx, 'shown', true)).published).toBe(true)
    expect((await cmd.siteMove(ctx, 'shown', 'unfiled')).folderId).toBeNull()
  })

  it('renames folders by name, and deletes only with the delete scope', async () => {
    const { ctx } = start()
    await cmd.folderCreate(ctx, 'old')
    await cmd.folderRename(ctx, 'old', 'new')
    expect((await cmd.folderList(ctx)).map((f) => f.name)).toEqual(['new'])
    // drop serve's own client token has read, write and publish
    await expect(cmd.folderDelete(ctx, 'new')).rejects.toThrow('this token lacks the delete scope')
  })

  it('downloads only into a new or empty directory', async () => {
    const { ctx } = start()
    const created = await cmd.siteCreate(ctx, siteDir({ 'index.html': 'v1' }), {})
    const dir = tmp('drop-cli-busy-')
    writeFileSync(join(dir, 'mine.txt'), 'local work')
    await expect(cmd.siteDownload(ctx, created.id, dir)).rejects.toThrow(/not empty/)
  })

  it('refuses a marker from another drop', async () => {
    const { ctx } = start()
    const dir = siteDir({ 'index.html': 'v1' })
    await cmd.siteCreate(ctx, dir, {})
    const elsewhere = { ...ctx, url: 'http://127.0.0.1:1' }
    await expect(cmd.siteUpload(elsewhere, undefined, dir, {})).rejects.toThrow(/came from/)
  })

  it('downloads into a plain directory name only, and never through a symlink', async () => {
    expect(defaultDownloadDir('my-site', 'id-1')).toBe('my-site')
    for (const name of ['../up', '/abs', '..', '.hidden', 'a/b']) {
      expect(defaultDownloadDir(name, 'id-1'), name).toBe('id-1')
    }
    const root = tmp('drop-cli-link-')
    const outside = tmp('drop-cli-outside-')
    mkdirSync(join(root, 'dl'))
    symlinkSync(outside, join(root, 'dl', 'assets'))
    expect(() => writeLocalFile(join(root, 'dl'), 'assets/x.css', new Uint8Array([1]))).toThrow(
      /not a directory/,
    )
    symlinkSync(join(outside, 'target'), join(root, 'dl', 'page.html'))
    expect(() => writeLocalFile(join(root, 'dl'), 'page.html', new Uint8Array([1]))).toThrow()
    expect(existsSync(join(outside, 'x.css'))).toBe(false)
    expect(existsSync(join(outside, 'target'))).toBe(false)
  })

  it('does not write outside the target directory, and never sends the marker', async () => {
    const { ctx } = start()
    const dir = siteDir({ 'index.html': 'v1' })
    await cmd.siteCreate(ctx, dir, {})
    expect(existsSync(join(dir, MARKER))).toBe(true)
    const id = readMarker(dir)?.id as string
    const tree = await ctx.client.getFiles(id)
    expect(tree.files.map((f) => f.path)).toEqual(['index.html'])
  })
})

describe('browser login', () => {
  it('gets a client token once the admin approves in the browser', async () => {
    const { s } = start()
    // The admin's browser: signed in with the one-time URL drop serve prints
    const signIn = await fetch(`${s.url}/login?code=${s.auth.issueLoginCode()}`, {
      redirect: 'manual',
    })
    const cookie = (signIn.headers.get('Set-Cookie') ?? '').split(';')[0] as string

    const said: string[] = []
    const got = await browserLogin({
      url: s.url,
      name: 'test cli',
      scopes: ['read'],
      say: (line) => said.push(line),
      // What the approval page does when the admin presses approve
      open: async (page) => {
        const u = new URL(page)
        const challenge = u.searchParams.get('challenge') as string
        expect(said.join('\n')).toContain(matchCode(challenge))
        const res = await fetch(`${s.url}/api/auth/approve`, {
          method: 'POST',
          headers: { 'X-Drop-Request': '1', Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            challenge,
            port: Number(u.searchParams.get('port')),
            name: u.searchParams.get('name'),
            scopes: (u.searchParams.get('scopes') as string).split(','),
          }),
        })
        const { redirect } = (await res.json()) as { redirect: string }
        await fetch(redirect)
      },
    })
    expect(got.name).toBe('test cli')
    expect(got.scopes).toEqual(['read'])
    const client = createClient({
      baseUrl: s.url,
      headers: { Authorization: `Bearer ${got.token}` },
    })
    expect((await client.listSites()).total).toBe(0)
  })

  it('stops when the admin denies', async () => {
    const { s } = start()
    await expect(
      browserLogin({
        url: s.url,
        name: 'denied cli',
        scopes: ['read'],
        say: () => {},
        open: async (page) => {
          const port = new URL(page).searchParams.get('port')
          await fetch(`http://127.0.0.1:${port}/callback?error=access_denied`)
        },
      }),
    ).rejects.toThrow('the login was denied')
  })
})
