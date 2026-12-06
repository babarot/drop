// The site and folder commands. Each takes the parsed arguments and a context (which drop, the API
// client, how to print) and returns what it printed as data, so --json prints the API's shapes and
// tests can call the commands without a process.

import { existsSync, readdirSync } from 'node:fs'
import { basename } from 'node:path'
import type { FolderMeta, SiteMeta } from '../shared/api'
import type { Client } from '../shared/client'
import { pickEntry } from '../shared/files'
import { sendTree } from '../shared/upload'
import { defaultDownloadDir, readLocal, readMarker, writeLocalFile, writeMarker } from './local'

export interface Context {
  url: string
  client: Client
  // Lines for a person. With --json they are not printed; the returned value is
  say(line: string): void
}

const SITE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const siteUrl = (ctx: Context, id: string) => `${ctx.url}/p/${id}`

// A Site named by its id or its Source name. The API takes ids only; names are looked up here
export async function resolveSite(ctx: Context, ref: string): Promise<SiteMeta> {
  if (SITE_ID_RE.test(ref)) return ctx.client.getSite(ref)
  const found = await ctx.client.findSitesBySourceName(ref)
  const site = found[0]
  if (!site) throw new Error(`no site named ${ref}`)
  return site
}

// A Folder named by its id or its name. "unfiled" (or none) is no Folder
async function resolveFolder(ctx: Context, ref: string | undefined): Promise<FolderMeta | null> {
  if (ref === undefined || ref === 'unfiled') return null
  const { folders } = await ctx.client.listFolders()
  const folder = folders.find((f) => f.id === ref) ?? folders.find((f) => f.name === ref)
  if (!folder) throw new Error(`no folder named ${ref}`)
  return folder
}

function describe(ctx: Context, site: SiteMeta): void {
  ctx.say(`${site.sourceName}  ${site.title}`)
  ctx.say(`  id:       ${site.id}`)
  ctx.say(`  url:      ${siteUrl(ctx, site.id)}`)
  ctx.say(`  version:  ${site.version}`)
  ctx.say(`  visible:  ${site.published ? 'published' : 'private'}`)
}

// ---- Sites

export async function siteCreate(
  ctx: Context,
  path: string,
  opts: { name?: string; folder?: string; entry?: string },
): Promise<SiteMeta> {
  const folder = await resolveFolder(ctx, opts.folder)
  const local = readLocal(path)
  let site: SiteMeta
  if (local.kind === 'file') {
    site = await ctx.client.createSite(local.file, {
      ...(folder ? { folderId: folder.id } : {}),
      ...(opts.name ? { sourceName: opts.name } : {}),
    })
  } else {
    const entry = opts.entry ?? pickEntry(local.files.map((f) => f.path).filter(isHtml))
    if (!entry) throw new Error('cannot tell which page is the entry; pass --entry')
    site = await sendTree(
      ctx.client,
      {
        create: {
          sourceName: opts.name ?? basename(local.path),
          ...(folder ? { folderId: folder.id } : {}),
        },
      },
      entry,
      local.files,
    )
    // The directory now belongs to the Site: site upload takes the Site and its base from here
    writeMarker(local.path, { url: ctx.url, id: site.id, version: site.version })
  }
  ctx.say(`created ${site.sourceName} (version ${site.version})`)
  ctx.say(siteUrl(ctx, site.id))
  return site
}

const isHtml = (path: string) => /\.html?$/i.test(path)

// Create a one-page Site from HTML text, for an agent that wrote the page without a file. The
// name is required: there is no file name to take it from
export async function siteCreateFromHtml(
  ctx: Context,
  html: string,
  opts: { name: string; folder?: string },
): Promise<SiteMeta> {
  const folder = await resolveFolder(ctx, opts.folder)
  const site = await ctx.client.createSite(new File([html], 'index.html'), {
    sourceName: opts.name,
    ...(folder ? { folderId: folder.id } : {}),
  })
  ctx.say(`created ${site.sourceName} (version ${site.version})`)
  return site
}

// Replace a Site's Entry with HTML text, on top of base
export async function siteUploadHtml(
  ctx: Context,
  ref: string,
  html: string,
  base: number,
): Promise<SiteMeta> {
  const site = await resolveSite(ctx, ref)
  const updated = await ctx.client.replaceEntry(site.id, new File([html], 'index.html'), base)
  ctx.say(`updated ${updated.sourceName} to version ${updated.version}`)
  return updated
}

// Change a Site with a file (its Entry) or a directory (the whole tree). base is the Version the
// change was made on (ADR-018): --base, else the directory's marker. --force sends the latest
// instead, overwriting whatever was saved since
export async function siteUpload(
  ctx: Context,
  siteRef: string | undefined,
  path: string,
  opts: { base?: number; force?: boolean; entry?: string },
): Promise<SiteMeta> {
  const local = readLocal(path)
  const marker = local.kind === 'dir' ? readMarker(local.path) : null
  // The marker's Version is a Version of the drop it came from; on another drop the same number
  // means nothing
  if (marker && marker.url !== ctx.url) {
    throw new Error(`${path} came from ${marker.url}, not ${ctx.url}; pass --url ${marker.url}`)
  }
  const ref = siteRef ?? marker?.id
  if (!ref) throw new Error('name the site, or upload a directory made by site download')
  const site = await resolveSite(ctx, ref)
  if (marker && marker.id !== site.id) {
    throw new Error(`${path} belongs to another site (${marker.id})`)
  }
  const base = opts.force ? site.version : (opts.base ?? marker?.version)
  if (base === undefined) {
    throw new Error(
      'no base version: pass --base N (the version you started from), or --force to overwrite the latest',
    )
  }

  let edited: SiteMeta
  if (local.kind === 'file') {
    edited = await ctx.client.replaceEntry(site.id, local.file, base)
  } else {
    const current = await ctx.client.getFiles(site.id)
    const paths = local.files.map((f) => f.path)
    const entry =
      opts.entry ??
      (paths.includes(current.entry) ? current.entry : pickEntry(paths.filter(isHtml)))
    if (!entry) throw new Error('cannot tell which page is the entry; pass --entry')
    edited = await sendTree(ctx.client, { siteId: site.id, base }, entry, local.files)
    writeMarker(local.path, { url: ctx.url, id: edited.id, version: edited.version })
  }
  ctx.say(`updated ${edited.sourceName} to version ${edited.version}`)
  ctx.say(siteUrl(ctx, edited.id))
  return edited
}

export async function siteView(ctx: Context, ref: string): Promise<SiteMeta> {
  const site = await resolveSite(ctx, ref)
  describe(ctx, site)
  return site
}

export async function siteList(
  ctx: Context,
  opts: { folder?: string; query?: string },
): Promise<SiteMeta[]> {
  const folder = opts.folder === 'unfiled' ? 'unfiled' : (await resolveFolder(ctx, opts.folder))?.id
  const { sites } = await ctx.client.listAllSites({
    ...(opts.query ? { q: opts.query } : {}),
    ...(folder ? { folder } : {}),
  })
  for (const s of sites) {
    ctx.say(`${s.sourceName}\tv${s.version}\t${s.published ? 'published' : 'private'}\t${s.title}`)
  }
  return sites
}

// Fetch the current Version's files into dir and leave the marker, so site upload can send the
// directory back with this Version as base
export async function siteDownload(
  ctx: Context,
  ref: string,
  dir: string | undefined,
): Promise<{ site: SiteMeta; dir: string; files: string[] }> {
  const site = await resolveSite(ctx, ref)
  const target = dir ?? defaultDownloadDir(site.sourceName, site.id)
  // Only into a new or empty directory: downloading over a working copy would keep its local files
  // and edits under a marker that says the latest Version, and the next edit would then commit them
  // on top of a Version they were never based on (ADR-019)
  if (existsSync(target) && readdirSync(target).length > 0) {
    throw new Error(`${target} is not empty; download into a new directory`)
  }
  const tree = await ctx.client.getFiles(site.id)
  for (const f of tree.files) {
    writeLocalFile(target, f.path, await ctx.client.readFileBytes(site.id, tree.version, f.path))
  }
  writeMarker(target, { url: ctx.url, id: site.id, version: tree.version })
  ctx.say(`downloaded ${site.sourceName} version ${tree.version} into ${target}`)
  return {
    site: { ...site, version: tree.version },
    dir: target,
    files: tree.files.map((f) => f.path),
  }
}

export async function siteMove(ctx: Context, ref: string, folderRef: string): Promise<SiteMeta> {
  const site = await resolveSite(ctx, ref)
  const folder = await resolveFolder(ctx, folderRef)
  const moved = await ctx.client.updateSite(site.id, { folderId: folder?.id ?? null })
  ctx.say(`moved ${moved.sourceName} to ${folder?.name ?? 'unfiled'}`)
  return moved
}

export async function sitePublish(
  ctx: Context,
  ref: string,
  published: boolean,
): Promise<SiteMeta> {
  const site = await resolveSite(ctx, ref)
  const changed = await ctx.client.updateSite(site.id, { published })
  ctx.say(`${changed.sourceName} is ${published ? 'published' : 'private'}`)
  if (published) ctx.say(siteUrl(ctx, changed.id))
  return changed
}

export async function siteShare(ctx: Context, ref: string) {
  const site = await resolveSite(ctx, ref)
  const link = await ctx.client.getShareLink(site.id)
  ctx.say(link.url)
  ctx.say(`expires in ${Math.round(link.expiresIn / 60)} minutes`)
  return link
}

// ---- Folders

export async function folderList(ctx: Context): Promise<FolderMeta[]> {
  const { folders, unfiledCount } = await ctx.client.listFolders()
  for (const f of folders) ctx.say(`${f.name}\t${f.siteCount} sites`)
  ctx.say(`(unfiled)\t${unfiledCount} sites`)
  return folders
}

export async function folderCreate(ctx: Context, name: string): Promise<FolderMeta> {
  const folder = await ctx.client.createFolder(name)
  ctx.say(`created folder ${folder.name}`)
  return folder
}

export async function folderRename(ctx: Context, ref: string, name: string): Promise<FolderMeta> {
  const folder = await resolveFolder(ctx, ref)
  if (!folder) throw new Error('unfiled is not a folder')
  const renamed = await ctx.client.updateFolder(folder.id, { name })
  ctx.say(`renamed ${folder.name} to ${renamed.name}`)
  return renamed
}

export async function folderDelete(ctx: Context, ref: string): Promise<{ id: string }> {
  const folder = await resolveFolder(ctx, ref)
  if (!folder) throw new Error('unfiled is not a folder')
  await ctx.client.deleteFolder(folder.id)
  ctx.say(`deleted folder ${folder.name}`)
  return { id: folder.id }
}
