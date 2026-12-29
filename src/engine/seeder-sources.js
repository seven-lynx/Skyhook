/**
 * seeder-sources.js - the shipped table of data-driven seeder definitions.
 *
 * A seeder used to be a file per site. That is fine for three sites and unmanageable for two
 * hundred and sixty, which is what discovery actually needs: source count, not crawl speed, is
 * what stands between this repo and its targets. So the definitions are data -
 * `config/seeder-sources.json`, one row per source - and one file, `seeders/seed-table.js`, runs
 * any row by slug. Discovery still reports one source per row, so scheduling, state, logs and the
 * GUI see exactly what a hand-written `seed-*.js` gave them.
 *
 * A row:
 *
 *   source        slug; what state, logs and the schedule are keyed on
 *   displayName   human name shown in the GUI and the TUI
 *   siteDomain    host only - no scheme, no path
 *   feed          optional absolute RSS/Atom URL; without it the sitemap tier leads, then Wayback
 *   articlePath   regex source matched against a URL path, compiled case-insensitively
 *   category      an id from config/categories.json
 *   subcategory   an id that belongs to that category
 *   score         the seeder_score hint every seeder already takes, 0.0-1.0
 *   maxArticles   optional cap, when a source should not keep Skyhook's 2000
 *
 * `siteSuffix` is derived from the domain unless a row sets it: a title that ends
 * `<separator><domain>` is stripped, which is what the hand-written seeders spell out.
 */
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import { getConfig } from "../config.js";
import { CATEGORY, SUBCATEGORY, seedRssWithFallbacks } from "../core/seed.js";

/** The one file that runs a table row; discovery must not list it as a source of its own. */
export const TABLE_SCRIPT = "seed-table.js";

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const HOST = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+$/i;
const FEED = /^https?:\/\/[^\s]+$/i;

/** The table file, resolved per call: a host may repoint `getConfig()`. */
export function seederTableFile() {
  return getConfig().seederSourcesFile;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The title-suffix pattern a hand-written seeder would spell out for this domain. */
export function defaultSiteSuffix(siteDomain) {
  const host = String(siteDomain ?? "").replace(/^www\./, "");
  return `\\s*[-|]\\s*${escapeRegExp(host)}\\s*$`;
}

/** Compile a pattern case-insensitively, or null when it does not compile. */
function tryRegex(source) {
  try {
    return new RegExp(source, "i");
  } catch {
    return null;
  }
}

/** Subcategory id -> category id, read from the taxonomy the config names. */
function loadTaxonomy(file) {
  const raw = JSON.parse(readFileSync(resolve(file), "utf8"));
  return new Map((raw.subcategories ?? []).map((s) => [s.id, s.category]));
}

/**
 * Validate a table's text and return `{ rows, errors }`.
 *
 * Errors carry the zero-based index of the row in `sources` and the field they came from, so a
 * caller can name the line a person has to edit. With no `taxonomy` given, the category and
 * subcategory checks are skipped; everything else is decided from the row itself.
 */
export function parseSeederTable(text, { taxonomy = null } = {}) {
  const errors = [];
  const rows = [];
  let doc;
  try {
    doc = JSON.parse(String(text));
  } catch (err) {
    return { rows: [], errors: [{ index: null, field: "json", message: err.message }] };
  }
  if (!doc || !Array.isArray(doc.sources)) {
    return { rows: [], errors: [{ index: null, field: "sources", message: "expected an object with a sources array" }] };
  }

  const seen = new Map();
  doc.sources.forEach((row, index) => {
    const fail = (field, message) => errors.push({ index, field, message, source: row?.source ?? null });
    if (!row || typeof row !== "object") {
      fail("row", "not an object");
      return;
    }

    const source = String(row.source ?? "").trim();
    if (!source) fail("source", "missing");
    else if (!SLUG.test(source)) fail("source", `"${source}" is not a slug (lower-case letters, digits, hyphens)`);
    else if (seen.has(source)) fail("source", `"${source}" already appears at row ${seen.get(source)}`);
    else seen.set(source, index);

    const displayName = String(row.displayName ?? "").trim();
    if (!displayName) fail("displayName", "missing");

    const siteDomain = String(row.siteDomain ?? "").trim();
    if (!siteDomain) fail("siteDomain", "missing");
    else if (siteDomain.includes("://") || siteDomain.includes("/")) fail("siteDomain", `"${siteDomain}" must be a host, not a URL`);
    else if (!HOST.test(siteDomain)) fail("siteDomain", `"${siteDomain}" is not a host`);

    let feed = null;
    if (row.feed != null) {
      feed = String(row.feed).trim();
      if (!FEED.test(feed)) fail("feed", `"${feed}" is not an absolute http(s) URL`);
    }

    const articlePath = String(row.articlePath ?? "").trim();
    if (!articlePath) fail("articlePath", "missing");
    else if (!tryRegex(articlePath)) fail("articlePath", `"${articlePath}" does not compile`);

    const category = String(row.category ?? "").trim();
    const subcategory = String(row.subcategory ?? "").trim();
    if (!category) fail("category", "missing");
    if (!subcategory) fail("subcategory", "missing");
    if (taxonomy && category && subcategory) {
      if (!taxonomy.has(subcategory)) fail("subcategory", `"${subcategory}" is not in the taxonomy`);
      else if (taxonomy.get(subcategory) !== category) fail("subcategory", `"${subcategory}" belongs to ${taxonomy.get(subcategory)}, not ${category}`);
    }

    const score = row.score;
    if (typeof score !== "number" || Number.isNaN(score)) fail("score", "missing or not a number");
    else if (score < 0 || score > 1) fail("score", `${score} is outside 0.0-1.0`);

    let maxArticles = null;
    if (row.maxArticles != null) {
      maxArticles = Number(row.maxArticles);
      if (!Number.isInteger(maxArticles) || maxArticles < 1) fail("maxArticles", `${row.maxArticles} is not a positive integer`);
    }

    const siteSuffix = row.siteSuffix != null ? String(row.siteSuffix) : defaultSiteSuffix(siteDomain);
    if (row.siteSuffix != null && !tryRegex(siteSuffix)) fail("siteSuffix", `"${siteSuffix}" does not compile`);

    rows.push({
      index,
      source,
      displayName,
      siteDomain,
      feed,
      articlePath,
      articlePathRegex: tryRegex(articlePath),
      siteSuffix,
      siteSuffixRegex: tryRegex(siteSuffix),
      category,
      subcategory,
      score,
      maxArticles,
      cacheFileName: `${source}.json`,
    });
  });

  return { rows, errors };
}

/**
 * Read and validate the table. A missing file is an empty table - an install from before the
 * table existed has no rows, and must not fail to list its seeders. A file that is present and
 * wrong throws, because 260 sources vanishing quietly is worse than a command that stops.
 */
export function loadSeederTable(file = seederTableFile(), { taxonomyFile } = {}) {
  if (!existsSync(file)) return { file, rows: [], errors: [] };
  const table = loadTaxonomy(taxonomyFile ?? getConfig().categoriesFile);
  const { rows, errors } = parseSeederTable(readFileSync(file, "utf8"), { taxonomy: table });
  if (errors.length) {
    const first = errors.slice(0, 5).map((e) => `  row ${e.index}: ${e.field} - ${e.message}`).join("\n");
    throw new Error(`seeder table ${file} has ${errors.length} invalid row(s):\n${first}`);
  }
  return { file, rows, errors };
}

/** One row by slug, or null. */
export function seederRow(source, { file } = {}) {
  const slug = String(source ?? "").trim();
  if (!slug) return null;
  return loadSeederTable(file).rows.find((row) => row.source === slug) ?? null;
}

/**
 * Discovery-shaped entries, one per row - what `discoverSeeders()` unions with the directory.
 * `script` is the shared runner and `table` tells `runOne` to name the row on its command line.
 */
export function tableSeeders({ file } = {}) {
  return loadSeederTable(file).rows.map((row) => ({
    script: TABLE_SCRIPT,
    source: row.source,
    displayName: row.displayName,
    category: row.category,
    subcategory: row.subcategory,
    access: row.feed ? "RSS feed \u2192 Sitemap \u2192 Wayback" : "Sitemap \u2192 Wayback",
    description: null,
    table: true,
    siteDomain: row.siteDomain,
    feed: row.feed,
    score: row.score,
  }));
}

/**
 * A row as `seedRssWithFallbacks` takes it - the same shape a `seed-*.js` spells out, with the
 * taxonomy resolved the way `CATEGORY.X` resolves in a hand-written seeder (a mapped external id
 * when the user's categories.json carries one, the id otherwise).
 */
export function rowConfig(row) {
  const config = {
    siteDomain: row.siteDomain,
    cacheFileName: row.cacheFileName,
    displayName: row.displayName,
    articlePathRegex: row.articlePathRegex,
    siteSuffixRegex: row.siteSuffixRegex,
    category_id: CATEGORY[row.category] ?? row.category,
    subcategory_id: SUBCATEGORY[row.subcategory] ?? row.subcategory,
    source: row.source,
    seeder_score: row.score,
  };
  if (row.feed) config.feedUrl = row.feed;
  if (row.maxArticles != null) config.maxArticles = row.maxArticles;
  return config;
}

/** The value after `--flag`, or null. */
function flagValue(argv, flag) {
  const args = argv ?? [];
  const at = args.indexOf(flag);
  if (at === -1) return null;
  const value = args[at + 1];
  return value && !value.startsWith("--") ? value : null;
}

/**
 * Run one table row. This is what `seeders/seed-table.js` calls with the engine's
 * `--source <slug>`; the refusal paths exit 2 before any request, so a mistyped slug costs
 * nothing. `seed` is injectable so a test can read the config without a network.
 */
export async function runTableSeeder({ argv = process.argv, file, seed = seedRssWithFallbacks } = {}) {
  const slug = flagValue(argv, "--source");
  if (!slug) {
    console.error("seed-table: pass --source <slug>; the slugs are the sources in config/seeder-sources.json");
    process.exitCode = 2;
    return null;
  }
  const row = seederRow(slug, { file });
  if (!row) {
    console.error(`seed-table: no row "${slug}" in ${file ?? seederTableFile()}`);
    process.exitCode = 2;
    return null;
  }
  return seed(rowConfig(row));
}
