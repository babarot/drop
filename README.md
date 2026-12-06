# drop

A home for the HTML pages you and your AI tools make. Each site is a file tree
with versions: drop shows it in the browser, sandboxed, with history and diffs,
and keeps it private until you publish or share it.

drop runs on Cloudflare (Workers, D1 and R2), so sites can be opened,
published or shared on the web. Sites are put on it through its admin API. The
admin app (`/sites`) is one client of it: drop files, a directory or a zip into
the browser to create a site or a new version of one. The `drop` CLI is
another: log in once, then create, download and upload sites from the terminal,
so an AI tool can publish what it made.

## Quick start

```sh
drop auth login --url https://drop.example.com   # approve this CLI in the browser
drop site create ./my-page                       # prints the site's URL
drop site download my-page ./work                # edit the files in ./work, then
drop site upload ./work
```

To try drop without Cloudflare, `drop serve` runs the same drop on your
machine; see [Running drop on your machine](#running-drop-on-your-machine).

## Running your own instance on Cloudflare

`wrangler.toml` in the repository is neutral: it has no domain and a placeholder
D1 id, and it is what local development and the tests use. A deployment builds
its own config, `wrangler.deploy.json`, from variables (`scripts/deploy-config.ts`,
ADR-005), and the GitHub Actions workflow does that for you.

1. Fork the repository.
2. Create the database and the bucket:

   ```sh
   npx wrangler d1 create drop-db     # note the database id
   npx wrangler r2 bucket create drop-files
   ```

3. Set the Worker secrets, each at least 32 random characters: the admin
   token, the secret that signs the admin's session, and the secret that signs
   view tokens.

   ```sh
   npx wrangler secret put DROP_ADMIN_TOKEN
   npx wrangler secret put DROP_SESSION_SECRET
   npx wrangler secret put PREVIEW_SECRET
   ```
4. In the fork's settings, add the repository variables and secrets:

   | Variable | Value |
   |---|---|
   | `DROP_DOMAIN` | the host name to serve on (a custom domain on Cloudflare) |
   | `D1_DATABASE_ID` | the id from `wrangler d1 create` |
   | `WORKER_NAME`, `D1_DATABASE_NAME`, `R2_BUCKET` | optional, if you chose other names |

   Secrets: `CLOUDFLARE_API_TOKEN` (with permission to edit Workers, D1 and R2)
   and `CLOUDFLARE_ACCOUNT_ID`. The deploy job runs in the `production`
   environment, so put them there and limit its deployment branches to `main`
   (repository secrets also work, but every job can read those).
5. Push to `main`. The workflow runs the tests, applies the D1 migrations and
   deploys. Without `D1_DATABASE_ID` it only runs the tests.

To deploy from your machine instead, export the same variables and run
`pnpm deploy:worker` (apply new migrations first with
`npx wrangler d1 migrations apply DB --remote --config wrangler.deploy.json`
after `pnpm deploy:config`).

## The CLI

Download the archive for your platform from the
[releases](https://github.com/babarot/drop/releases) and put `drop` on your
`PATH`. With Nix, the package is in
[babarot/nur-packages](https://github.com/babarot/nur-packages) (`drop`).

From the repository, run it with `pnpm cli <command>`, or build a single
binary with `pnpm build:cli` (written to `dist/drop`).

| Command | What it does |
|---|---|
| `drop auth login [--url U] [--scopes read,write,publish]` | Log in from the browser: the admin app asks you to approve this CLI, and the CLI keeps its own token. |
| `drop auth logout`, `drop auth status` | Forget the token, or show which drop and token commands use. |
| `drop site create <path>` | Make a site from an HTML file or a directory, and print its URL. |
| `drop site upload [<site>] <path> [--base N \| --force]` | Change a site with a file (its entry page) or a directory. |
| `drop site view <site>`, `drop site list` | Show a site, or list them (`--folder`, `--query`). |
| `drop site download <site> [<dir>]` | Fetch a site's files and the version they come from. |
| `drop site move <site> <folder>` | Put a site in a folder (`unfiled` to take it out). |
| `drop site publish <site>`, `unpublish`, `share` | Make a site public or private, or issue a share link. |
| `drop folder list`, `create`, `rename`, `delete` | Manage folders. |
| `drop version` | Print the version of the binary. |

`<site>` is a site's id or its source name. Every site and folder command
takes `--url` (else `DROP_URL`, else the drop you logged in to last, else
`drop serve` on this machine) and `--json`, which prints the API's response.
`DROP_TOKEN` overrides the stored token.

An upload names the version it was made on, and drop refuses it if someone saved
a newer one meanwhile. `drop site download` and `drop site create` (from a
directory) leave a hidden `.drop-site.json` in the directory with the site and
its version, and `drop site upload` reads it; for a single file, pass `--base N`. A download goes
into a new or empty directory (by default one named after the site).
`--force` overwrites the latest version instead. Hidden files are never sent.

Each CLI login is a separate token you can revoke in the admin app (the menu,
then client tokens). `drop serve` also gives the CLI on the same machine a
token of its own, so no login is needed there. Credentials are kept in
`$XDG_CONFIG_HOME/drop/credentials.json`, readable only by you.

## MCP

`drop mcp` runs an MCP server on stdio with the CLI's login, for agents such as
Claude Code and Codex. Its tools create, upload, get, list, download and move
sites, and pass local files by path. It has no tool that deletes, publishes or
makes a site private: those are left to you, in the admin app or the CLI.

```sh
claude mcp add drop -- drop mcp
```

Without a login, the first tool call opens the browser login with `read` and
`write` only, and returns the approval page for you to open if the browser did
not.

## Running drop on your machine

`drop serve [--port N]` runs the same drop on `127.0.0.1` (default port 8789),
with SQLite and a folder for files instead of D1 and R2, and no account. It is
for trying drop before setting up Cloudflare, for checking a change while
developing it (`mise run preview`), or for using drop on one machine only. It
is not part of using a hosted drop.

It opens a one-time URL that logs the browser in to its admin app (it prints
it too; `--no-open` only prints it). The CLI on
the same machine talks to it without `drop auth login`, with a token
`drop serve` keeps for it.

`drop serve` keeps its SQLite database, stored files and secrets in
`$XDG_DATA_HOME/drop/` (`~/.local/share/drop/`); set `DROP_DATA_DIR` to use
another directory.

## Design principles

- Two namespaces. URLs are split into a public namespace and a protected one.
  `/p/:id` (and `/llms.txt`) is public: anyone who knows the URL can open a
  published site, and a private site answers the same 404 as a missing one
  unless the request carries a valid view token.
  `/sites` (the admin app) and `/api/*` belong to the admin: the Worker
  answers `/api/*` only for the admin's token or its session, and the admin
  app works only through `/api/*`.
- A visitor's world is flat. To a visitor, `/p/:id` is a self-contained page
  with no parent and no siblings: the public side shows no link to the list, no
  navigation to other sites, nothing that hints at a collection (such as "1 of
  n"), and no folders. Sharing a site by its UUID URL relies on sites being
  unreachable from one another; telling someone about one site must not give
  them a way to the others. Visitors get no bar at all, only the site in an
  iframe.
- Only the admin sees the collection. The list, uploads and folders live in
  `/sites`. Admin UI on a public page (the bar in the shell) is rendered only
  when the server has verified the admin's credential (the admin token or
  its session), never on the mere presence of a cookie.
- Defend the API, not the hosted HTML's network access. Hosted HTML may
  legitimately fetch external APIs (visualization demos and the like), so drop
  does not add `connect-src 'none'`. Instead `/api/*` requires the
  `X-Drop-Request: 1` header, which forces a CORS preflight from any other
  origin that the Worker never approves, and rejects a mismatched `Origin`
  (sandboxed HTML sends `Origin: null`).

## Development

Node, pnpm and Bun come from `mise.toml`: run `mise install` first.

```sh
pnpm install
pnpm dev          # Workers locally (wrangler dev) on port 8788
pnpm typecheck
pnpm lint
pnpm test         # the suite on the Workers backend, then on the Bun backend (needs Bun)
pnpm build:cli    # single binary in dist/drop
```

Design decisions are recorded in `docs/adr/`, and the vocabulary used in code
and docs is in `docs/glossary.md`.

## License

MIT
