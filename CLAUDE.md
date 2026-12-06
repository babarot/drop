# drop

A home for HTML pages: each site is a file tree with versions, deployed to Cloudflare. People sign in through
Cloudflare Access; clients (the admin app) change sites only through the admin API (ADR-011).
Hono / React SPA (`app/`) / Cloudflare Workers + R2 + D1 with Drizzle, or Bun with SQLite and a folder (`drop serve`).

## Terminology

**Use the names in `docs/glossary.md`.** Use the same terms everywhere: code, comments, ADRs, commit messages
and conversation. In particular:

- The unit of upload is a **Site**. A **Page** is "one HTML file within a Site"
- The organizing shelf in the admin app is a **Folder**; the path hierarchy within a Site is a **Directory**
- Write "version", not "revision" or "edition"; write "share link", not "temp link"

When talking in Japanese, use the words in the glossary's Japanese column (for example バージョン, not 版).

When adding a new concept, update the glossary before the code.

## Layout

- `src/` — the Worker (Hono). `routes/api.ts` mounts the admin API (one module per resource in `routes/api/`), `routes/view.ts` is public delivery. `app.ts` holds
  all the routes, and the entry point (`index.ts` for Workers) sets up the Backend from `backend/` (the swappable
  parts: D1, R2, admin authentication and so on) and hands it over. `index.ts` routes by host: the MCP host
  goes to `mcp/` (the remote MCP server, its OAuth endpoints and one-time URLs, ADR-022), which calls the admin
  API in the same Worker
- `cli/` — `drop serve`, the development server (Bun. `pnpm serve`). It runs drop without Cloudflare
  (127.0.0.1 only. Authentication is a one-time URL, `src/backend/serve-auth.ts`)
- `app/src/` — the admin SPA (React, under `/sites/`. Only the admin, signed in through Cloudflare Access)
- `shared/` — definitions imported by both the Worker and the SPA (security settings, menus, theme and so on). The admin API's
  request and response schemas (`api.ts`) and its one client (`client.ts`) are here (ADR-016)
- `migrations/` — D1 migrations
- `docs/adr/` — records of design decisions. How to write them: `.claude/rules/adr.md`. Record a decision that spans the runtimes (the Worker/SSR in `src/`, the SPA in `app/src/`, `shared/` across both), including what is deliberately not shared.

## Commands

- Node, pnpm and Bun are pinned in `mise.toml` (`mise install`). CI installs them the same way
- `pnpm typecheck` / `pnpm lint` / `pnpm test` (test builds first, runs vitest on the Workers backend, and then
  runs the same tests on the Bun backend with `pnpm test:bun`. Requires Bun)
- `pnpm dev` starts it locally (port 8788)
- `mise run preview` serves this checkout with a throwaway data directory (port 8790) to check a change in the browser.
  It prints the admin login URL. `--dir ~/drop` creates a Site from each HTML file and subdirectory there

## Invariants

Breaking these breaks a security boundary. Read the relevant comments and ADRs before changing them.

- Uploaded HTML is always served with a CSP sandbox, and never with `allow-same-origin`
  (`shared/security.ts` is the single definition)
- A private Site and a nonexistent Site return the same 404
- A View token's signature is verified before its expiry is checked (the reverse order creates an existence
  oracle. ADR-002)
- `/api/*` requires the `X-Drop-Request: 1` header (CSRF defense, `src/middleware/csrf.ts`)
