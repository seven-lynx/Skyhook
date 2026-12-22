/**
 * search.js - FTS5 BM25 search over url, title and description.
 *
 * Lexical search ships first with no model runtime or vector dependency: an
 * external-content FTS5 index over the offline DB's `urls` table, weighted so a
 * title match outranks a description match and a URL match. The optional
 * embedding column is deliberately absent until a local ~100-query evaluation
 * shows a gain (scripts/eval-search.mjs is that baseline).
 */
import { existsSync } from "fs";
import Database from "better-sqlite3";

export const SEARCH_WEIGHTS = Object.freeze({ url: 1.0, title: 10.0, description: 5.0 });

function hasUrlsTable(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'urls'").get());
}

/** Create the FTS5 index and its small metadata table; safe to call repeatedly. */
export function ensureSearchSchema(db) {
  if (!hasUrlsTable(db)) {
    throw new Error("no `urls` table in this database - run `skyhook pull` to build the offline DB first");
  }
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS urls_fts USING fts5(
    url, title, description,
    content='urls', content_rowid='rowid', tokenize='unicode61'
  )`);
  db.exec("CREATE TABLE IF NOT EXISTS search_meta (key TEXT PRIMARY KEY, value TEXT)");
}

export function rebuildSearchIndex(db) {
  ensureSearchSchema(db);
  db.exec("INSERT INTO urls_fts(urls_fts) VALUES('rebuild')");
  const count = db.prepare("SELECT count(*) AS n FROM urls").get().n;
  db.prepare("INSERT INTO search_meta (key, value) VALUES ('count', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(String(count));
  return { count };
}

/** Rebuild when asked, when the index is missing, or when the row count changed. */
export function ensureSearchIndex(db, { rebuild = false } = {}) {
  ensureSearchSchema(db);
  const count = db.prepare("SELECT count(*) AS n FROM urls").get().n;
  const meta = db.prepare("SELECT value FROM search_meta WHERE key = 'count'").get();
  const stale = !meta || Number(meta.value) !== count;
  if (rebuild || stale) {
    rebuildSearchIndex(db);
    return { rebuilt: true, count };
  }
  return { rebuilt: false, count };
}

/** Quote every term so FTS5 operators in user input are literal terms. */
export function ftsMatch(query) {
  const terms = String(query ?? "").match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!terms.length) return null;
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" AND ");
}

/**
 * Search by BM25 (lower score is better), weighted title > description > url.
 * Returns `{ id, url, title, description, score }` rows in rank order.
 */
export function searchUrls(db, query, { limit = 20, rebuild = false, weights = SEARCH_WEIGHTS } = {}) {
  const match = ftsMatch(query);
  if (!match) return [];
  ensureSearchIndex(db, { rebuild });
  const max = Math.max(1, Math.min(Number(limit) || 20, 500));
  const w = [weights.url, weights.title, weights.description].map((n) => {
    const value = Number(n);
    if (!Number.isFinite(value)) throw new Error("search weights must be finite numbers");
    return value;
  }).join(", ");
  const rows = db.prepare(`
    SELECT u.id AS id, u.url AS url, u.title AS title, u.description AS description,
           bm25(urls_fts, ${w}) AS score
    FROM urls_fts
    JOIN urls u ON u.rowid = urls_fts.rowid
    WHERE urls_fts MATCH ?
    ORDER BY score ASC, u.url ASC
    LIMIT ?
  `).all(match, max);
  return rows.map((row) => ({ ...row, score: Number(row.score) }));
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "have", "has", "had", "not", "but", "you", "your", "about", "into", "over",
  "under", "more", "most", "some", "can", "will", "just", "its", "their",
  "they", "them", "than", "then", "when", "where", "which", "what", "how",
]);

function evalToken(row) {
  const tokens = String(`${row.title ?? ""} ${row.description ?? ""}`)
    .toLowerCase()
    .match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const usable = tokens.filter((token) => !STOPWORDS.has(token));
  if (!usable.length) return null;
  // The longest term is the most query-like and deterministic per row.
  return usable.reduce((best, token) => (token.length > best.length ? token : best), usable[0]);
}

/**
 * Local ~100-query lexical evaluation: each sampled row becomes a one-term
 * query for a token from its title/description, and BM25 is scored on whether
 * the source row appears in the top k. No network, no model.
 */
export function evaluateSearch(db, { queries = 100, k = 10 } = {}) {
  ensureSearchIndex(db);
  const rows = db.prepare("SELECT id, url, title, description FROM urls ORDER BY url").all();
  let evaluated = 0, hits = 0, reciprocal = 0;
  for (const row of rows) {
    if (evaluated >= queries) break;
    const token = evalToken(row);
    if (!token) continue;
    const results = searchUrls(db, token, { limit: k });
    if (!results.length) continue;
    evaluated++;
    const rank = results.findIndex((r) => r.id === row.id || r.url === row.url);
    if (rank >= 0) {
      hits++;
      reciprocal += 1 / (rank + 1);
    }
  }
  return {
    queries: evaluated,
    k,
    hits,
    hitRate: evaluated ? hits / evaluated : 0,
    mrr: evaluated ? reciprocal / evaluated : 0,
  };
}

/** Open the offline DB for search; a missing path is a named error, not a stack. */
export function openSearchDb(file) {
  if (!file) {
    throw new Error("pipeline.offlineDb is not configured in skyhook.config.json - run `skyhook pull` first");
  }
  if (!existsSync(file)) {
    throw new Error(`offline DB not found: ${file} - run \`skyhook pull\` first`);
  }
  return new Database(file, { readonly: false });
}
