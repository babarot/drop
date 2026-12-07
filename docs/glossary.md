# Glossary

The names of the things in drop. Code (types, variables, tables, API paths, R2 keys), comments, ADRs, commit
messages and conversations with agents all use these terms. In Japanese, technical terms are written as they are in
katakana (the Japanese column), and coined expressions (such as 版) are not used.

To add or change a term, edit this file first, then bring it into the code.

## Current terms

Concepts that exist in the current code. Names in the code, the API and D1 match these terms.

### What is stored

| Term | Japanese | What it refers to | Name in code |
|---|---|---|---|
| Site | サイト | The unit of upload. Published/private, the folder and the URL (`/p/:id`) belong to this unit. Its content is a file tree of Pages and Assets; a Site with a single HTML file is a special case of it (ADR-004) | `sites` table, `SiteRow`, `SiteMeta`, `/api/sites` |
| Version | バージョン | The content of a Site at one point in time. A snapshot of the whole file tree; each replace / restore adds one, and its number increases monotonically within the Site and is never reused. Old versions beyond the limit `MAX_VERSIONS` are pruned on write | `versions` table (metadata), `VersionRow` |
| File | ファイル | One file in a Version. Identified by its Path, it points to its content in R2 by `object_key`. Several Versions and Paths can point to the same content. The type is named `VersionFileRow` to keep it apart from the DOM's `File` | `version_files` table, `versionFiles`, `VersionFileRow` |
| Path | パス | A path relative to the root of the Site. `/`-separated, no leading `/`, NFC-normalized (e.g. `about/index.html`) | `path` |
| Page | ページ | A File that is HTML (`.html` / `.htm`). Served with a CSP sandbox, with the design injected. **Never used to mean "the unit of upload"** (that is a Site) | `isPageType(contentType)` |
| Directory | ディレクトリ | The hierarchy of Paths within a Site. Not the same thing as a Folder | (part of `path`. No type) |
| Entry | エントリ | The Page shown first when `/p/:id` is opened. Each Version has one | `versions.entry_path` (authoritative), `sites.entry_path` (a copy from the current Version), `entryPath` (default `index.html`) |
| Asset | アセット | A File that is not HTML (images, PDFs, CSS and so on). It belongs to a Version, and adding, replacing or deleting one always creates a new Version. | Adding and deleting in the admin app is `PATCH /api/sites/:id/tree` (`src/lib/tree-patch.ts`, the files dialog `files…`). |
| Object | オブジェクト | The content in R2. Keyed by the content hash and shared across Versions and Paths. Pruning deletes only those no File refers to any more | `sites/{siteId}/objects/{sha256}` (`objectKeyOf`). Every File has one (ADR-013) |
| Source name | ソース名 | The name of a Site, unique across Sites (ADR-014). Taken from what was dropped (without extension) unless given. Used to match a re-drop, to name a Site in MCP tools and as the download name; it does not change on replace. It cannot start with `http://` or `https://`, so that it never reads as a Site URL (ADR-025) | `sourceName`, `sites.source_name` |
| Page text | ページのテキスト | The text of a Site's current HTML Pages, turned from HTML into Markdown-like text and kept in an index for searching Sites by what their Pages say. Built apart from saving by a scheduled task, so it may lag behind the current Version; search uses only the current Version's (ADR-026) | `page_text`, `page_text_jobs`, `runPageText` (`src/lib/page-text.ts`) |
| Site URL | サイトの URL | A URL of drop that names a Site: `/p/:id` and the URLs under it (its Source, a file, a share link, a history preview). An MCP tool takes one in place of an id: the server reads the id, the Path and a history preview's Version from it, never opens it, and drops any token in it (ADR-025) | `parseSiteUrl` (`src/lib/site-url.ts`), `isUrlLike` (`shared/api.ts`) |
| Title | タイトル | The human-facing label of a Site. Always derived from the `<title>` of the current HTML, falling back to the Source name | `title` |
| Folder | フォルダ | The organizing shelf for Sites, used only in the admin app. A Site belongs to at most one Folder. Never exposed on the public side | `folders` table, `folderId` |

### People and access

| Term | Japanese | What it refers to | Name in code |
|---|---|---|---|
| Admin | 管理者 | The only person who can upload and manage (me). Signed in by Cloudflare Access, or by `drop serve`'s one-time URL on one machine; drop keeps no credentials of its own (ADR-021) | `isAdmin`, `isAdminViewer`, `accessAuth` (`src/backend/access-auth.ts`), `serveAuth` (`src/backend/serve-auth.ts`) |
| MCP client | MCP クライアント | An AI client (Claude Code, Codex) connected to the MCP server on the MCP host. It holds an OAuth token the Admin approved on the consent page, and acts only through its tools, which can do everything the admin app can (ADR-022, ADR-023) | `src/mcp/`, `McpProps` |
| Skill | Skill | Guidance for an MCP client on how to do one kind of task with drop (write a page, read a page, find a Site, change a Site, tidy up, share), served by the MCP server with its tools and deployed with them. It guides only: it grants nothing, and the tools stay correct and safe for a client that cannot read skills (ADR-024) | `src/mcp/skills/`, `skill://` |
| MCP host | MCP ホスト | The host name of its own on which the Worker serves the MCP server, the OAuth endpoints and One-time URLs, and nothing else (ADR-022) | `MCP_HOST`, `handleMcpHost` |
| Grant | 許可 | What the Admin's approval of one MCP client leaves in KV, with the client's tokens stored beside it under the same email and id. Revoking a client means deleting the grant and its tokens; a token whose grant is gone still works until it expires (ADR-022) | `grant:{email}:{id}` and `token:{email}:{id}:…` keys in `OAUTH_KV` |
| One-time URL | 一回限りの URL | A URL a tool returns for sending or fetching a Site's files with an ordinary HTTP request. It works once and expires soon, and what it does is fixed when issued (ADR-022) | `transfer_tickets` table, `issueTicket`, `redeemTicket`, `/transfer/:token` |
| Scope | スコープ | What a client may do: `read`, `write`, `publish` and `delete`. A person signed in may do everything; an MCP client holds the scopes the Admin granted, all four since ADR-023 (a connection approved earlier holds `read` and `write` until it is approved again) | `Scope`, `SCOPES` (`shared/api.ts`), `need`, `sessionOnly` (`src/middleware/scope.ts`) |
| Visitor | 訪問者 | Any viewer other than the Admin | (no type) |
| Published / Private | 公開 / 非公開 | The visibility of a Site. A private Site returns the same 404 as a nonexistent Site | `published` |
| View token | ビュートークン | A short-lived HMAC credential that lets someone read a private Site. It has two scopes: view (Preview and Share link; signs `{siteId}.{exp}`) and history (History preview; signs `history:{siteId}.{exp}`). A token of the other scope is invalid (docs/adr/002-view-token.md) | `createViewToken`, `verifyViewToken`, `TokenScope`, `?token=` |
| Preview | プレビュー | The use of a View token issued automatically for the iframe when the admin opens their own private Site. It expires with the admin's Access session (ADR-002, ADR-021); `drop serve` gives it a fixed lifetime instead. A person signed in can get one; an MCP client cannot (`sessionOnly`) | `adminSessionExpiry`, `apiSessionExpiry`, `createViewTokenUntil` |
| History preview | 履歴プレビュー | The use that shows the file tree of a past Version in an iframe, to the admin only. Requires a history-scope View token even for a published Site. It expires like a Preview | `/p/:id/h/:token/:version/*path`, `/api/sites/:id/history-base` |
| Share link | 共有リンク | A URL with a View token, to give to someone else (TTL 10 minutes) | menu key `share-link`, `SHARE_TTL_SECONDS`, UI label `copy share link` |

### Delivery

| Term | Japanese | What it refers to | Name in code |
|---|---|---|---|
| Shell | シェル | The SSR frame that `/p/:id` returns (a thin bar + an iframe). Visitors are never sent React | `renderShell` (`src/views/shell.tsx`) |
| Raw | ロー | The HTML body loaded into the iframe, with a CSP sandbox | `/p/:id/f/<Entry>` (published), `/p/:id/t/:token/<Entry>` (private) |
| Source | ソース | The view that shows the HTML body as `text/plain` (like a Gist's raw) | `/p/:id/source` |

### Operations

| Term | Japanese | What it refers to |
|---|---|---|
| Drop | ドロップ | The user's act of throwing files into the admin app. Used only in UI text, never in type or variable names (it collides with the app's name) |
| Ingest | インジェスト | Turning what was dropped (files, a directory, a zip) into a list of files with Paths on the client (`ingest()`, `IncomingFile`). Archives sent to a One-time URL are tar, unpacked by the Worker (`src/lib/tar.ts`) |
| Upload | アップロード | The sequence that sends only the Objects the server does not have, then Commits the list of Paths to create a Version. It keeps no session state. Creating a new Site and Replace both follow these steps (`sendTree`, `PUT /api/sites/:id/objects/:sha256`, `PUT /api/sites/:id/tree`) |
| Replace | 差し替え | Adding a new Version to an existing Site. Either send the whole tree (`PUT .../tree`) or send only the changes (`PATCH .../tree`) |
| Restore | 復元 | Adding the content of a past Version as a new Version (the past Version is not rewritten) |
| Commit | コミット | After the Objects are placed in R2, settling the Version and the rows of its Files together in one D1 batch (`commitVersion`, `createSite`, `PUT /api/sites/:id/tree`) |
| Selection | 選択 | The Sites picked on the admin app's list to act on together (moving them to a Folder). It lives only in the SPA's memory and covers only the Sites in the list shown; it is never stored or sent as a unit (`selection`, `SelectionBar`) |

### Runtime

| Term | Japanese | What it refers to | Name in code |
|---|---|---|---|
| Backend | バックエンド | The bundle of parts whose implementation differs per runtime (the DB, where Objects are stored, admin authentication, serving the admin SPA, secrets and settings, scheduling cleanup). The shared code (routes, Commit, delivery) never touches D1 or R2 directly; it goes through the Backend. There is a Workers backend (D1 + R2) and a Bun backend (SQLite + files) | `Backend` (`src/backend/`), `c.var.backend` |

## Pairs that are easy to confuse

- **Site and Page**: a Site is the unit of upload; a Page is one HTML file within a Site
- **Folder and Directory**: a Folder is the organizing shelf in the admin app; a Directory is the path hierarchy within a Site
- **Backend and Worker**: the Worker is the program itself, running on Cloudflare Workers. The Backend is the bundle of parts handed to the shared code inside it, and the Workers backend is one of them
- **Source name and Source**: the Source name is the name of what was dropped; the Source is the text view of the body
- **Preview and Share link**: both are View tokens. They differ only in use and expiry (a Preview lasts up to 12 hours, a Share link 10 minutes from issue)

## Words not to use

| Don't use | Use instead | Japanese example | Reason |
|---|---|---|---|
| revision / edition (for a Version) | version | 版 → バージョン | Avoid coined expressions |
| draft | private | 下書き → 非公開 | A leftover from the original plan. Visibility has two values, published / private |
| temp link | share link | 共有リンク | One name for one thing |
| artifact | site | — | Easily confused with Claude's Artifacts and CI artifacts |
| page (meaning the unit of upload) | site | ページ → サイト | A Page is one HTML file within a Site |
| drop (as a type or variable name) | site, upload, etc. | — | Collides with the app's name |
