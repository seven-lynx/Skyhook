# Search

Status: **reference** - the FTS5 BM25 search verb, its schema and the local
evaluation script.

Skyhook ships lexical search first. BM25 is the baseline for titles and short
descriptions, exact terms, names, domains and identifiers are the common query,
and a dense embedding model is a complement that can miss exact matches. No
vector dependency or embedding column is added without local numbers to justify
it.

## Index

`src/core/search.js` creates an external-content FTS5 table over the offline
database's `urls` table:

```sql
CREATE VIRTUAL TABLE urls_fts USING fts5(
  url, title, description,
  content='urls', content_rowid='rowid', tokenize='unicode61'
);
```

`search_meta` records the row count; a count change or `--rebuild` runs the FTS5
`rebuild` command. The index lives in `pipeline.offlineDb`, beside the columns it
reads, and never changes `config/schema.json`.

BM25 weights are `url = 1.0`, `title = 10.0`, `description = 5.0`. SQLite's
`bm25()` returns a numerically smaller value for a better match, so results are
ordered by it ascending.

The SQLite and libSQL engines ship FTS5 in the amalgamation. Turso Database (the
Rust rewrite) does not support FTS3/FTS4/FTS5 and uses Tantivy FTS with BM25
instead; a move to that engine needs the FTS layer ported before this schema is
assumed.

## CLI

`skyhook search <query> [--limit N] [--rebuild] [--json]` searches the offline
database configured at `pipeline.offlineDb` (run `skyhook pull` first). Query
words are quoted as literal FTS5 terms and joined with `AND`.

```bash
skyhook search coffee
skyhook search "pour over" --limit 10
skyhook search coffee --rebuild --json
```

## Evaluation

`scripts/eval-search.mjs` runs a local lexical evaluation on the offline
database: each sampled row becomes a one-term query drawn from its
title/description, and the script reports hit@k and MRR for BM25. The default is
100 queries at k=10, with no network or model:

```bash
node scripts/eval-search.mjs --queries 100 --k 10
node scripts/eval-search.mjs --db .skyhook/offline.db --json
```

Record those numbers before adding an optional embedding column. The future
hybrid path is an optional `embedding` column in the same database, a linear
scan for 10k-50k rows, and rank fusion with BM25 as the always-on fallback; it is
not implemented here.
