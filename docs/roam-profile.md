# The Roam Profile

Status: **guide** - one checkout, two projects: `.skyhook/roam/` holds every mutable file the Roam
feed needs, and `SKYHOOK_CONFIG` is how Skyhook is told to read it.

Skyhook's own checkout is one project. A second feed run from the same checkout - a site with its
own seeders, taxonomy, tag vocabulary and offline database - needs its own config without renaming
the root `skyhook.config.json` or mixing its staged rows into `.skyhook/staged`. A **profile** is
that config plus one directory, and nothing else changes.

## What lives where

`.skyhook/roam/` is gitignored (`.gitignore` lists `.skyhook/`), so nothing in this tree is ever
committed. The template is what a clone keeps; the directory is what a run creates.

| Path under `.skyhook/roam/` | Config key | Holds |
|---|---|---|
| `profile.json` | `SKYHOOK_CONFIG` | the profile config itself, copied from the template |
| `seeders/` | `seedersDir` | `seed-*.js` for this feed only, discovered as always |
| `staged/`, `staged/consumed/` | `stagedDir` | seeder JSONL, then what `import-staged` consumed |
| `offline.db` | `pipeline.offlineDb` | the local copy of the target's `urls` plus `local_url_*` |
| `known-urls.db` | `pipeline.knownUrlsDb` | the dedup index and its `url_dedupe` sidecar |
| `backups/` | - | `skyhook backup` writes `<dataDir>/backups/` |
| `trash/` | - | curated-away staged rows, archived before deletion |
| `logs/` | `logDir` | one file per run |
| `seeder-state.db` | `stateDb` | cadence and last-run state for this feed |
| `settings.json` | `settingsFile` | runtime toggles written by the GUI |
| `seeders-manifest.json`, `seeders-descriptions.json` | `manifestFile`, `descriptionsFile` | the engine's seeder cache |
| `categories.json` | `categoriesFile` | the target's taxonomy, with an `externalId` per pillar and subcategory |
| `tags.json` | `tagging.vocabFile` | the target's tag slugs, the only values the model may emit |
| `tagging-prompt.md` | `tagging.promptFile` | the system prompt, batch shape included |
| `schema.json` | `storage.schemaFile` | canonical field to the target's column |
| `notes/` | - | per-run notes and ad-hoc scripts; never read by Skyhook |

The three files that differ per target - `categories.json`, `tags.json`, `schema.json` - are the
reason a profile exists at all. `skyhook connect` writes `schema.json` from the live table;
`skyhook storage test` reads it back and names any column the table does not have.

## Create it

```bash
mkdir .skyhook/roam
cp config/examples/roam.config.example.json .skyhook/roam/profile.json
```

Then copy the target's taxonomy, tag list and prompt into the same directory, and put the
credential where it already lives: `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are read from
`.env` only (see [storage.md](storage.md)), and the profile stores no secret value - this is what
makes the template safe to track.

## Run it

One command, every verb:

```bash
node scripts/run-roam-feed.mjs <verb> [args...]
```

The runner sets `SKYHOOK_CONFIG=.skyhook/roam/profile.json`, reads the env file named by
`ROAM_ENV_FILE` (default `../Roam/.env`) into the child's environment, and then runs
`node bin/skyhook.js <verb>`. `--print` names the config file, the env file and the variables it
set, without running anything; a missing env file exits non-zero with the variable names it wanted.

To run the CLI by hand instead, set the same two things:

```powershell
$env:SKYHOOK_CONFIG = ".skyhook/roam/profile.json"
# then SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment
node bin/skyhook.js storage test
```

Every path in the profile resolves against the working directory, not against the config file's
directory: run from the checkout root, or the profile's relative paths point somewhere else.

## What is tracked

| Tracked | Ignored |
|---|---|
| `config/examples/roam.config.example.json` | `.skyhook/roam/profile.json` and everything beside it |
| `docs/roam-profile.md` | `.skyhook/roam/*.db`, `*.db-wal`, `*.db-shm` |
| `scripts/run-roam-feed.mjs` | `.skyhook/roam/staged/`, `logs/`, `backups/`, `trash/` |
| `test/roam-profile.test.mjs` | `.skyhook/roam/seeders/` |
| the `SKYHOOK_CONFIG` read in `src/config.js` | `.env` (the credential, wherever it lives) |

The test is the contract between the two columns: it parses the template, proves every key in it
is a real config key that resolves inside `.skyhook/roam`, proves the template carries no
credential, and proves `.gitignore` still excludes the directory.

## Held-back rows, and `promote`

A row the quality pass flags, scores 2 or below, or never tagged is uploaded with `approved = false`
rather than skipped: the row keeps its identity and its tags, and the URL stays in the dedupe index.
Nothing serves it, because `roam()` reads `WHERE approved = TRUE`.

That flag is sticky by construction. The upload's upsert uses `ignoreDuplicates`, so a second upload
cannot flip a stored row, and `pull` only copies approved rows back, so the row is also absent from
the local DB's next pull. The way back is one verb:

```bash
node scripts/run-roam-feed.mjs promote --dry-run   # count only
node scripts/run-roam-feed.mjs promote             # update `approved` on rows that now pass
```

It reads the target's own `url_tags` and `url_quality` for **the rows this data directory uploaded**, and
applies exactly the gate the upload applies, then writes the `approved` column alone.

The scope is deliberate: a data directory knows its own rows, and a target-wide sweep would also
re-approve rows a person demoted in Roam's own moderation. A row is a candidate only if this profile
uploaded it (`is_staged = 0`) and the target still holds it as `approved = false`. The counts name
why a row still stays held: untagged, unassessed, score at or below 2, or flagged. `--max N` bounds a
run.

## Known gaps

The upload's existence check matches on the exact `url` value and relies on the target's
`UNIQUE(url)`; a row that differs only by a normalised form (a trailing slash, `www`, a tracking
parameter) is invisible to it and reaches the target's own conflict rule instead.

Found on the first end-to-end run against a real target (2026-12-27). "Fixed" means the fix is in
this branch; "open" means it is recorded here and not yet changed.

| # | Gap | Where | Status |
|---|---|---|---|
| 1 | The shipped `seed-hackernews.js` and `seed-lobsters.js` match nothing: both feeds put the off-site article in `<link>`, while their `articlePathRegex` matches the discussion path that only appears in `<comments>`. | `seeders/seed-*.js`, `src/core/seed.js` | open - needs an `allowExternalLinks` option; a profile seeder works around it with `articlePathRegex: /./` |
| 2 | `skyhook tag` never passed `validTags`, so the worker fell back to a `local_tags` table a fresh DB lacks and dropped every slug the model returned: 199 of 200 URLs recorded as answered with no tags. | `bin/skyhook.js` | fixed |
| 3 | `pull` and `import-staged` both answered "run a full export first" on a directory that had never been exported, and nothing created the `urls` table they asked for. | `src/core/offline-pipeline.js` | fixed |
| 4 | The upload existence check put 100 URLs in one `.in()` list, a 10-13 KB query string the target drops; a dry run aborted before printing a count. | `src/core/offline-pipeline.js` | fixed (25-row chunks plus a bounded retry) |
| 5 | `notices --check` compared raw bytes, so a Windows checkout with `core.autocrlf=true` read as stale when the content matched. | `scripts/notices.mjs`, `test/notices.test.mjs` | fixed |
| 6 | `connect` resolved its config path from `configSource()`, one process-wide value, so a caller passing its own `cwd` wrote another directory's file. | `src/interfaces/connect-wizard.js` | fixed |
| 7 | A rejected URL batch still cleared `is_staged`, so a rerun after a failed upload found nothing to send and reported success. | `src/core/offline-pipeline.js` | fixed |
| 8 | The insert payload omitted `original_url`, which the target declares NOT NULL; the whole batch was rejected. | `src/core/offline-pipeline.js` | fixed (the fetch URL is the fallback) |
| 9 | Two local slugs can canonicalise to one production tag id, and one upsert cannot carry the same `(url_id, tag_id)` twice. | `src/core/offline-pipeline.js` | fixed (deduped, highest confidence wins) |
| 10 | `approved` was a constant, so a row the quality pass flagged still reached discovery. | `src/core/offline-pipeline.js` | fixed (`approved = false` for no tags, no assessment, score <= 2, or a spam, parked, paywalled, thin or broken flag) |
| 11 | A context-size error is retried five times with backoff before it is reported; a batch larger than the model window costs about 80 s per attempt. | `src/adapters/tagging/offline-worker.js` | open |
| 12 | `skyhook help upload` does not list `--dry-run`, though the command supports it. | `bin/skyhook.js` | open |
| 13 | Liveness probes run 15 concurrent HEADs per host with no pause between batches. | `src/core/seed.js` | open |
| 14 | `docs/README.md` says 8 pillars and 98 subcategories; production has 99 (`digital-archives-libraries`). | `docs/README.md`, `config/categories.json` | open |
| 15 | The rules text says 245 tests; the suite is 287. | `AGENTS.md` | open |
| 16 | A target project's own `skyhook.config.json` pointed at `scripts/skyhook/{categories,tags,schema}.json` and `scripts/reports/offline/roam.db`, none of which exist; a profile replaces it. | outside this repo | open - delete or repoint it |

| 17 | `promote` asks the target one request per row (a tag read, a quality read and an update for each candidate), so a large held set is slow and is bounded with `--max`. | `src/core/promote.js` | open - the N+1 is deliberate for now |

The `#` column is the order they were met, not severity; the ones that blocked a real upload were
3, 2, 4, 7, 8 and 9.

## Why not a second checkout

A profile keeps one copy of `src/`, one `package.json`, one lockfile and one test suite for both
feeds, and a fix to the pipeline is a fix for both. A second checkout duplicates all of it and
drifts. The cost is that the profile's config is a file path, not a directory - which is why
`SKYHOOK_CONFIG` exists.
