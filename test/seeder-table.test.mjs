/**
 * seeder-table.test.mjs - a table row is a source like any other.
 *
 * The fixtures are a throwaway project: one scripted seeder, a two-row table and a config that
 * points at both. Nothing here reaches the network; `runOne` is exercised through a stub script
 * that prints its own argv, so what the engine passes is what the test reads back.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { loadConfig } from "../src/config.js";
import { buildIndex, discoverSeeders, resolveSeeder } from "../src/engine/seeder-engine.js";
import { rowConfig, runTableSeeder } from "../src/engine/seeder-sources.js";

const root = process.cwd();
const tmp = join(root, `.tmp-seeder-table-${process.pid}`);
const seedersDir = join(tmp, "seeders");
const stateDir = join(tmp, "state");
const tableFile = join(tmp, "seeder-sources.json");

mkdirSync(seedersDir, { recursive: true });
mkdirSync(stateDir, { recursive: true });

writeFileSync(join(seedersDir, "seed-scripted.js"), `/**
 * seed-scripted.js \u2014 Scripted Source seeder
 * Category: CATEGORY.SCIENCE \u2192 SUBCATEGORY.SPACE_ASTRONOMY
 * Access: RSS feed
 * Description: A hand-written seeder.
 */
import { appendFileSync } from "fs";
appendFileSync(${JSON.stringify(join(tmp, "argv.log"))}, "scripted " + process.argv.slice(2).join(" ") + "\\n");
console.log("argv " + process.argv.slice(2).join(" "));
`);
writeFileSync(join(seedersDir, "seed-table.js"), `/**
 * seed-table.js \u2014 Table Runner seeder
 * Access: RSS feed \u2192 Sitemap
 */
`);

writeFileSync(tableFile, JSON.stringify({
  version: 1,
  sources: [
    {
      source: "table-one", displayName: "Table One", siteDomain: "one.example.com",
      feed: "https://one.example.com/feed/", articlePath: "/posts/", category: "TECHNOLOGY",
      subcategory: "PROGRAMMING_SOFTWARE", score: 0.8,
    },
    {
      source: "table-two", displayName: "Table Two", siteDomain: "two.example.org",
      articlePath: "\\d{4}", category: "HISTORY_IDEAS", subcategory: "LEGAL_HISTORY_CONSTITUTIONAL",
      score: 0.6,
    },
    {
      source: "scripted", displayName: "Shadowed By The File", siteDomain: "shadow.example.com",
      feed: "https://shadow.example.com/feed/", articlePath: "/x/", category: "TECHNOLOGY",
      subcategory: "PROGRAMMING_SOFTWARE", score: 0.5,
    },
  ],
}, null, 2) + "\n");

const configFile = join(tmp, "skyhook.config.json");
writeFileSync(configFile, JSON.stringify({
  seedersDir,
  seederSourcesFile: tableFile,
  categoriesFile: join(root, "config", "categories.json"),
  dataDir: stateDir,
  manifestFile: join(stateDir, "seeders-manifest.json"),
  descriptionsFile: join(stateDir, "seeders-descriptions.json"),
  stateDb: join(stateDir, "seeder-state.db"),
  logDir: join(stateDir, "logs"),
  stagedDir: join(stateDir, "staged"),
  settingsFile: join(stateDir, "settings.json"),
}, null, 2) + "\n");

loadConfig({ file: configFile, reload: true });

after(() => {
  loadConfig({ reload: true });
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("discovery lists scripted seeders and table rows, never the runner itself", () => {
  const found = discoverSeeders();
  assert.deepEqual(found.map((s) => s.source), ["scripted", "table-one", "table-two"]);
  const bySource = Object.fromEntries(found.map((s) => [s.source, s]));

  assert.equal(bySource["scripted"].script, "seed-scripted.js");
  assert.equal(bySource["scripted"].displayName, "Scripted Source");
  assert.equal(bySource["scripted"].table, undefined);

  assert.equal(bySource["table-one"].script, "seed-table.js");
  assert.equal(bySource["table-one"].table, true);
  assert.equal(bySource["table-one"].displayName, "Table One");
  assert.equal(bySource["table-one"].category, "TECHNOLOGY");
  assert.equal(bySource["table-one"].access, "RSS feed \u2192 Sitemap \u2192 Wayback");
  assert.equal(bySource["table-two"].access, "Sitemap \u2192 Wayback");
  assert.ok(!found.some((s) => s.source === "table"), "the runner is not a source");
});

test("a table row the schedule knows is indexed by slug, with its taxonomy ids", () => {
  writeFileSync(join(stateDir, "seeders-manifest.json"), JSON.stringify({
    defaults: { cadence: "weekly" },
    seeders: [{ script: "seed-table.js", cadence: "daily" }],
  }, null, 2) + "\n");

  const index = buildIndex();
  assert.equal(index.length, 3);
  const one = index.find((s) => s.source === "table-one");
  assert.equal(one.scheduled, true);
  assert.equal(one.cadence, "daily");
  assert.equal(one.categoryId, "TECHNOLOGY");
  assert.equal(one.categoryLabel, "Technology");
  assert.equal(one.subcategoryLabel, "Programming Software");

  assert.equal(resolveSeeder("table-two").source, "table-two");
  assert.equal(resolveSeeder("Table One").source, "table-one");

  writeFileSync(join(stateDir, "seeders-manifest.json"), JSON.stringify({ seeders: [] }, null, 2) + "\n");
});

test("a manifest entry for the runner schedules every table row and no script", () => {
  writeFileSync(join(stateDir, "seeders-manifest.json"), JSON.stringify({
    seeders: [{ script: "seed-table.js", cadence: "daily" }],
  }, null, 2) + "\n");
  const index = buildIndex();
  assert.deepEqual(index.filter((s) => s.scheduled).map((s) => s.source), ["table-one", "table-two"]);
  assert.equal(index.find((s) => s.source === "scripted").cadence, "manual");
  writeFileSync(join(stateDir, "seeders-manifest.json"), JSON.stringify({ seeders: [] }, null, 2) + "\n");
});

test("runOne names the row on a table entry's command line and stays silent for a script", async () => {
  // A stub runner in place of seed-table.js: it records the argv it was given and exits 0, so the
  // engine's own plumbing is what the assertions cover. Both children write that record to a file
  // before they exit, so the result does not depend on how a pipe flushes.
  writeFileSync(join(seedersDir, "seed-table.js"), [
    "/**",
    " * seed-table.js - Table Runner seeder",
    " * Access: RSS feed \u2192 Sitemap",
    " */",
    "import { appendFileSync } from \"fs\";",
    `appendFileSync(${JSON.stringify(join(tmp, "argv.log"))}, "table " + process.argv.slice(2).join(" ") + "\\n");`,
    "console.log(\"Staged: 0 | Total: 0\");",
    "",
  ].join("\n"));

  const { runOne } = await import("../src/engine/seeder-engine.js");
  const entry = discoverSeeders().find((s) => s.source === "table-one");
  const result = await runOne({ ...entry, maxAgeDays: null, skipHeadless: true }, { verbose: false });
  assert.equal(result.status, "ok");

  const scripted = await runOne({ ...discoverSeeders().find((s) => s.source === "scripted"), maxAgeDays: null }, { verbose: false });
  assert.equal(scripted.status, "ok");

  const lines = readFileSync(join(tmp, "argv.log"), "utf8").trim().split(/\r?\n/);
  assert.deepEqual(lines, ["table --stage-only --source table-one", "scripted --stage-only"]);
  // The per-source log is still where a person reads what a run did.
  assert.match(readFileSync(join(stateDir, "logs", "table-one.log"), "utf8"), /Staged: 0/);
});


test("a row becomes the config a hand-written seeder would have spelled out", () => {
  const table = JSON.parse(readFileSync(tableFile, "utf8")).sources[0];
  const config = rowConfig({
    ...table,
    articlePathRegex: new RegExp(table.articlePath, "i"),
    siteSuffixRegex: new RegExp(".", "i"),
    cacheFileName: `${table.source}.json`,
    maxArticles: 500,
    siteSuffix: ".",
  });
  assert.equal(config.siteDomain, table.siteDomain);
  assert.equal(config.displayName, table.displayName);
  assert.equal(config.feedUrl, table.feed);
  assert.equal(config.source, table.source);
  assert.equal(config.cacheFileName, `${table.source}.json`);
  assert.equal(config.category_id, table.category);
  assert.equal(config.subcategory_id, table.subcategory);
  assert.equal(config.seeder_score, table.score);
  assert.equal(config.maxArticles, 500);
  assert.ok(config.articlePathRegex.test("/posts/a-post"));
  assert.equal(config.siteSuffixRegex.source, ".");

  // Without a feed the row asks for the sitemap tiers, and no maxArticles means the seeder's own.
  const sitemapFirst = rowConfig({
    source: "two", displayName: "Two", siteDomain: "two.example.org", feed: null,
    articlePathRegex: /\d{4}/, siteSuffixRegex: /$^/, category: "HISTORY_IDEAS",
    subcategory: "LEGAL_HISTORY_CONSTITUTIONAL", score: 0.6, maxArticles: null,
    cacheFileName: "two.json",
  });
  assert.equal("feedUrl" in sitemapFirst, false);
  assert.equal("maxArticles" in sitemapFirst, false);
});

test("runTableSeeder hands the row to the seeder and names the slug on both refusals", async () => {
  let seen = null;
  const ran = await runTableSeeder({
    argv: ["node", "seed-table.js", "--source", "table-one", "--stage-only"],
    file: tableFile,
    seed: (config) => { seen = config; return config; },
  });
  assert.equal(seen.source, "table-one");
  assert.equal(seen.feedUrl, "https://one.example.com/feed/");
  assert.equal(ran.source, "table-one");

  const savedExit = process.exitCode;
  const silent = await runTableSeeder({ argv: ["node", "seed-table.js"], file: tableFile, seed: () => "ran" });
  assert.equal(silent, null);
  assert.equal(process.exitCode, 2);

  process.exitCode = savedExit;
  const unknown = await runTableSeeder({ argv: ["node", "seed-table.js", "--source", "no-such-row"], file: tableFile, seed: () => "ran" });
  assert.equal(unknown, null);
  assert.equal(process.exitCode, 2);
  process.exitCode = savedExit;
});

test("init scaffolds the table and the runner, and the project lists every row", () => {
  const project = join(tmp, "project");
  mkdirSync(project, { recursive: true });
  const bin = join(root, "bin", "skyhook.js");

  const init = spawnSync(process.execPath, [bin, "init", "--yes"], { cwd: project, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);

  const config = JSON.parse(readFileSync(join(project, "skyhook.config.json"), "utf8"));
  assert.equal(config.seederSourcesFile, "config/seeder-sources.json");
  assert.ok(readFileSync(join(project, "config", "seeder-sources.json"), "utf8").includes("\"sources\""));
  assert.ok(readFileSync(join(project, "seeders", "seed-table.js"), "utf8").includes("runTableSeeder"));

  const second = spawnSync(process.execPath, [bin, "init", "--yes"], { cwd: project, encoding: "utf8" });
  assert.notEqual(second.status, 0, "a second init in the same directory is refused");

  const list = spawnSync(process.execPath, [bin, "list"], { cwd: project, encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  // 260 table rows plus the example seeder init copies.
  assert.match(list.stdout, /total 261/, list.stdout);
});
