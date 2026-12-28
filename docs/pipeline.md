# Offline Tagging Pipeline

Status: **guide** — the offline `pull` / `tag` / `upload` loop against a local SQLite copy of the
production data.

The default flow is `stage → curate → tag → push`. The **offline pipeline** lets you
do the tagging (and the final push) against a **local SQLite copy** of your
production data — useful when the machine doing LLM passes has no direct access to
your database, or when you want to tune prompts and vocabulary without round-trips.

```
production DB ──pull──▶ offline SQLite ──tag──▶ local_url_* tables ──upload──▶ production DB
```

## Config

Add a `pipeline` block to `skyhook.config.json`:

```jsonc
{
  "pipeline": {
    "offlineDb": ".skyhook/offline.db",       // local SQLite copy of `urls` + tag tables
    "knownUrlsDb": ".skyhook/known-urls.db",  // dedup index of production URLs (optional)
    "status": "scripts/pipeline-status.mjs",  // optional script that prints status JSON
    "jobs": {                                 // optional: custom pipeline jobs for the GUI
      // "export": { "label": "Export", "command": ["scripts/export.mjs"], "danger": false }
    }
  }
}
```

| Key | Purpose |
|---|---|
| `offlineDb` | Local SQLite DB holding the `urls` table plus the `local_url_*` tagging tables |
| `knownUrlsDb` | Local dedup index of every URL already in production (defaults to `.skyhook/known-urls.db`) |
| `status` | Optional script that prints the pipeline status JSON shown in the GUI |
| `jobs` | Optional `{ key: { label, command: [script, ...args], danger?, llm? } }` map surfaced in the GUI |

> **Note:** `pull` and `upload` currently target **Supabase** (they use the service-role
> client). Set `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` in `.env` first — the config
> file's counterpart is `storage.url`, while the key is read from `.env` only and a
> `storage.serviceRoleKey` there is ignored with a notice. The `tag` worker only needs the
> local `offlineDb` and a configured `tagging` provider.

### Run order, and the two commands that look interchangeable but are not

`pull` syncs the dedup index, pulls URLs, **and imports staged seeder JSONL** - the
import happens inside `pullOffline`, after the index sync. `pull --index-only` returns
before that step. So an `upload` placed directly after `--index-only` uploads no new
URLs at all, and a second `pull` pays for the full index re-scan twice.

`pull --skip-index` keeps the URL pull and the staged import and drops only the
re-scan - the flag for a gap fill right after a pull, or a rerun that failed late. It
leaves the dedup index exactly as stale as it was, so the GUI's known-URLs age check
is what tells you when to pay for a full scan again; a data directory that never
pulled has no index to skip.

```bash
skyhook pull      # index sync -> pull URLs -> import staged JSONL (moves files to staged/consumed/)
skyhook upload    # staged URLs into the target, local ids remapped to the target's
skyhook tag       # one pass: tags + attributes + quality per URL
skyhook upload    # the new tags/attributes/quality
```

An empty `staged/` directory proves nothing: the import renames each file into
`staged/consumed/`, so the directory empties before the upload runs. Count rows on the
far side instead.

The same step runs on its own as `skyhook import-staged` — no index sync, no network call, just
`importStagedToOffline`: staged seeder JSONL into the offline DB, each file renamed into
`staged/consumed/`. Use it when seeders have staged output and a full `pull` is not what you
want.

## CLI

```bash
# 1. Sync the dedup index + pull untagged URLs into the offline DB
skyhook pull                    # untagged only (idempotent) + imports staged JSONL
skyhook pull --force            # pull everything, not just untagged
skyhook pull --index-only       # only (re)build the known-URLs dedup index
skyhook pull --skip-index       # skip the re-scan (gap fill, or a rerun that failed late)
skyhook pull --max 500          # stop after N new rows

# 2. Tag offline (resumable via the local_url_tagged_by marker table)
skyhook tag                     # first pass: tag untagged URLs
skyhook tag --mode retag-add    # second pass: add more tags to already-tagged URLs
skyhook tag --mode retag-replace # second pass: replace existing tags
skyhook tag --retry-failed      # re-select every row a batch failed, base pass or gap task
skyhook tag --requeue-untagged  # re-select URLs with zero tags it has not given up on (skips junk)
skyhook tag --reask-no-tags     # put the URLs it did give up on back to the model, once
skyhook tag --task fill-category # targeted gap-filling pass (see tagging.md)
skyhook tag --provider ollama --batch-size 50
skyhook tag --max 100           # tag at most N URLs in this run; the checkpoint still advances

# 3. Upload results back to storage
skyhook upload                  # staged URLs + tags/attributes/quality
skyhook upload --dry-run
```

## How it works

- **`pull`** syncs a `known_urls` dedup index (a full re-scan of the production
  `urls` table by primary key), then copies untagged URLs into the offline DB.
  Staged seeder output is imported and deduped against this index so you never tag
  a URL you already have.
- **`tag`** runs the offline LLM worker over the offline DB. It writes to
  `local_url_tags`, `local_url_attributes`, and `local_url_quality`, and resumes by
  skipping already-tagged URLs. Task mode (`--task`) targets a specific gap —
  missing category, subcategory, tags, content type, quality, or attributes — see
  [tagging.md](tagging.md).
- **`upload`** pushes staged URLs and any local tags / attributes / quality rows
  that haven't been marked `synced` back to storage.

## Tables (offline DB)

| Table | Contents |
|---|---|
| `urls` | Local copy of production URLs (plus `is_staged` for staged imports) |
| `local_url_tags` | Per-URL tags written by the worker |
| `local_url_attributes` | audience / content type / depth / tone / is_news |
| `local_url_quality` | url_type, quality_score, spam / parked / paywall flags, … |
| `local_url_tagged_by` | Resume markers (url_id + model source) |

Three of them carry a `synced` column, added on first upload: `0` (or NULL) means the
row has not been sent, and the upload flips it to `1` for exactly the rows it sent.
The upload pages by `rowid` keyset, so marking rows inside the loop cannot make it skip
its own backlog. `local_url_attributes` and `local_url_quality` use `INSERT OR REPLACE`
in the writer, which resets `synced` to its default - that is why a re-tagged row
re-uploads without any extra flag being set.

## Dedupe key and tiers

The fetch URL and the compare key are kept apart. A staged row keeps the URL the
seeder supplied (no forced HTTPS, no `www` rewrite, no tracking-parameter removal,
no canonical rewrite from `rel=canonical`); `canonical_url` records a declared
canonical as a hint beside it. The local policy transform stays `normaliseUrl` in
`src/core/seed.js`; it is not the compare key.

`url_key` is conservative RFC 3986 syntax normalization plus sorted query
arguments: lowercase scheme/host, default port removed, dot-segments resolved,
unreserved percent-encodings decoded, other triplets uppercased, fragment dropped,
and `?b=2&a=1` equals `?a=1&b=2`. It does not force a scheme, strip `www`, drop
tracking parameters, or remove a trailing slash.

Duplicate detection is tiered and advisory:

| Tier | Field | Result |
|---|---|---|
| 1 | `url_key` | exact duplicate; the later row is skipped and flagged in the sidecar |
| 2 | `content_hash` (SHA-256 of normalized title + description) | exact duplicate; the later row is skipped and flagged |
| 3 | `simhash` (64-bit SimHash over 5-shingles, Hamming distance <= 3) | candidate only; the row is kept with `duplicate_of` and `duplicate_tier: "simhash"` for curation |

The local known-URLs database (`pipeline.knownUrlsDb`) carries a `url_dedupe`
sidecar table beside `known_urls`:

| Column | Contents |
|---|---|
| `url` | the fetch URL (primary key) |
| `url_key` | the compare key |
| `content_hash` | normalized title + description digest, or NULL |
| `simhash` | 16-hex-character SimHash candidate key |
| `duplicate_of` | the URL of the earlier row this one duplicates, or NULL |
| `duplicate_tier` | `url_key`, `content_hash`, or `simhash` |
| `updated_at` | when the sidecar row was last written |

Staged JSONL rows carry `url_key`, `content_hash`, `simhash`, and (when flagged)
`duplicate_of` / `duplicate_tier`; none of these columns are added to the user's
`urls` table or its `config/schema.json` map.

## GUI

The web GUI's **Pipeline** tab surfaces pipeline status (from `pipeline.status`, or a
built-in default), the fill-the-gap task runner, and the **Tagging Gaps** cards.
`POST /api/pipeline/:kind` launches pipeline jobs - see [api.md](api.md).

A **card action** is just a `kind` string that must resolve to a job. Three layers have
to agree, and a mismatch is a `404` from `POST /api/pipeline/:kind`:

| Layer | Where | What it contributes |
|---|---|---|
| status payload | `pipeline.status` script (or the built-in) | `cards[].actions[]` = the buttons drawn |
| job map | `pipeline.jobs` in config, or a built-in | `kind` → `{ label, command, danger?, llm? }` |
| CLI | `bin/skyhook.js` | the command the job spawns |

Built in, so a config with no `jobs` block still gets them:

| Button | Job key | Command |
|---|---|---|
| Retry N failed | `tag-retry-failed` | `skyhook tag --retry-failed` |
| Tag URLs with no tags | `tag-untagged` | `skyhook tag --requeue-untagged` |

The first also appears automatically whenever the status payload reports failures, and it covers
what a gap task recorded (`task:<key>:failed`) as well as the base pass's failures.

A status script turns that control on by reporting a **failure metric** — the label is what is
matched, so any spelling carrying `fail` works:

```json
{ "cards": [ "..." ], "metrics": [ { "label": "Failed rows", "value": 42 } ] }
```

The number becomes `Retry 42 failed` (kind `tag-retry-failed`, running the command above) on the
`tagged` card for as long as it is above zero, and the action disappears again when it reads zero. The
built-in payload emits no `metrics` at all, so a fresh install shows no retry card until a
`pipeline.status` script supplies one.

A job is treated as an **LLM job** (only one may run at a time, because they share one
model endpoint) when its command array contains `tag`, or when it sets `"llm": true`.

`pipeline.jobs` is a **config-to-process boundary**: the command string is executed, so it is
written only in `skyhook.config.json` — the owner's file. No HTTP body can supply one: the API
takes a `kind`, looks it up in that map, and answers `404` for a kind it does not know. Anything
that exposes job *editing* would be handing a command to an unauthenticated caller, which is why
it is out of scope.
A key name alone is not enough - a custom key must satisfy one of those two.

## Culling low-quality URLs

`cull` retires rows the quality pass already judged: tier A only, no page a person has touched, and
nothing it was never able to assess. It reads and writes `pipeline.offlineDb` - never the storage
target - and a plan is read-only by construction.

The policy is a file, `config/cull-rules.json` unless `cull.rulesFile` (or `--rules`) names another:

| Key | Default | Meaning |
|---|---|---|
| `tierA.scoreAtMost` | `2` | `quality_score` at or below this is tier A |
| `tierA.flags` | `is_spam`, `is_parked`, `is_broken` | any one of these is tier A; `is_thin` is not accepted |
| `protect.userTables` | `ratings`, `saved_urls`, `collection_items`, `shared_urls`, `url_reports` | a row here is never culled |
| `protect.noQualityRow` | `true` | a row with no quality row is kept |
| `qualityTables` | `local_url_quality`, `url_quality` | the first table that exists is used; neither is a refusal |
| `limits.maxPercent` | `12` | `apply` refuses a plan above this share of the table without `--allow-large` |
| `limits.batchSize` | `500` | rows per journaled batch |
| `limits.soakDays` | `30` | `purge` refuses a row younger than this |
| `limits.samplesPerRule` | `50` | sample rows per rule in the plan file |

```bash
# 1. Decide. Read-only; writes a plan file under .skyhook/cull/ (or `cull.dir`).
skyhook cull plan                 # prints counts per rule, overlap, per source, protected
skyhook cull plan --out plan.json # a named file

# 2. Soft-cull. Sets inactive = 1 and inactive_since on each row.
skyhook cull apply                # uses the newest plan file, verified by its hash
skyhook cull apply --allow-large  # accept a plan over 12 percent of the table

# 3. Undo the last apply.
skyhook cull restore              # replays the newest journal

# 4. Hard delete only after the soak. Dry by default.
skyhook cull purge                        # prints what would go
skyhook cull purge --confirm 77387        # the typed count from the dry run
```

The **plan file** carries a hash of the rules, a hash over the sorted row ids (`rowIdsHash`), and a
`planHash` over both; `apply` recomputes all three and refuses a file that does not match, a plan
made under different rules, and a plan over `limits.maxPercent` without `--allow-large`. It also
re-decides the live set, so a row that gained a rating, a save, a collection, a share or a report
since the plan is skipped and counted.

**Apply is soft only.** For each batch it appends the prior `inactive` / `inactive_since` values to
the run journal and `fsync`s it before the `UPDATE`; then it updates the rows and re-counts
`inactive` before and after. The journal (`.skyhook/cull/journal-<stamp>.jsonl`) is the restore
source and refuses to overwrite an existing file. When the local `urls` table predates
`inactive_since`, `apply` adds the column once and says so - that is the only schema change, and
`plan` never makes it.

**Purge is the only hard delete.** Its dry run prints the eligible count; the real run requires
`--confirm <that exact count>`, deletes only rows still `inactive = 1`, past `--soak-days`
(`inactive_since`), and still unprotected. A row with no `inactive_since` cannot prove its soak and
is never eligible. Each batch is journaled to `.skyhook/cull/purge-<stamp>.jsonl` before the
`DELETE`.

To put the first two on the GUI's pipeline page, declare them in the owner's `pipeline.jobs`
(`apply` is the dangerous one; `plan` reads only):

```jsonc
"cull-plan":  { "label": "Cull plan (read-only)", "command": ["node_modules/skyhook/bin/skyhook.js", "cull", "plan"] },
"cull-apply": { "label": "Cull apply (soft)", "command": ["node_modules/skyhook/bin/skyhook.js", "cull", "apply"], "danger": true }
```

A config-declared job with no status-script counterpart is listed on the pipeline page with an
`idle` / `running` dot; a **card action** (the button itself) still comes from `pipeline.status`, so
the desktop status script draws the two buttons and the job map supplies the commands.

## Re-checking liveness before a cull

`reverify` measures whether a URL set is alive before a plan is applied. It exists because the
quality pass judges a URL from its title and description, not from a fetch: `is_broken`,
`is_parked` and `is_spam` can record a failed or missing fetch instead of junk, and
`quality_score <= 2` covers legitimate reference pages the model underrated. A plan that looks
safe on those columns is not evidence; a probe is.

```bash
# 300 tier A candidates, chosen by seed so the run can be repeated exactly.
skyhook reverify --tier-a --sample 300 --seed 231 --out reverify.json

# One flag, the whole set, or a list recorded by an earlier report.
skyhook reverify --flag broken --all
skyhook reverify --source atlasobscura --concurrency 6
skyhook reverify --from reverify.json
```

Each URL gets a `HEAD` first. When HEAD answers 403, 405, 406, 407, 429, 451 or 503 - or fails at
the transport - it gets a `GET` with `Range: bytes=0-1023`, so a server that refuses HEAD is not
written off as dead. The probe sends a current desktop Chrome user agent (`--user-agent` overrides
it), follows redirects, and stops after `--timeout` milliseconds (default 10000) at
`--concurrency` at a time (default 4, maximum 16). It probes 100 rows by default; `--sample N`
picks a seeded subset and `--all` probes every selected row.

Total concurrency is not the only limit, because a tier A set is not spread evenly over the web:
of a 300-row sample, 194 rows came from three hosts. So the probe paces itself per hostname -
`--per-host N` requests in flight (default 1, maximum 16) and `--gap MS` between the starts of two
requests to the same site (default 250, 0 to 9999 disables it) - while different hosts still fill
`--concurrency` together. The pace bounds what one site is asked to carry; it does not change
verdicts. Re-probing the same 300 rows at 1 per host with a 250 ms gap gave the same split as 4 at
a time - `alive 177 | blocked 102 | dead 6 | unknown 15`, the same 53 `429`s and 37 `403`s - so
those two hosts refuse the client, not the burst, and a `blocked` stays `blocked` at any pace. It
costs wall time: 151.3 s against 93.3 s for the same rows. `--per-host 4 --gap 0` restores the old
behaviour when speed matters more than the load.

A transport failure that says nothing about the page is retried once before it is recorded as
`unknown`: a reset, a refused connection, a timeout, a broken pipe, a temporary DNS failure. The
pause before the second try is 500 ms; `--retry N` (default 1, maximum 3) changes how many extra
tries are allowed, and `--retry 0` records the first failure. A status answer is never retried, and
`ENOTFOUND` is still `dead` on the first try. The retry is for a flaky socket, not for a host that
always refuses: the 300-row sample still ended with the same 15 `unknown`, so treat them as
unresolved rather than as death.

The verdict is deliberately narrow:

| Verdict | What it means |
|---|---|
| `alive` | a 2xx or 3xx answer, from HEAD or from the ranged GET |
| `blocked` | a live host refused the client (401, 402, 403, 405, 406, 407, 429, 451, 503, 999) |
| `dead` | 404 or 410 on both methods, or a hostname that does not resolve |
| `unknown` | a timeout, a TLS failure, a 5xx, or another answer that proves nothing |

`unknown` is not folded into `dead`: a 500 or a timeout is not a missing page. A 403 that both
methods return is `blocked`, not `dead` - the row is alive and refusing the probe.

The command opens `pipeline.offlineDb` **read-only**, opens no storage client, and changes no
column. Its only write is the JSON file named by `--out`, which carries the run's start and finish,
the selection (`mode`, candidate count, sample size, seed, `rowsHash`), the pace (`concurrency`,
`perHost`, `gapMs`, `retry`), every probe's HEAD status, GET status, error code, attempt count and
`at` time, and the counts. Re-running with the same seed over the same DB selects the same rows;
`--from` replays a recorded list. The summary prints counts overall, per flag (`is_broken`,
`is_parked`, `is_spam`, `score_at_most`), per final status and per host - the top eight by row count,
with the rest in the report - plus the Wilson 95 percent interval for the alive share. That
interval is URL-level, which is why the per-host block matters: three hosts carried 65 percent of
the tier A set, so a URL-level interval describes a draw from that mix and not 300 independent
pages.

## Re-reading the page before a re-tag

`refetch` is the content sibling of `reverify`. Liveness says a host answered; it does not say the
row was judged from the page. `refetch` downloads the page, turns it into text - scripts, styles and
SVG dropped, block boundaries kept, entities decoded, capped at `--max-chars` (default 6000) - and
asks the configured model to tag that text instead of the stored title and description. It is built
for a sweep that lasts hours: every finished row is appended to a JSONL checkpoint and `fsync`ed
before the next URL starts, so a kill is a pause and a restart with the same `--checkpoint` skips
every row it already holds. A torn last line is ignored on read and terminated before the next
record, so a half-written row is not merged into the one after it.

```bash
# The same seeded sample `reverify` measured, now read as pages.
skyhook refetch --tier-a --sample 300 --seed 231 --provider ollama --model qwen2.5-7b-instruct-1m ^
  --out refetch-300-seed231.json
```

The command opens `pipeline.offlineDb` **read-only**, reads `local_url_tags` only to compare a
proposal with what the row already carries, and opens no storage client. It writes exactly two
files: the checkpoint (default `<dataDir>/refetch/checkpoint-<mode>-seed<N>.jsonl`) and the report
named by `--out`. A proposal is never applied - `tag` remains the verb that writes tags. When the
config has no `ollama` entry, `--provider ollama` means the local daemon at `127.0.0.1:11434`.

**The run is local-only.** With no `--provider` it uses Ollama at `127.0.0.1:11434`, never the
provider settings call active and never the first configured one. A provider whose URL is not
loopback is refused unless `--allow-remote` is given; an Ollama model must be installed on this
machine (a refusal names what `ollama list` has), and an entry Ollama reports with `remote_host` or
a name ending in `-cloud` is refused. The run prints its provider and model once at the start, and
its last line counts model calls made to a non-loopback URL - any such call is a failure. So the
heavy sweep cannot spend API credit by accident: it has to be told to, explicitly, and then says so.

Only a page whose text could overturn the cheap verdict is sent to the model: a 2xx page with text
whose row was `is_broken`, `is_parked` or had a low score. A `spam`-only row is left to the cheap
rule, because page text does not settle whether a page is spam, and a row the checkpoint already
holds is never fetched or tagged again.

Before a page is requested, `refetch` runs the same fetch policy as the rest of the pipeline. A row
whose host is `tos_restricted` - the same flag the seeder stages when `fetchPolicy` names the host -
is skipped unless `allowTosRestricted` is on, and a path its origin's `robots.txt` disallows is
skipped. Each origin's `robots.txt` is read once per run, through the same per-host lane and gap as
the page GET, capped by `robotsMaxBytes` and the run's `--timeout`; a 4xx means the path may be
fetched, and a 5xx or a timeout is disallow for that run. A skip is one checkpoint line carrying its
reason, so a restart does not ask again, and the summary prints
`skipped by policy: N (tos_restricted A, robots B)`.

The selection is grouped by host, so a host that has decided to refuse arrives as one long run: on
2026-12-28, after 1382 rows of a tier A sweep, en.wikivoyage.org had answered 489 of 496 rows with
HTTP 429, metmuseum.org 215 of 215, and atlasobscura.com 183 of 183 with HTTP 403. A circuit per
host stops that. After `--backoff-after N` consecutive 403 or 429 answers (default 5, which
absorbs a transient refusal while a measured refusing host answers the same status on nearly every
row) the host is open for the rest of the run: its remaining rows are not requested, and each is
one checkpoint line with `status: null` and `skipped: "host-backoff"`, so it is neither a policy
decision nor a refusal. The summary prints `skipped by back-off: N (host H, ...)`. A 429 that
carries `Retry-After` is obeyed instead - the worker waits that long, capped at 60 s - and its run
of refusals restarts, so a host that says when to come back is slowed, not abandoned. A 2xx or any
other answer restarts the run, and with `--per-host` above 1 up to that many rows are already in
flight when the circuit opens.

A later pass replays what the circuit left behind:

```bash
skyhook refetch --from refetch-300-seed231.json --only-status skipped --out refetch-resume.json
```

`--only-status` reads the report's recorded outcome and may name `skipped`, `refused` or `failed`;
it needs `--from`, and it re-attempts a checkpointed `host-backoff` row while a policy skip stays
skipped. Without it a checkpointed back-off row is simply resumed and counted, as before.

A page that answers 2xx with text is `fetched`; a 2xx with no text is `empty`; a non-2xx answer is
`refused`; a transport failure after its retry is `failed`. Only a fetched page is sent to the
model. The summary counts proposals, how many disagree with the stored tags (`changed`) and how many
match (`unchanged`), the average fetch and tag cost per row, and the wall-clock projection for the
whole candidate set. The report carries every row's status, byte count, character count, both
timings, the proposal and the tags it was compared with.

