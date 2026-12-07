# Running your own drop on Cloudflare

This walks through deploying drop to your own Cloudflare account, with its MCP server, and
connecting AI clients to it from any machine. The example values below are placeholders: use your
own domain, team and ids.

| Placeholder | Example | What it is |
|---|---|---|
| `DROP_DOMAIN` | `drop.example.com` | where the admin app is and sites are served |
| `MCP_HOST` | `drop-mcp.example.com` | where the MCP server is; another host of the same Worker |
| `ACCESS_TEAM_DOMAIN` | `example-team.cloudflareaccess.com` | your Cloudflare Zero Trust team domain |
| your email | `you@example.com` | the person Access lets in |

Both hosts are custom domains of one Worker, so the zone (`example.com`) must be on Cloudflare.

## What you need

- A Cloudflare account with the zone of your domain, and Cloudflare Zero Trust (the free plan is
  enough).
- One free Cron Trigger in the account. drop uses one, every minute, to build the index for
  searching pages by their text (ADR-026). Workers Free allows 5 per account, counting every
  schedule of every Worker; a deploy fails with code 10072 when they are all taken.
- A GitHub fork of this repository, to deploy from GitHub Actions. You can also deploy from your
  machine (see [Deploying from your machine](#deploying-from-your-machine)).
- R2 enabled on the account. On a new account, open R2 in the dashboard and complete its
  subscription first (the free tier needs it too), or creating the bucket fails.
- Node, pnpm and Bun from `mise.toml` (`mise install`), to run `wrangler` below.

## 1. Create the storage

```sh
npx wrangler d1 create drop-db                 # note the database id
npx wrangler r2 bucket create drop-files
npx wrangler kv namespace create drop-oauth    # note the id; only for the MCP server
```

Other names work too; then set `D1_DATABASE_NAME` and `R2_BUCKET` in step 4.

## 2. Set the Worker's secret

`PREVIEW_SECRET` signs the tokens that let a browser view a private site. Use at least 32 random
characters:

```sh
openssl rand -base64 48 | npx wrangler secret put PREVIEW_SECRET
```

If the Worker does not exist yet, wrangler offers to create it. The secret goes to the Worker named
in `wrangler.toml`, `drop`. If you set `WORKER_NAME` in step 4, add `--name <WORKER_NAME>` here,
or the deployed Worker has no secret and private sites cannot be previewed or shared.

## 3. Put Cloudflare Access in front of the admin

In Cloudflare Zero Trust, under Access, add two self-hosted applications. Each gets a policy that
allows you (for example, an Include rule on the email `you@example.com`).

1. The admin app and its API:
   - Destinations: `drop.example.com/sites` and `drop.example.com/api`. The rest of the domain
     (`/p/`, where sites are served) must stay outside Access, or visitors could not open
     published sites.
   - Cookie settings: turn on HttpOnly, set SameSite to Strict, and leave the path restriction off.
     drop recognizes you on `/p/` by this cookie, and the Worker cannot check these settings for
     you (ADR-021).
   - Note its Application Audience (AUD) tag: this is `ACCESS_AUD`.
2. The MCP server's sign-in, only if you want the MCP server:
   - Destination: only `drop-mcp.example.com/authorize`. The rest of the MCP host must stay
     outside Access; clients reach `/mcp` and the OAuth endpoints with tokens of their own.
   - Note its AUD tag: this is `ACCESS_MCP_AUD`.

To call the admin API from a script without a browser, also allow an Access service token in the
first application's policy.

## 4. Configure the fork

In the fork's settings, under Secrets and variables, then Actions, add these variables:

| Variable | Example | |
|---|---|---|
| `DROP_DOMAIN` | `drop.example.com` | required |
| `D1_DATABASE_ID` | the id from step 1 | required; without it the workflow only runs the tests |
| `ACCESS_TEAM_DOMAIN` | `example-team.cloudflareaccess.com` | required |
| `ACCESS_AUD` | the AUD tag of the first application | required |
| `MCP_HOST` | `drop-mcp.example.com` | for the MCP server; without it none of the MCP server is deployed |
| `OAUTH_KV_ID` | the KV id from step 1 | with `MCP_HOST` |
| `ACCESS_MCP_AUD` | the AUD tag of the second application | with `MCP_HOST` |
| `MCP_REDIRECT_ALLOWLIST` | | optional; see [Clients other than local ones](mcp.md#clients-other-than-local-ones) |
| `WORKER_NAME`, `D1_DATABASE_NAME`, `R2_BUCKET` | | optional, if you chose other names |

And these secrets:

| Secret | |
|---|---|
| `CLOUDFLARE_API_TOKEN` | an API token that can deploy the Worker to your zone and edit D1. The "Edit Cloudflare Workers" template with D1 Edit added covers it |
| `CLOUDFLARE_ACCOUNT_ID` | your account id |

The deploy job runs in the `production` environment: put the secrets there and limit its
deployment branches to `main`. Repository secrets also work, but every job can read those.

None of the variables is a secret. `scripts/deploy-config.ts` turns them into
`wrangler.deploy.json`, the config that is deployed (ADR-005); `wrangler.toml` in the repository
stays neutral, with no domain and placeholder ids, for local development and the tests.

## 5. Deploy

Push to `main`. The workflow runs the tests, applies the D1 migrations and deploys the Worker with
both custom domains and the cron. Every later push to `main` deploys again.

Then check:

1. Open `https://drop.example.com/sites`. Access asks you to sign in, then the admin app opens.
2. Drop an HTML file on it. It becomes a private site; open it from its card.
3. If you set up the MCP server, connect a client (next section).

## 6. Connect AI clients

Each machine adds the server to its client once; nothing about it is stored in this repository or
needs copying between machines. On each machine:

```sh
claude mcp add --transport http -s user drop https://drop-mcp.example.com/mcp
```

The next time Claude Code uses drop, the browser opens: Access asks you to sign in, then drop's
consent page names the client and what it will be able to do. Allow it only if you just started
connecting that client yourself. Every machine and every client gets a grant of its own, so you
can revoke one without the others. See [MCP](mcp.md) for the other clients, what the tools do and
how to revoke a client.

To keep the setup in a dotfiles repository instead, put the server in Claude Code's user config,
or in a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "drop": { "type": "http", "url": "https://drop-mcp.example.com/mcp" }
  }
}
```

The URL is the only thing to keep: there is no token in the config. Each machine still signs in
once in the browser.

## Deploying from your machine

Export the same variables, and `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` if wrangler is not
logged in, then:

```sh
pnpm deploy:config      # writes wrangler.deploy.json
npx wrangler d1 migrations apply DB --remote --config wrangler.deploy.json
pnpm deploy:worker
```

## When a deploy fails

- `This account has reached the Workers Free limit of 5 cron triggers` (code 10072): the Worker was
  uploaded, but its cron was not registered, so searching by page text never catches up. Remove a
  Cron Trigger you do not use from another Worker (its Settings, then Trigger Events), then run the
  deploy again.
- `deploy config: ... is not set` or `... is not a ...`: a variable in step 4 is missing or
  malformed. The deploy stops before anything is changed.
