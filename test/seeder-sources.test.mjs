/**
 * seeder-sources.test.mjs - the data-driven seeder table and its loader.
 *
 * The shipped table is asserted as shipped: 260 rows, every one resolving against
 * config/categories.json, every article path compiling. The defect cases are fixtures, each one
 * carrying a single mistake, so a rejected row names the index a person has to edit.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { join } from "path";
import {
  TABLE_SCRIPT, defaultSiteSuffix, loadSeederTable, parseSeederTable, seederRow, seederTableFile,
  tableSeeders,
} from "../src/engine/seeder-sources.js";

const root = process.cwd();
const tableFile = join(root, "config", "seeder-sources.json");
const taxonomyFile = join(root, "config", "categories.json");

function fixture(sources, extra = {}) {
  return JSON.stringify({ version: 1, sources, ...extra });
}

const valid = {
  source: "example-feed",
  displayName: "Example",
  siteDomain: "www.example.com",
  feed: "https://www.example.com/feed/",
  articlePath: "/articles/[a-z0-9-]+/",
  category: "TECHNOLOGY",
  subcategory: "PROGRAMMING_SOFTWARE",
  score: 0.7,
};

test("the shipped table parses to 260 unique rows against the shipped taxonomy", () => {
  const shipped = JSON.parse(readFileSync(tableFile, "utf8"));
  assert.equal(shipped.sources.length, 260);

  const { rows, errors } = loadSeederTable(tableFile, { taxonomyFile });
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 260);
  assert.equal(new Set(rows.map((r) => r.source)).size, 260);
  assert.equal(new Set(rows.map((r) => r.subcategory)).size, 13);
  assert.equal(rows.filter((r) => r.feed == null).length, 97);
  for (const row of rows) assert.ok(row.articlePathRegex instanceof RegExp, `${row.source} compiles`);
  assert.ok(rows.every((r) => r.score >= 0 && r.score <= 1));
});

test("the shipped table is what the default config path names", () => {
  assert.equal(seederTableFile(), "config/seeder-sources.json");
});

test("a valid row keeps its fields and gets a derived cache name and title suffix", () => {
  const { rows, errors } = parseSeederTable(fixture([valid]));
  assert.deepEqual(errors, []);
  const [row] = rows;
  assert.equal(row.source, "example-feed");
  assert.equal(row.feed, "https://www.example.com/feed/");
  assert.equal(row.cacheFileName, "example-feed.json");
  assert.equal(row.siteSuffix, "\\s*[-|]\\s*example\\.com\\s*$");
  assert.equal(row.maxArticles, null);
  assert.ok(row.articlePathRegex.test("/articles/a-post/"));
});

test("a row without a feed is legal: the sitemap tier leads", () => {
  const { rows, errors } = parseSeederTable(fixture([{ ...valid, feed: undefined }]));
  assert.deepEqual(errors, []);
  assert.equal(rows[0].feed, null);
});

test("defaultSiteSuffix strips www and escapes the host", () => {
  assert.equal(defaultSiteSuffix("www.example.com"), "\\s*[-|]\\s*example\\.com\\s*$");
  assert.equal(defaultSiteSuffix("news.example.co.uk"), "\\s*[-|]\\s*news\\.example\\.co\\.uk\\s*$");
});

test("each defect is rejected with its row index and field", () => {
  const cases = [
    [{ ...valid, source: "Not A Slug" }, "source"],
    [{ ...valid, source: "example-feed" }, "source"],
    [{ ...valid, displayName: "  " }, "displayName"],
    [{ ...valid, siteDomain: "https://www.example.com/feed" }, "siteDomain"],
    [{ ...valid, siteDomain: "example" }, "siteDomain"],
    [{ ...valid, feed: "www.example.com/feed" }, "feed"],
    [{ ...valid, articlePath: "" }, "articlePath"],
    [{ ...valid, articlePath: "(" }, "articlePath"],
    [{ ...valid, category: "" }, "category"],
    [{ ...valid, subcategory: "NOT_A_SUBCATEGORY" }, "subcategory"],
    [{ ...valid, category: "SCIENCE" }, "subcategory"],
    [{ ...valid, score: 1.5 }, "score"],
    [{ ...valid, score: "0.7" }, "score"],
    [{ ...valid, maxArticles: 0 }, "maxArticles"],
    [{ ...valid, siteSuffix: "(" }, "siteSuffix"],
  ];
  for (const [row, field] of cases) {
    const { errors } = parseSeederTable(fixture([valid, row]), {
      taxonomy: new Map([["PROGRAMMING_SOFTWARE", "TECHNOLOGY"]]),
    });
    const hit = errors.find((e) => e.index === 1 && e.field === field);
    assert.ok(hit, `row 1 with a bad ${field} is rejected: ${JSON.stringify(errors)}`);
    assert.match(hit.message, /./);
  }
});

test("a duplicate source names the row that already claimed it", () => {
  const { errors } = parseSeederTable(fixture([valid, { ...valid }]));
  const dup = errors.find((e) => e.field === "source");
  assert.ok(dup);
  assert.match(dup.message, /already appears at row 0/);
});

test("a table that is not an object with sources is one error, not a crash", () => {
  assert.equal(parseSeederTable("{}").errors[0].field, "sources");
  assert.equal(parseSeederTable("[]").errors[0].field, "sources");
  assert.equal(parseSeederTable("not json").errors[0].field, "json");
});

test("taxonomy checks are skipped when no taxonomy is given", () => {
  const { errors } = parseSeederTable(fixture([{ ...valid, subcategory: "ANYTHING" }]));
  assert.deepEqual(errors, []);
});

test("a missing table is empty, and rows, slugs and discovery entries follow it", () => {
  const missing = join(root, ".tmp-seeder-sources-missing.json");
  assert.deepEqual(loadSeederTable(missing).rows, []);
  assert.equal(seederRow("example-feed", { file: missing }), null);

  const rows = loadSeederTable(tableFile, { taxonomyFile }).rows;
  const picked = seederRow(rows[0].source, { file: tableFile });
  assert.equal(picked.siteDomain, rows[0].siteDomain);

  const entries = tableSeeders({ file: tableFile });
  assert.equal(entries.length, 260);
  assert.ok(entries.every((e) => e.table === true && e.script === TABLE_SCRIPT));
  assert.ok(entries.some((e) => e.access === "Sitemap \u2192 Wayback"));
  assert.ok(entries.some((e) => e.access === "RSS feed \u2192 Sitemap \u2192 Wayback"));
});

