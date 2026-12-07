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

`wrangler.toml` in the repository is neutral: it has no domain and placeholder
ids, and it is what local development and the tests use. A deployment builds
its own config, `wrangler.deploy.json`, from variables (`scripts/deploy-config.ts`,
ADR-005), and the GitHub Actions workflow does that for you.

1. Fork the repository.
2. Create the database and the bucket:

   ```sh
   npx wrangler d1 create drop-db     # note the database id
   npx wrangler r2 bucket create drop-files
   ```

3. Set the secret that signs view tokens, at least 32 random characters:

   ```sh
   npx wrangler secret put PREVIEW_SECRET
   ```

4. In Cloudflare Zero Trust, add a self-hosted Access application for the admin
   app and the API: destinations `<DROP_DOMAIN>/sites` and `<DROP_DOMAIN>/api`,
   with a policy that allows you. The rest of the domain (`/p/`, where sites
   are served) must stay outside Access. Note its AUD tag. In the application's
   cookie settings, turn on HttpOnly and set SameSite to Strict, and leave the
   path restriction off: drop recognizes you on `/p/` by that cookie, and the
   Worker cannot check these settings for you (ADR-021). To call the API from a
   script, also allow an Access service token in the policy.
5. In the fork's settings, add the repository variables and secrets:

   | Variable | Value |
   |---|---|
   | `DROP_DOMAIN` | the host name to serve on (a custom domain on Cloudflare) |
   | `D1_DATABASE_ID` | the id from `wrangler d1 create` |
   | `ACCESS_TEAM_DOMAIN` | your team domain, `<team>.cloudflareaccess.com` |
   | `ACCESS_AUD` | the AUD tag from step 4 |
   | `WORKER_NAME`, `D1_DATABASE_NAME`, `R2_BUCKET` | optional, if you chose other names |

   Secrets: `CLOUDFLARE_API_TOKEN` (with permission to edit Workers, D1 and R2)
   and `CLOUDFLARE_ACCOUNT_ID`. The deploy job runs in the `production`
   environment, so put them there and limit its deployment branches to `main`
   (repository secrets also work, but every job can read those).
6. Push to `main`. The workflow runs the tests, applies the D1 migrations and
   deploys. Without `D1_DATABASE_ID` it only runs the tests.

To deploy from your machine instead, export the same variables and run
`pnpm deploy:worker` (apply new migrations first with
`npx wrangler d1 migrations apply DB --remote --config wrangler.deploy.json`
after `pnpm deploy:config`).

## MCP

drop's MCP server runs on a host of its own, in the same Worker (ADR-022). An
AI client connected to it can do everything the admin app can (ADR-023):
search, create, change, download and restore sites, read and delete their
files, organize folders, publish a site or make it private, issue share links,
and delete sites. Deleting a site cannot be undone, and publishing or sharing
lets others read it: the tools marked destructive are the ones a client should
ask you about first, and whether it does is your client's setting. Apart from
one HTML page or one text file, files are not sent through MCP: a tool returns
a URL that works once, and the client sends a gzipped tar (or one HTML file) to
it with curl, or fetches one from it.

Beside its tools, the server serves skills (ADR-024): how to write a page for
drop, read one, find one, change a site, tidy up and share, for clients that read skills
(Claude Code shows them as `/drop:write-page` and so on). The tools work the
same without them.

Paste a page's URL and the client can read it, private or public: every tool
that takes a site also takes its drop URL, which the server reads without
opening it (ADR-025). `read_file` returns a page as it is, or with
`as: "text"` as Markdown-like text, which costs far fewer tokens for a
document. `search_sites` (and the admin app's search box) finds sites by the
text of their pages too, Japanese included; a page saved in the last minute
or two may not be found yet (ADR-026).

### Setting it up

1. Create a KV namespace for the OAuth state:

   ```sh
   npx wrangler kv namespace create drop-oauth   # note the id
   ```

2. In Cloudflare Zero Trust, add a second self-hosted Access application whose
   destination is only `<MCP_HOST>/authorize`, with a policy that allows the
   people who may connect. The rest of the MCP host must stay outside Access.
   Note its AUD tag.
3. Add these variables besides the ones above, then deploy:

   | Variable | Value |
   |---|---|
   | `MCP_HOST` | the MCP server's host name, other than `DROP_DOMAIN` |
   | `OAUTH_KV_ID` | the id from step 1 |
   | `ACCESS_MCP_AUD` | the AUD tag from step 2 |
   | `MCP_REDIRECT_ALLOWLIST` | optional: more redirect URIs clients may use, comma separated |

   Without `MCP_HOST` none of this is deployed.

Clients are sent the authorization code only on loopback addresses, which
covers Claude Code and Codex on your machine. claude.ai's callback is not
allowed unless you add it to `MCP_REDIRECT_ALLOWLIST`: every claude.ai user
presents the same client, so the consent page cannot tell your connection from
one someone else started and got you to approve.

### Connecting a client

The server URL is `https://<MCP_HOST>/mcp`.

```sh
claude mcp add --transport http -s user drop https://mcp.example.com/mcp
codex mcp add drop --url https://mcp.example.com/mcp && codex mcp login drop
```

On the first connection the browser goes through Access, then a consent page
that names the client and what it will be able to do. Deny it if you did not
just start connecting that client yourself. Clients must support Client ID
Metadata Documents; there is no dynamic client registration.

### Revoking access

Removing someone from the Access policy stops new sign-ins, but clients that
already connected keep refreshing their tokens. To end those too, delete the
person's grants and tokens from the OAuth KV namespace (the key layout is that
of `@cloudflare/workers-oauth-provider`):

```sh
{ npx wrangler kv key list --namespace-id <OAUTH_KV_ID> --remote --prefix "grant:someone@example.com:"; \
  npx wrangler kv key list --namespace-id <OAUTH_KV_ID> --remote --prefix "token:someone@example.com:"; } \
  | jq -s 'add | map(.name)' > keys.json
npx wrangler kv bulk delete --namespace-id <OAUTH_KV_ID> --remote keys.json
```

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
and docs is in `docs/glossary.md`.

## License

MIT
