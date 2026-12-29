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
import { loadConfig } from "../src/config.js";
import { buildIndex, discoverSeeders, resolveSeeder } from "../src/engine/seeder-engine.js";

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
  // A stub runner in place of seed-table.js: it prints the argv it was given and exits 0, so the
  // engine's own plumbing is what the assertions cover.
  writeFileSync(join(seedersDir, "seed-table.js"), [
    "/**",
    " * seed-table.js - Table Runner seeder",
    " * Access: RSS feed \u2192 Sitemap",
    " */",
    "console.log(`argv ${process.argv.slice(2).join(\" \")}`);",
    "console.log(\"Staged: 0 | Total: 0\");",
    "",
  ].join("\n"));

  const { runOne } = await import("../src/engine/seeder-engine.js");
  const entry = discoverSeeders().find((s) => s.source === "table-one");
  const result = await runOne({ ...entry, maxAgeDays: null, skipHeadless: true }, { verbose: false });
  assert.equal(result.status, "ok");
  // `runOne` returns a summary, not the child's stdout; the per-source log is what a person reads.
  assert.match(readFileSync(join(stateDir, "logs", "table-one.log"), "utf8"), /argv --stage-only --source table-one/);

  const scripted = await runOne({ ...discoverSeeders().find((s) => s.source === "scripted"), maxAgeDays: null }, { verbose: false });
  assert.equal(scripted.status, "ok");
  const scriptedLog = readFileSync(join(stateDir, "logs", "scripted.log"), "utf8");
  assert.match(scriptedLog, /argv --stage-only/);
  assert.ok(!scriptedLog.includes("--source"));
});

