# Authoring Seeders

Status: **guide** — for a human writing a `seeders/seed-*.js`: the tiers, the filters and what
happens to the rows.

A **seeder** is a single `seeders/seed-<slug>.js` file. Skyhook discovers it
automatically — no registry to edit, no rebuild.

## Template

```js
/**
 * seed-example.js — Example Site seeder
 * Category: CATEGORY.TECHNOLOGY → SUBCATEGORY.PROGRAMMING_SOFTWARE
 * Access: RSS feed → Sitemap → Wayback
 * Description: A minimal example seeder.
 */
import { seedRssWithFallbacks, CATEGORY, SUBCATEGORY } from "skyhook";

await seedRssWithFallbacks({
  siteDomain: "example.com",
  cacheFileName: "example.json",
  displayName: "Example",
  articlePathRegex: /\/(articles|news|features)\/[a-z0-9-]/i,
  siteSuffixRegex: /\s*\|\s*Example$/i,
  category_id: CATEGORY.TECHNOLOGY,
  subcategory_id: SUBCATEGORY.PROGRAMMING_SOFTWARE,
  source: "example",
  seeder_score: 0.7,
});
```

The JSDoc header is what the engine reads for the GUI/TUI/CLI listing:
- `Category: CATEGORY.X → SUBCATEGORY.Y` — taxonomy reference.
- `Access: …` — how the seeder finds URLs.
- `Description: …` — one-line summary (shown in the GUI).

## One table, many sources

`config/seeder-sources.json` ships 260 definitions and one file, `seeders/seed-table.js`, runs any
of them: a source is a row, not a file. Add a row for a site worth a seeder and leave the table
alone otherwise.

| Field | Required | Meaning |
|---|---|---|
| `source` | yes | Slug. State, logs, the schedule and the GUI all key on it. |
| `displayName` | yes | Human name for the GUI, the TUI and the run log. |
| `siteDomain` | yes | Host only - no scheme, no path. |
| `feed` | no | Absolute RSS/Atom URL. Without it the sitemap tier leads and Wayback follows. |
| `articlePath` | yes | Regular expression matched against a URL path, compiled case-insensitively. |
| `category` / `subcategory` | yes | Ids from `config/categories.json`; the subcategory has to belong to the category. |
| `score` | yes | The `seeder_score` hint, 0.0-1.0. |
| `maxArticles` | no | A cap for a source that should not keep the default 2000. |
| `siteSuffix` | no | Title-suffix pattern to strip; derived from the domain when absent. |

```json
{
  "source": "scotusblog",
  "displayName": "SCOTUSblog",
  "siteDomain": "www.scotusblog.com",
  "feed": "https://www.scotusblog.com/feed/",
  "articlePath": "\\d{4}",
  "category": "HISTORY_IDEAS",
  "subcategory": "LEGAL_HISTORY_CONSTITUTIONAL",
  "score": 0.9
}
```

Every row is discovered, scheduled, logged and measured on its own: `skyhook list` shows the rows
beside your `seed-*.js` files, `skyhook run <slug>` runs one, and the engine passes the slug to
`seeders/seed-table.js` as `--source <slug>`. By hand it is
`node seeders/seed-table.js --source <slug> --stage-only`. The table is read on every command, so
an edit needs no rebuild, and the runner itself is never listed as a source. A row whose slug a
`seed-*.js` already claims keeps the file, which is the more specific statement of that source. A
row with a mistake stops the command and names its index and field instead of vanishing.

## Config fields (`seedRssWithFallbacks`)

| Field | Required | Meaning |
|---|---|---|
| `siteDomain` | ✅ | Root host (e.g. `example.com`) |
| `cacheFileName` | ✅ | Per-source discovery cache filename |
| `displayName` | ✅ | Human name |
| `articlePathRegex` | ✅ | Which URL paths count as articles |
| `siteSuffixRegex` | ✅ | Site-name suffix to strip from titles |
| `category_id` / `subcategory_id` | ✅ | Taxonomy refs (`CATEGORY.X` / `SUBCATEGORY.Y`) |
| `source` | ✅ | Stable slug (defaults to the filename) |
| `feedUrl` | — | Explicit RSS/Atom feed |
| `sitemapPaths` | — | Sitemap paths to try (default `/sitemap.xml`, `/sitemap_index.xml`, `/wp-sitemap.xml`, …) |
| `skipPaths` | — | Extra regex path exclusions |
| `seeder_score` | — | 0.0–1.0 quality hint (default 0.7) |
| `maxArticles` | — | Cap on URLs (default 2000) |
| `maxPages` | — | Wayback CDX pages (default 20) |
| `minUrlsToShortCircuit` | — | Skip lower tiers once N URLs found (default 50; `0` = run all) |

## Discovery chain

`seedRssWithFallbacks` runs these tiers in sequence and merges results (deduped by
URL). Once a run has gathered ≥ `minUrlsToShortCircuit` URLs (default 50) it
short-circuits and skips the remaining tiers, unless `--aggressive` is passed:

1. Configured RSS/Atom feed (`feedUrl`)
2. `robots.txt` + sitemap (`sitemapPaths`, follows sitemap indexes)
3. Wayback CDX API
4. RSS autodiscovery (homepage HTTP `Link` header + HTML `<link>` tags)
5. Headless browser (Crawlee + Playwright)

CLI flags accepted by any seeder: `--no-cache`, `--aggressive`, `--with-headless`,
`--stage-only`. (`--max-age-days N` is an engine/schedule flag — set it via
`skyhook schedule … --max-age-days N`, not on the seeder itself.)

`--stage-only` belongs to the seeder's own invocation: it counts only when the
process was started on a `seed-*.js` entry point. A host that imports a seeder
(`skyhook serve`, a test, a desktop shell) sets `SKYHOOK_STAGE_ONLY=1` instead —
its own `--stage-only` must not redirect the pipeline.

Environment variables:

| Variable | Effect |
|---|---|
| `SKYHOOK_STAGE_ONLY=1` | Stage URLs locally instead of writing to storage (same as `--stage-only`) |
| `SKYHOOK_SKIP_HEADLESS=1` | Skip the headless tier entirely (handy for CI without Playwright) |

## Liveness and metadata

After discovery, each URL is probed with a `HEAD` request. Only an *answer* drops
a row: 404/410 and the rest of the 4xx family mean the page is gone. A 403, 405,
429 or any 5xx means the site refused or was overloaded, so the row is kept — a
transient block is not a dead link, and a URL dropped at this stage is reported
nowhere.

## Categories

The taxonomy lives in `config/categories.json` (8 pillars / 98 subcategories by
default). `CATEGORY` and `SUBCATEGORY` are generated from it. Add `externalId` to
map a string id onto your database's own ids:

```json
{ "id": "SCIENCE", "label": "Science & Nature", "externalId": "c1000000-…" }
```

For a fully custom seeder (non-RSS source), import `upsertUrls` from `skyhook`
and push your own rows — see the `src/core/seed.js` header for the row shape.
