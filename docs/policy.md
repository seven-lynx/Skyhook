# Fetch and storage policy

Status: **reference** - the fetch-time guards, the terms flag, and the limits on
what Skyhook stores.

Skyhook is a single-user, private curation tool. The rules below are the default
behaviour of the fetcher and the staging layer; they are not legal advice, and a
site's terms or a jurisdiction can impose stricter limits.

## Fetching

`robots.txt` gates fetching, not storage. Each origin is fetched once per run and
its rules are matched by longest path (Allow wins a tie):

| Response | Decision |
|---|---|
| `2xx` with rules | follow the matching Allow / Disallow for the configured user agent |
| `4xx` | may proceed; there is no robots policy to apply |
| `5xx` or a network error | complete disallow; the fetch is blocked |

An `Allow` is not permission to cache, mine, or republish. `refetch` runs this
gate before every page it downloads, and records a restricted host or a
disallowed path in its checkpoint as a skip with its reason, so a resumed run
does not ask again. Skyhook never logs in, never uses the user's accounts or
cookies, and never bypasses a paywall or an anti-bot challenge. Discovery and
enrichment identify the crawler with `userAgent` and rate-limit their requests.

## Restricted hosts

Hosts whose terms forbid automated access are flagged `tos_restricted` on the
staged row. They are not fetched, health-checked, or enriched unless the owner
sets `fetchPolicy.allowTosRestricted` to `true`; even then `robots.txt` still
applies. Open a restricted link in a browser yourself instead.

Default restricted hosts:

`linkedin.com`, `facebook.com`, `instagram.com`, `x.com`, `twitter.com`,
`tiktok.com`, `threads.net`

## Store limits

| Field | Limit |
|---|---|
| `url` | the fetch URL as supplied; never rewritten to a compare key |
| `canonical_url` | the page's `rel=canonical` hint, recorded beside the fetch URL |
| `title` | stored with attribution |
| `description` | a short private excerpt, capped at `fetchPolicy.excerptMaxChars` (default 300 characters) |
| `og_image_url` | the image URL only; no copy is re-hosted (the stored field is a URL) |
| full article body | never stored |
| identifiers and dates | URL, site, author, published and fetched times are stored as facts |

Excerpts are private to the one owner, attributed and deep-linked to the source.
The default does not publish, share, or export them; a public export or read-only
link is distribution and needs a fresh review. Delete a source and all derived
fields on takedown or on request, and cap excerpt retention.

## Config

All keys live under `fetchPolicy` in `skyhook.config.json` (and `DEFAULTS` in
`src/config.js`):

| Key | Default | Effect |
|---|---|---|
| `respectRobots` | `true` | gate each fetch with `robots.txt` |
| `robotsMaxBytes` | `512000` | cap on the parsed `robots.txt` body (500 KiB) |
| `tosRestrictedHosts` | the seven hosts above | hosts flagged `tos_restricted` and skipped for enrichment |
| `allowTosRestricted` | `false` | explicit opt-in to enrich a restricted host |
| `excerptMaxChars` | `300` | maximum stored description length |
| `storeImageUrlOnly` | `true` | store the image URL, not a re-hosted copy |
