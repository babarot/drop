# MCP

drop's MCP server lets AI clients such as Claude Code and Codex put pages on drop, read them, find
them and change them. It runs in the same Worker as the admin app, on a host of its own
(ADR-022), and a client connected to it can do everything the admin app can (ADR-023). To deploy
it, see [Running your own drop on Cloudflare](setup.md). The examples use `drop.example.com` for
drop and `drop-mcp.example.com` for the MCP server.

## Connecting a client

The server URL is `https://<MCP_HOST>/mcp`:

```sh
claude mcp add --transport http -s user drop https://drop-mcp.example.com/mcp
codex mcp add drop --url https://drop-mcp.example.com/mcp && codex mcp login drop
```

On the first connection the browser opens. Access asks you to sign in, then drop's consent page
names the client and what it will be able to do. Deny it if you did not just start connecting that
client yourself: anyone can send you a link to a consent page. Clients must support Client ID
Metadata Documents; there is no dynamic client registration.

Do the same on each machine. The config holds only the URL, so it can be kept in dotfiles (see
[Connect AI clients](setup.md#6-connect-ai-clients)); every machine signs in once and gets a grant
of its own.

### Clients other than local ones

The authorization code is sent only to loopback addresses, which covers Claude Code and Codex on
your machine. claude.ai's callback is refused unless you add it to `MCP_REDIRECT_ALLOWLIST`: every
claude.ai user presents the same client, so the consent page cannot tell your connection from one
someone else started and got you to approve.

## What a client can do

### Tools

Every tool that takes a site takes its id or its drop URL as you pasted it, including a share
link or a history preview URL. The server reads the URL without opening it (ADR-025).

| Tool | What it does | Kind |
|---|---|---|
| `search_sites` | Sites, newest first, by words in the title, the source name or the text of their pages, by folder, or by visibility. A site found by its pages' text says which page and gives a snippet | reads |
| `get_site` | A site's URL, current version and the paths of its files | reads |
| `list_versions` | A site's versions, newest first, with titles, dates and file counts | reads |
| `read_file` | One text file of a site, in the current version or an older one. `as: "text"` reads an HTML page as Markdown-like text in far fewer tokens | reads |
| `download_site` | A one-time URL that sends a version's files as a gzipped tar | reads |
| `list_folders` | The folders, in order, with how many sites each holds | reads |
| `create_site` | A new private site, from HTML passed in the call or from local files sent to a one-time URL | writes |
| `upload_site` | A new version of a site, on top of the version the client started from | writes |
| `delete_files` | A new version without some files; older versions keep them | writes |
| `restore_version` | An older version's content added as a new version; nothing is overwritten | writes |
| `move_sites` | Put sites in a folder, or take them out | writes |
| `create_folder`, `update_folder` | Create, rename or reorder folders | writes |
| `set_published` | Make a site public or private again | destroys |
| `share_link` | A link that lets anyone read a private site until it expires | destroys |
| `delete_folder` | Delete a folder; its sites become unfiled | destroys |
| `delete_site` | Delete a site with all its versions; this cannot be undone | destroys |

The kind is the tool's MCP annotation. A "destroys" tool cannot be undone or lets others read a
site, and its description tells the client to confirm with you first unless you asked for it.
Whether the client asks you before calling a tool is the client's setting, not drop's.

Apart from one HTML page or one text file, files do not pass through MCP: a tool returns a URL
that works once, and the client sends a gzipped tar (or one HTML file) to it with curl, or fetches
one from it. The file is the body of the request (`curl --data-binary`); a multipart form (`curl -F`)
is refused, since it would otherwise be stored as the page.

A change names the version it started from (`base`). If a newer version was saved in the meantime,
the change is refused, and the client reads the site again instead of overwriting the other
change.

### Skills

Beside its tools, the server serves skills (ADR-024): instructions that clients which read skills
load when a task needs them. Claude Code shows them as `/drop:<name>`. The tools work the same
without them.

| Skill | For |
|---|---|
| `write-page` | writing a page for drop, following its conventions (also served as `drop://llms.txt`) |
| `read-page` | reading a page given its URL, name or id, to summarize it, answer questions about it or review it |
| `find-site` | finding a site by what it says rather than by its name |
| `change-site` | editing a site, adding or removing files, or going back to an earlier version |
| `tidy-up` | finding sites no longer needed and deleting them or sorting them into folders, with a list shown first |
| `share` | issuing a share link, or publishing a site or making it private again |

### Searching by page text

`search_sites` (and the admin app's search box) finds a site when its title or source name
contains the query, or when one of its pages contains every word of it. Japanese works without
spaces: any part of a sentence of three characters or more is found.

The index is built apart from saving, by a scheduled task every minute (ADR-026), so a page saved
in the last minute or two may not be found yet. `indexing` in the result says how many sites the
index has not caught up with. The index holds up to 20 pages of a site and the first 100 KB of
each page.

## Revoking access

Removing someone from the Access policy stops new sign-ins, but clients that already connected keep
refreshing their tokens. To end those too, delete the person's grants and tokens from the OAuth KV
namespace (the key layout is that of `@cloudflare/workers-oauth-provider`):

```sh
{ npx wrangler kv key list --namespace-id <OAUTH_KV_ID> --remote --prefix "grant:someone@example.com:"; \
  npx wrangler kv key list --namespace-id <OAUTH_KV_ID> --remote --prefix "token:someone@example.com:"; } \
  | jq -s 'add | map(.name)' > keys.json
npx wrangler kv bulk delete --namespace-id <OAUTH_KV_ID> --remote keys.json
```

To revoke one machine's client only, delete only the grant whose value names that client, and the
tokens whose keys carry that grant's id.
