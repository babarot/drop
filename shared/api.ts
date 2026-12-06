// The admin API's request and response shapes, as zod schemas. The Worker validates request bodies
// with them, and the admin app and other clients take their types from them, so a change to the
// API is made here once.
//
// The schemas check shape only. Rules that need more than the value itself stay in the Worker:
// normalizing Paths and the size limits (src/lib/tree.ts, src/lib/tree-patch.ts), whether a Folder
// exists, whether base is the latest Version.

import * as z from 'zod'

export const SHA256_RE = /^[0-9a-f]{64}$/

const sha256 = z.string().regex(SHA256_RE, 'invalid sha256')
const size = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const versionNumber = (error: string) =>
  z.number({ error }).int(error).min(1, error).max(Number.MAX_SAFE_INTEGER, error)
// A required name: trimmed, and not empty after trimming
const name = (error: string) => z.string({ error }).trim().min(1, error)

// ---- Responses

export const SiteMeta = z.object({
  id: z.string(),
  title: z.string(),
  sourceName: z.string(),
  size: z.number(),
  published: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  // Whether there is a past Version to go back to (two or more Versions)
  hasHistory: z.boolean(),
  // The Folder it belongs to (null = unfiled)
  folderId: z.string().nullable(),
  // The number of the current Version. Included only in the list (GET /api/sites) and in responses
  // that commit a tree (PUT and PATCH /tree and so on). A client passes it as base with its next
  // change, so that a change made on top of an older Version is refused
  version: z.number().optional(),
})
export type SiteMeta = z.infer<typeof SiteMeta>

export const SiteListResponse = z.object({ sites: z.array(SiteMeta), total: z.number() })
export type SiteListResponse = z.infer<typeof SiteListResponse>

export const FolderMeta = z.object({
  id: z.string(),
  name: z.string(),
  position: z.number(),
  siteCount: z.number(),
})
export type FolderMeta = z.infer<typeof FolderMeta>

export const FolderListResponse = z.object({
  folders: z.array(FolderMeta),
  unfiledCount: z.number(),
})
export type FolderListResponse = z.infer<typeof FolderListResponse>

export const VersionMeta = z.object({
  version: z.number(),
  title: z.string(),
  size: z.number(),
  createdAt: z.string(),
  current: z.boolean(),
  // That Version's Entry. Used in the history preview URL (/p/:id/h/{token}/{version}/{entryPath})
  entryPath: z.string(),
  // The number of Files in that Version
  fileCount: z.number(),
})
export type VersionMeta = z.infer<typeof VersionMeta>

export const VersionListResponse = z.object({ versions: z.array(VersionMeta) })
export type VersionListResponse = z.infer<typeof VersionListResponse>

// One File of a Version (GET /api/sites/:id/versions/:v/files)
export const VersionFileMeta = z.object({
  path: z.string(),
  // The same key means the same content
  objectKey: z.string(),
  sha256: z.string(),
  size: z.number(),
  contentType: z.string(),
})
export type VersionFileMeta = z.infer<typeof VersionFileMeta>

export const VersionFilesResponse = z.object({
  entry: z.string(),
  files: z.array(VersionFileMeta),
})
export type VersionFilesResponse = z.infer<typeof VersionFilesResponse>

// The current Version's tree (GET /api/sites/:id/files). version is passed as the base of
// PATCH /tree
export const SiteFilesResponse = VersionFilesResponse.extend({ version: z.number() })
export type SiteFilesResponse = z.infer<typeof SiteFilesResponse>

// GET /api/sites/:id/preview-url. base is the root of the file tree, with a trailing /
export const PreviewUrlResponse = z.object({ url: z.string(), base: z.string() })
export type PreviewUrlResponse = z.infer<typeof PreviewUrlResponse>

// GET /api/sites/:id/history-base
export const HistoryBaseResponse = z.object({ base: z.string() })
export type HistoryBaseResponse = z.infer<typeof HistoryBaseResponse>

// GET /api/sites/:id/share-link. expiresIn is in seconds
export const ShareLinkResponse = z.object({ url: z.string(), expiresIn: z.number() })
export type ShareLinkResponse = z.infer<typeof ShareLinkResponse>

// POST /api/sites/:id/objects/missing
export const MissingObjectsResponse = z.object({ missing: z.array(z.string()) })
export type MissingObjectsResponse = z.infer<typeof MissingObjectsResponse>

// The body of every error response
export const ErrorResponse = z.object({ error: z.string() })
export type ErrorResponse = z.infer<typeof ErrorResponse>

// ---- Requests

// PATCH /api/sites/:id. Title is not accepted: it always comes from the content
export const SitePatch = z.object({
  published: z.boolean({ error: 'invalid published' }).optional(),
  folderId: z.string({ error: 'invalid folderId' }).nullable().optional(),
})
export type SitePatch = z.infer<typeof SitePatch>

// POST /api/sites/:id/restore. Without version, the one before the latest
export const RestoreRequest = z.object({
  version: z.number({ error: 'invalid version' }).int('invalid version').optional(),
})
export type RestoreRequest = z.infer<typeof RestoreRequest>

// POST /api/sites/:id/objects/missing
export const MissingObjectsRequest = z.object({
  sha256: z.array(sha256, { error: 'sha256 must be an array of lowercase hex SHA-256' }),
})
export type MissingObjectsRequest = z.infer<typeof MissingObjectsRequest>

// One File of a tree that is sent: its Path and the Object it points at
export const TreeFile = z.object({ path: z.string(), sha256, size })
export type TreeFile = z.infer<typeof TreeFile>

// PUT /api/sites/:id/tree. With create, a new Site is made with that id. base (only without
// create) is the Version the sender started from; if it is not the latest, 409
export const TreePut = z
  .object({
    entry: z.string({ error: 'entry must be a string' }),
    files: z.array(TreeFile, { error: 'files must be an array' }),
    create: z
      .object({
        sourceName: name('is required'),
        folderId: z.string().nullable().optional(),
      })
      .optional(),
    base: versionNumber('invalid base').optional(),
  })
  .refine((b) => b.base === undefined || b.create === undefined, {
    error: 'base is not allowed with create',
  })
export type TreePut = z.infer<typeof TreePut>

// PATCH /api/sites/:id/tree: the changes to the base Version's tree
export const TreePatch = z.object({
  base: versionNumber('base must be a version number'),
  // A missing or null list is an empty one
  put: z
    .array(TreeFile, { error: 'put and delete must be arrays' })
    .nullish()
    .transform((v) => v ?? []),
  delete: z
    .array(z.string(), { error: 'put and delete must be arrays' })
    .nullish()
    .transform((v) => v ?? []),
  entry: z.string({ error: 'entry: path must be a string' }).optional(),
})
// What a client sends, and what the Worker has after validation (lists always present)
export type TreePatch = z.input<typeof TreePatch>
export type ParsedTreePatch = z.output<typeof TreePatch>

export const FolderCreate = z.object({ name: name('name is required') })
export type FolderCreate = z.infer<typeof FolderCreate>

export const FolderPatch = z.object({
  name: name('invalid name').optional(),
  position: z.number({ error: 'invalid position' }).int('invalid position').optional(),
})
export type FolderPatch = z.infer<typeof FolderPatch>

// ---- Client tokens and the browser login

// What a client token may do. A browser session may do everything
//   read: read Sites, their files and Versions, and Folders
//   write: create and change Sites (not their visibility), restore, create and rename Folders
//   publish: publish and unpublish Sites, and issue share links
//   delete: delete Sites and Folders
export const SCOPES = ['read', 'write', 'publish', 'delete'] as const
export const Scope = z.enum(SCOPES)
export type Scope = z.infer<typeof Scope>

const scopes = z
  .array(Scope, { error: 'invalid scopes' })
  .min(1, 'invalid scopes')
  .transform((list) => SCOPES.filter((s) => list.includes(s)))

// What a client calls itself ("CLI on my-mac"). Shown on the approval page and in the token list
const clientName = z.string({ error: 'invalid name' }).trim().min(1, 'invalid name').max(100)

// A client token as the admin app lists it. The token itself is shown only once, to the client
export const TokenMeta = z.object({
  id: z.string(),
  name: z.string(),
  scopes: z.array(Scope),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
})
export type TokenMeta = z.infer<typeof TokenMeta>

export const TokenListResponse = z.object({ tokens: z.array(TokenMeta) })
export type TokenListResponse = z.infer<typeof TokenListResponse>

// POST /api/auth/approve (browser session only): the admin allows a client that is waiting on
// 127.0.0.1:port. challenge is the hex SHA-256 of the client's verifier
export const ApproveRequest = z.object({
  challenge: z.string().regex(SHA256_RE, 'invalid challenge'),
  port: z
    .number({ error: 'invalid port' })
    .int('invalid port')
    .min(1024, 'invalid port')
    .max(65535, 'invalid port'),
  name: clientName,
  scopes,
})
export type ApproveRequest = z.input<typeof ApproveRequest>

// The short code the approval page and the client both show, so the admin can tell their own
// client's login from someone else's link: the first 8 hex digits of the challenge, as XXXX-XXXX.
// Derived from the challenge, a link cannot show a code that does not belong to it
export const matchCode = (challenge: string): string =>
  `${challenge.slice(0, 4)}-${challenge.slice(4, 8)}`.toUpperCase()

// Where the browser goes next: the client's loopback callback with a one-time code
export const ApproveResponse = z.object({ redirect: z.string() })
export type ApproveResponse = z.infer<typeof ApproveResponse>

// POST /api/auth/token (no credential): the client trades the code and its verifier for a token
export const TokenExchangeRequest = z.object({
  code: z.string({ error: 'invalid code' }).min(1, 'invalid code').max(200),
  verifier: z.string({ error: 'invalid verifier' }).min(43, 'invalid verifier').max(128),
})
export type TokenExchangeRequest = z.infer<typeof TokenExchangeRequest>

export const TokenExchangeResponse = z.object({
  token: z.string(),
  id: z.string(),
  name: z.string(),
  scopes: z.array(Scope),
})
export type TokenExchangeResponse = z.infer<typeof TokenExchangeResponse>

// The message of the first problem. A problem inside a list item or a nested object is prefixed
// with where it is ("files.0.sha256: invalid sha256"); a top-level field's message names the field
// itself
export function issueMessage(error: z.ZodError): string {
  const issue = error.issues[0]
  if (!issue) return 'invalid body'
  return issue.path.length > 1 ? `${issue.path.join('.')}: ${issue.message}` : issue.message
}
