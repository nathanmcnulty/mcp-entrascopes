# mcp-entrascopes

A small, read-only [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for querying published Microsoft Entra first-party application scope metadata.

It is inspired by [EntraScopes](https://entrascopes.com/) and exposes the underlying scope information in a bounded, agent-friendly form.

It is designed for questions such as:

- Which Microsoft first-party applications publish `Application.Read.All` for Microsoft Graph?
- What scopes are associated with a known application (client) ID?
- Which applications publish a particular reply/redirect URI or target a known API URI?
- Which delegated scopes were added or removed in the latest ROADtools dataset revision?
- Is an application marked as a public client or a member of a family of client IDs (FOCI)?

> [!IMPORTANT]
> Results are **not tenant state**. They do not prove that an application exists in a tenant, that an administrator granted consent, or that a token can obtain a listed scope. Verify tenant-specific grants separately with appropriately authorized Microsoft Graph queries.

## Why an MCP server instead of a skill?

The primary dataset is several megabytes and changes over time. A skill would either embed a stale snapshot or spend model context searching raw JSON. This server keeps retrieval and indexing outside the model, returns bounded structured results, caches upstream data, and exposes its provenance with every answer.

## Tools

| Tool | Purpose |
| --- | --- |
| `search_entra_applications` | Search by application name/ID, delegated scope, resource name/ID/API URI, reply URI, FOCI status, or public-client status. |
| `get_entra_application` | Return filtered, paginated scope metadata for one exact application ID. |
| `compare_entrascopes_scope_history` | Compare scope additions and removals between immutable ROADtools revisions. |
| `get_entrascopes_data_status` | Report source URLs, fetch time, cache state, and record counts; optionally refresh. |

Search responses are capped at 50 applications and support `offset` pagination. Exact-application responses return 25 resource grants by default, can return up to 100, and also support `offset`. Exact scope matching is the default; use `scope_match: "contains"` only when discovery is intended. Full redirect-URI arrays are omitted unless `include_redirect_uris` is true.

Resource matching understands display names, application IDs, identifier URIs supplied by the upstream data, and a small set of documented built-in aliases for Microsoft Graph, Azure Resource Manager, and Microsoft Defender for Endpoint. Aliases are lookup conveniences and do not assert the valid audience for every API version.

The upstream `scopes` values are reported as delegated OAuth scope claims (`scp`). The server does not reinterpret them as application roles (`roles`) or claim that either permission type is currently valid; accuracy remains bounded by the published source data.

Historical comparison defaults to the latest two ROADtools commits that changed `firstpartyscopes.json`. Results include both commit SHAs and a GitHub comparison URL, and can be filtered by application, resource/API URI, scope, or change direction. Optional `base_ref` and `head_ref` values must be full commit SHAs, keeping reports reproducible; `refresh: true` bypasses the normal history cache. These diffs identify published metadata changes; they do not prove that Microsoft issues or accepts the corresponding claim in a live token.

## Requirements

- Node.js 24 or later
- Network access to GitHub raw content when the cache is empty or refreshed
- No Microsoft identity, Graph permission, secret, or tenant access

## Install and run

### From a clone

```powershell
git clone https://github.com/nathanmcnulty/mcp-entrascopes.git E:\mcp-entrascopes
Set-Location E:\mcp-entrascopes
npm ci
npm run build
codex mcp add entrascopes -- node E:\mcp-entrascopes\dist\index.js
```

Restart the Codex client after adding the server. The Codex desktop app, CLI, and IDE extension share the same host MCP configuration.

### Directly from GitHub with npm

```powershell
codex mcp add entrascopes -- npx -y github:nathanmcnulty/mcp-entrascopes
```

The package is prepared for npm publication but is not claimed to be published in the npm registry.

Other MCP clients can launch `node dist/index.js` over stdio.

### First query in Codex

After restarting Codex, ask it to use the `entrascopes` MCP tools. The following
prompts describe a synthetic example; the made-up ID and scope are not values
from ROADtools and will not match the published dataset:

1. Ask: `Search for the application named Contoso Demo Agent.` Use
   `search_entra_applications` with `{"query":"Contoso Demo Agent"}`. A real
   search returns candidate app IDs and the dataset provenance; this fabricated
   name returns no result against the normal published dataset.
2. To inspect a known app, call `get_entra_application` with its exact
   `app_id`, for example `11111111-1111-4111-8111-111111111111`. Search is for
   discovery; exact ID lookup is for the selected app. Add `resource` or `scope`
   to filter its published grants. Scope matching is exact by default; set
   `scope_match` to `contains` only to discover partial matches.
3. Ask `get_entrascopes_data_status` for the current dataset's source URLs,
   fetch time, cache origin, and counts. Ask
   `compare_entrascopes_scope_history` separately to compare published changes
   between immutable ROADtools revisions. History is not the current snapshot;
   it reports the base and head commit SHAs. For a reproducible comparison,
   provide distinct full 40-character `base_ref` and `head_ref` SHAs.

For a successful lookup against the normal dataset, replace the fabricated
search name with an app name you expect in the published data, then copy the
returned `appId` into the exact lookup. Do not use the example ID or scope as
real metadata.

For identity-first searches, add `"compact": true` to return app IDs, names,
and client flags with the same pagination and dataset provenance. Compact rows
keep matching grant evidence when you filter by scope or resource and matching
redirect evidence when you filter by redirect URI. Scope and resource must
match the same grant. Pass `nextOffset` as `offset` with the same search arguments
to continue. Look up the exact `app_id` for grant details and set
`include_redirect_uris: true` when you need the published redirect URI list.

An empty search (`totalMatches: 0`) means no matching published metadata was
found for those filters. Check spelling and filters, then use a broader search;
it does not establish whether an app exists in a tenant. If a call returns an
MCP error, check that the server is configured and restarted, then call the
status tool. A source or cache loading error needs the configured source/cache
corrected before retrying; a malformed search input should be corrected and
resent. Search requires at least one criterion. The exact `app_id` must be a
GUID. The search `query` and `resource` fields can match partial application and
resource IDs, respectively. History refs must be full commit SHAs. A valid
empty dataset is distinct from a failed dataset load and has zero application
counts in status.

The server reports upstream-published delegated OAuth scope metadata (`scp`).
Neither a listed scope nor a published history change proves tenant consent,
application presence in a tenant, or token issuance/acceptance. Verify tenant
state separately using authorized tenant-specific data.

If the clone path contains spaces, quote it in both PowerShell commands, for
example:

```powershell
git clone https://github.com/nathanmcnulty/mcp-entrascopes.git "E:\work tools\mcp-entrascopes"
Set-Location "E:\work tools\mcp-entrascopes"
npm ci
npm run build
codex mcp add entrascopes -- node "E:\work tools\mcp-entrascopes\dist\index.js"
```

Restart Codex after changing the MCP configuration.

## Data and caching

The server lazily downloads:

1. [`firstpartyscopes.json`](https://github.com/dirkjanm/ROADtools/blob/master/roadtx/roadtools/roadtx/firstpartyscopes.json) from ROADtools as the required scope dataset.
2. [`resources.json`](https://github.com/f-bader/entrascopes.com/blob/main/resources.json) from EntraScopes for optional resource display-name enrichment.

EntraScopes periodically copies the ROADtools scope file into its website repository. This server reads the MIT-licensed ROADtools source directly, while retaining EntraScopes resource-name enrichment and attribution.

The default cache lifetime is 60 minutes. If a refresh fails and an older cache exists, the server returns the stale cache and marks the result `cache-stale`. The cache is stored under `%LOCALAPPDATA%\mcp-entrascopes` on Windows or `~/.cache/mcp-entrascopes` elsewhere.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `ENTRASCOPES_CACHE_TTL_MINUTES` | `60` | Cache freshness interval; `0` refreshes on each request. |
| `ENTRASCOPES_CACHE_DIR` | OS cache directory | Override the cache directory. |
| `ENTRASCOPES_SCOPES_URL` | ROADtools raw URL | Override the required scope dataset URL. |
| `ENTRASCOPES_RESOURCES_URL` | EntraScopes raw URL | Override the optional resource-name dataset URL. |
| `GITHUB_TOKEN` | unset | Optional token for a higher GitHub API rate limit when resolving ROADtools revision history. |

Dataset URLs are process configuration only; MCP tool callers cannot supply arbitrary URLs.

## Provenance and licensing

This repository contains server code only and does not redistribute either dataset. ROADtools is MIT-licensed. The EntraScopes repository did not declare a repository license when this project was created, so its data is fetched from the publisher at runtime and remains subject to the upstream project's terms. The Unlicense in this repository applies only to this repository's code.

This project is an independent integration and is not affiliated with or endorsed by the EntraScopes, ROADtools, or Microsoft maintainers.

## Development

```powershell
npm ci
npm run check
npm test
npm run build
npm pack --dry-run
```

Tests use the existing TypeScript compiler to emit source and tests into `.test-dist`, then run the compiled tests with Node's built-in test runner. `npm test` clears this directory first; `npm run clean:test` removes it separately. The production build still emits only source into `dist`.

The server uses the MCP TypeScript SDK v2 and stdio transport. Never write logs to stdout because stdout is the MCP protocol channel; operational messages go to stderr.

## Security

See [SECURITY.md](SECURITY.md). The server has no tenant credentials and makes only read-only HTTP GET requests to its configured dataset URLs. Review custom URL overrides before use because they change the server's network trust boundary.
