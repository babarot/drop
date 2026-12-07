# drop

A home for the HTML pages you and your AI tools make. Each site is a file tree
with versions: drop shows it in the browser, sandboxed, with history and diffs,
and keeps it private until you publish or share it.

drop runs on Cloudflare (Workers, D1 and R2), so sites can be opened,
published or shared on the web. Sites are put on it through its admin API. The
admin app (`/sites`) is one client of it: drop files, a directory or a zip into
the browser to create a site or a new version of one. AI clients such as Claude
Code are another, through drop's MCP server: they create sites, read them and
send new versions, so a page an agent made lands on drop instead of in a chat.

drop keeps no credentials of its own. You sign in through Cloudflare Access,
and an AI client gets a token only after you approve it in the browser.

To try drop without Cloudflare, `pnpm serve` runs the same drop on your
machine; see [Running drop on your machine](#running-drop-on-your-machine).

## Running your own instance on Cloudflare

Fork the repository, create a D1 database and an R2 bucket, put Cloudflare
Access in front of the admin app, set a few repository variables and push to
`main`: GitHub Actions tests, migrates and deploys. drop also needs one free
Cron Trigger in the account (Workers Free allows 5). The steps, with example
values, are in [docs/setup.md](docs/setup.md).

## MCP

drop's MCP server runs on a host of its own, in the same Worker (ADR-022). An
AI client connected to it can do everything the admin app can (ADR-023):
search sites by title or by the text of their pages, read pages as text,
create and change sites, restore versions, organize folders, publish, share
and delete. Beside its tools it serves skills that tell clients how to write,
read, find, change, tidy up and share pages (ADR-024).

```sh
claude mcp add --transport http -s user drop https://drop-mcp.example.com/mcp
```

The first connection signs you in through Access in the browser and asks you
to approve the client. There is no token to copy, so the same command (or the
same entry in your dotfiles) sets up any machine. The tools, the skills,
other clients and revoking access are in [docs/mcp.md](docs/mcp.md).

## Running drop on your machine

`pnpm serve` (`bun cli/main.ts serve [--port N] [--no-open] [--seed DIR]`) runs
the same drop on `127.0.0.1` (default port 8789), with SQLite and a folder for
files instead of D1 and R2, and no account. It is for trying drop before
setting up Cloudflare and for checking a change while developing it
(`mise run preview`). It has no MCP server.

It opens a one-time URL that logs the browser in to its admin app (it prints it
too; `--no-open` only prints it). `--seed DIR` makes a site from each HTML file
and subdirectory of `DIR`.

It keeps its SQLite database, stored files and secrets in
`$XDG_DATA_HOME/drop/` (`~/.local/share/drop/`); set `DROP_DATA_DIR` to use
another directory.

## Design principles

- Two namespaces. URLs are split into a public namespace and a protected one.
  `/p/:id` (and `/llms.txt`) is public: anyone who knows the URL can open a
  published site, and a private site answers the same 404 as a missing one
  unless the request carries a valid view token.
  `/sites` (the admin app) and `/api/*` belong to the admin: the Worker
  answers `/api/*` only for someone Cloudflare Access let through, and the
  admin app works only through `/api/*`. The MCP server lives on another host
  and reaches the API in the Worker with its client's scopes.
- A visitor's world is flat. To a visitor, `/p/:id` is a self-contained page
  with no parent and no siblings: the public side shows no link to the list, no
  navigation to other sites, nothing that hints at a collection (such as "1 of
  n"), and no folders. Sharing a site by its UUID URL relies on sites being
  unreachable from one another; telling someone about one site must not give
  them a way to the others. Visitors get no bar at all, only the site in an
  iframe.
- Only the admin sees the collection. The list, uploads and folders live in
  `/sites`. Admin UI on a public page (the bar in the shell) is rendered only
  when the server has verified the admin's sign-in (the Access cookie),
  never on the mere presence of a cookie.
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
pnpm serve        # drop on 127.0.0.1 with SQLite (see above)
```

Design decisions are recorded in `docs/adr/`, and the vocabulary used in code
and docs is in `docs/glossary.md`. Deploying is in `docs/setup.md`, and the
MCP server in `docs/mcp.md`.

## License

MIT
