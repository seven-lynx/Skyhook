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

## Why not a second checkout

A profile keeps one copy of `src/`, one `package.json`, one lockfile and one test suite for both
feeds, and a fix to the pipeline is a fix for both. A second checkout duplicates all of it and
drifts. The cost is that the profile's config is a file path, not a directory - which is why
`SKYHOOK_CONFIG` exists.
