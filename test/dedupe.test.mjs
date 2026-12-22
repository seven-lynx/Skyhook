/**
 * dedupe.test.mjs - the compare key, content digest and tiered duplicate flags.
 *
 * The compare key must collapse query-argument orders without rewriting the
 * fetch URL; exact duplicates collapse, while a SimHash near-duplicate stays in
 * the output flagged for curation. The sidecar table must exist beside the
 * known-URLs index and never alter the user's schema.json column map.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import { upsertUrls } from "../src/core/seed.js";
import {
  urlKey, contentHash, simhash64, hamming64, annotateDuplicates,
  ensureDedupeSchema, upsertDedupeRow,
} from "../src/core/dedupe.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, `.tmp-dedupe-${process.pid}`);
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const NEAR_A = "the quick brown fox jumps over the lazy dog while the quiet meadow wakes at dawn and birds sing softly in the tall green trees beside the winding river where children play and travelers rest before the long road home";
const NEAR_B = "the quick brown fox jumps over the changed dog while the quiet meadow wakes at dawn and birds sing softly in the tall green trees beside the winding river where children play and travelers rest before the long road home";

test("urlKey sorts query arguments and applies syntax normalization only", () => {
  assert.equal(
    urlKey("HTTP://www.Example.COM:80/a/../p?b=2&a=1#frag"),
    urlKey("http://www.example.com/p?a=1&b=2"),
  );
  assert.equal(urlKey("HTTP://www.Example.COM:80/a/../p?b=2&a=1#frag"), "http://www.example.com/p?a=1&b=2");
  // Unreserved percent-encodings decode; others uppercase.
  assert.equal(urlKey("http://example.com/%7Euser/%41/%2f"), "http://example.com/~user/A/%2F");
  // Local policy is not part of the compare key.
  assert.equal(
    urlKey("https://www.example.com/x/?utm_source=news&b=2"),
    "https://www.example.com/x/?b=2&utm_source=news",
  );
  assert.equal(urlKey("http://example.com"), "http://example.com/", "empty path becomes /");
  assert.equal(urlKey("not a url"), null);
  assert.equal(urlKey("ftp://example.com/x"), null);
});

test("contentHash normalizes whitespace and is null for empty content", () => {
  const a = contentHash({ title: "  Hello   World ", description: "A short\ndescription" });
  const b = contentHash({ title: "Hello World", description: "A short description" });
  assert.equal(a, b);
  assert.equal(a.length, 64);
  assert.equal(contentHash({ title: "Hello", description: "Different" }) === a, false);
  assert.equal(contentHash({ title: "", description: "   " }), null);
});

test("SimHash flags a near-duplicate without merging it", () => {
  const a = simhash64(NEAR_A);
  const b = simhash64(NEAR_B);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.ok(hamming64(a, b) <= 3, `expected a near pair, got distance ${hamming64(a, b)}`);

  const rows = annotateDuplicates([
    { url: "https://example.com/a", title: NEAR_A },
    { url: "https://example.com/b", title: NEAR_B },
  ]);
  assert.equal(rows.length, 2, "near-duplicate rows are kept");
  assert.equal(rows[0].duplicate_of, undefined, "the first row is the primary");
  assert.equal(rows[1].duplicate_of, "https://example.com/a");
  assert.equal(rows[1].duplicate_tier, "simhash");
});

test("tiered dedupe collapses query-order and content duplicates but keeps near-dups", async () => {
  const dir = join(tmp, "pipeline");
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const file = join(dir, "skyhook.config.json");
  writeFileSync(file, JSON.stringify({
    dataDir,
    stagedDir: join(dir, "staged"),
    logDir: join(dir, "logs"),
    stateDb: join(dataDir, "seeder-state.db"),
    storage: { provider: "stage" },
  }) + "\n");
  loadConfig({ file, reload: true });

  const fetchA = "http://www.Example.com:80/a/../p?b=2&a=1#frag";
  const rows = [
    { url: fetchA, title: NEAR_A, description: "", source: "dedupe" },
    { url: "http://www.example.com/p?a=1&b=2", title: "other", description: "other", source: "dedupe" },
    { url: "https://example.org/content", title: NEAR_A, description: "", source: "dedupe" },
    { url: "https://example.net/near", title: NEAR_B, description: "", source: "dedupe" },
  ];
  const result = await upsertUrls(rows, {
    fetchOg: false, checkLive: false, requireTitle: false, stageOnly: false,
  });
  assert.equal(result.inserted, 2, "one URL-key dup and one content-hash dup are dropped; near-dup stays");

  const lines = readFileSync(join(dir, "staged", "dedupe.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  const first = lines.find((r) => r.title === NEAR_A);
  const near = lines.find((r) => r.title === NEAR_B);
  assert.equal(first.url, fetchA, "the fetch URL is unchanged");
  assert.equal(first.url_key, "http://www.example.com/p?a=1&b=2", "query orders share one key");
  assert.match(first.content_hash, /^[0-9a-f]{64}$/);
  assert.equal(near.url, "https://example.net/near", "the near-dup keeps its own fetch URL");
  assert.equal(near.duplicate_of, fetchA, "the near-dup is flagged against the primary");
  assert.equal(near.duplicate_tier, "simhash");
});

test("url_dedupe sidecar lives beside known_urls and never touches schema.json", () => {
  const db = new Database(":memory:");
  try {
    ensureDedupeSchema(db);
    const url = "https://example.com/x?a=1&b=2";
    upsertDedupeRow(db, { url, title: "Title", description: "Desc" });
    const row = db.prepare("SELECT * FROM url_dedupe WHERE url = ?").get(url);
    assert.equal(row.url_key, "https://example.com/x?a=1&b=2");
    assert.match(row.content_hash, /^[0-9a-f]{64}$/);
    assert.match(row.simhash, /^[0-9a-f]{16}$/);
    assert.equal(row.duplicate_of, null);
  } finally {
    db.close();
  }
  const schema = JSON.parse(readFileSync(join(root, "config", "schema.json"), "utf8"));
  for (const col of ["url_key", "content_hash", "simhash", "duplicate_of"]) {
    assert.equal(Object.values(schema.columns).includes(col), false, `schema.json must not add ${col}`);
  }
});
