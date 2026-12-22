/**
 * search.test.mjs - FTS5 BM25 ranking, the CLI search verb, and the local eval.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import {
  searchUrls, evaluateSearch, ensureSearchIndex,
} from "../src/core/search.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, `.tmp-search-${process.pid}`);
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

function fixture(name) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "offline.db");
  const db = new Database(file);
  db.exec(`CREATE TABLE urls (
    id TEXT PRIMARY KEY, url TEXT, title TEXT, description TEXT,
    approved INTEGER DEFAULT 1, inactive INTEGER DEFAULT 0
  )`);
  const insert = db.prepare("INSERT INTO urls (id, url, title, description) VALUES (?, ?, ?, ?)");
  insert.run("u1", "https://example.com/coffee", "Coffee brewing guide", "how to make pour over coffee at home");
  insert.run("u2", "https://example.com/tea", "Tea guide", "coffee is mentioned here only in passing");
  insert.run("u3", "https://example.com/space", "Astronomy", "stars and galaxies");
  return { db, dir, file };
}

test("a search ranks by BM25 with title weighted over description", () => {
  const { db } = fixture("ranking");
  try {
    const results = searchUrls(db, "coffee", { limit: 10, rebuild: true });
    assert.equal(results.length, 2, "only rows matching coffee are returned");
    assert.equal(results[0].id, "u1", "the title match outranks the description match");
    assert.equal(results[1].id, "u2");
    assert.ok(results[0].score < results[1].score, "bm25 is lower for the better match");
    assert.ok(results.every((row) => typeof row.score === "number"));
  } finally {
    db.close();
  }
});

test("the index builds on first search and rebuilds when the row count changes", () => {
  const { db } = fixture("auto-build");
  try {
    const first = searchUrls(db, "astronomy");
    assert.equal(first.length, 1);
    assert.equal(first[0].id, "u3");
    assert.equal(ensureSearchIndex(db).rebuilt, false, "a current index is reused");

    db.prepare("INSERT INTO urls (id, url, title, description) VALUES (?, ?, ?, ?)")
      .run("u4", "https://example.com/garden", "Garden notes", "tomatoes and basil");
    const added = searchUrls(db, "tomatoes");
    assert.equal(added.length, 1, "the new row is found after the count-triggered rebuild");
    assert.equal(added[0].id, "u4");
  } finally {
    db.close();
  }
});

test("FTS5 operators in user input are treated as literal terms", () => {
  const { db } = fixture("quoting");
  try {
    assert.doesNotThrow(() => searchUrls(db, 'coffee OR NOT (tea "', { rebuild: true }));
    assert.deepEqual(searchUrls(db, "   "), []);
  } finally {
    db.close();
  }
});

test("evaluateSearch runs a local query set and reports hit rate and MRR", () => {
  const { db } = fixture("eval");
  try {
    const report = evaluateSearch(db, { queries: 100, k: 10 });
    assert.equal(report.queries, 3, "each of the three rows made a query");
    assert.equal(report.hits, 3, "each distinctive term retrieves its own row");
    assert.equal(report.hitRate, 1);
    assert.ok(report.mrr > 0.9);
  } finally {
    db.close();
  }
});

test("the search CLI verb ranks the offline DB and the eval script runs", () => {
  const { db, dir, file } = fixture("cli");
  db.close();
  writeFileSync(join(dir, "skyhook.config.json"), JSON.stringify({
    dataDir: join(dir, ".skyhook"),
    pipeline: { offlineDb: file },
  }) + "\n");
  const cli = spawnSync(process.execPath, [join(root, "bin", "skyhook.js"), "search", "coffee"], {
    cwd: dir, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(cli.status, 0, `search exited cleanly (stderr: ${cli.stderr})`);
  assert.match(cli.stdout, /Coffee brewing guide/);
  assert.match(cli.stdout, /bm25/);

  const evalRun = spawnSync(process.execPath, [join(root, "scripts", "eval-search.mjs"), "--db", file, "--queries", "3", "--json"], {
    cwd: root, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(evalRun.status, 0, `eval script exited cleanly (stderr: ${evalRun.stderr})`);
  const report = JSON.parse(evalRun.stdout);
  assert.equal(report.queries, 3);
  assert.equal(report.k, 10);

  const script = readFileSync(join(root, "scripts", "eval-search.mjs"), "utf8");
  assert.match(script, /--queries/, "the eval script carries the ~100-query option");
  assert.match(script, /evaluateSearch/);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.optionalDependencies };
  assert.equal(
    Object.keys(deps).some((dep) => /sqlite-vec|faiss|hnsw|vector|embedding/i.test(dep)),
    false,
    "no vector dependency is added without measured numbers",
  );
  const index = readFileSync(join(root, "docs", "README.md"), "utf8");
  assert.ok(index.includes("search.md"), "docs/README.md lists the search page");
});
