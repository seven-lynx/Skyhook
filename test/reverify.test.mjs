/**
 * reverify.test.mjs - the read-only liveness verb against a local server and a throwaway DB.
 *
 * No external network: every probe goes to a `node:http` server on 127.0.0.1. The DB cases pin the
 * tier A selection (thin kept out, staged/inactive/protected/unaassessed kept out), the flag modes,
 * the seeded sample, and the verdict buckets. A probe writes nothing, so the DB is opened readonly
 * in the selection tests: SQLite itself would reject an accidental write.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  BROWSER_UA, classifyStatus, probeUrl, rowsFromFile, runProbes, sampleRows, selectRows, summarize, wilson,
} from "../src/core/reverify.js";
import { normalizeRules } from "../src/core/cull.js";

const root = process.cwd();
const tmp = join(root, `.tmp-reverify-${process.pid}`);
const rules = normalizeRules({});
const USER_TABLES = ["ratings", "saved_urls", "collection_items", "shared_urls", "url_reports"];

const hits = [];
const server = createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  const path = (req.url ?? "").split("?")[0];
  if (path === "/slow") {
    setTimeout(() => { try { res.writeHead(200); res.end("late"); } catch { /* client gone */ } }, 300);
    return;
  }
  if (path === "/head-405" && req.method === "HEAD") { res.writeHead(405); res.end(); return; }
  if (path === "/blocked") { res.writeHead(403); res.end("no"); return; }
  if (path === "/dead") { res.writeHead(404); res.end("gone"); return; }
  if (path === "/head-misleading" && req.method === "HEAD") { res.writeHead(404); res.end(); return; }
  if (path === "/server-error") { res.writeHead(500); res.end("boom"); return; }
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end("<html><body>ok</body></html>");
});

let base = null;
await new Promise((resolve) => {
  server.listen(0, "127.0.0.1", () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
});

const opened = [];
after(async () => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  await new Promise((resolve) => server.close(resolve));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function makeDb(name) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "offline.db"));
  db.exec(`
    CREATE TABLE urls (
      id TEXT PRIMARY KEY, url TEXT, title TEXT, source TEXT,
      is_staged INTEGER DEFAULT 0, inactive INTEGER DEFAULT 0
    );
    CREATE TABLE local_url_quality (
      url_id TEXT PRIMARY KEY, quality_score INTEGER,
      is_spam INTEGER DEFAULT 0, is_parked INTEGER DEFAULT 0, is_broken INTEGER DEFAULT 0,
      is_thin INTEGER DEFAULT 0
    );
  `);
  for (const t of USER_TABLES) db.exec(`CREATE TABLE ${t} (id TEXT PRIMARY KEY, url_id TEXT)`);
  opened.push(db);
  return db;
}

function addUrl(db, { id, url = `https://${id}.example/page`, source = "test", staged = 0, inactive = 0, score = 8, spam = 0, parked = 0, broken = 0, thin = 0 }) {
  db.prepare("INSERT INTO urls (id, url, title, source, is_staged, inactive) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, url, `Title ${id}`, source, staged, inactive);
  if (score !== null) {
    db.prepare("INSERT INTO local_url_quality (url_id, quality_score, is_spam, is_parked, is_broken, is_thin) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, score, spam, parked, broken, thin);
  }
}

test("classifyStatus: refusal is not death and a 5xx is not proof", () => {
  assert.equal(classifyStatus(200), "alive");
  assert.equal(classifyStatus(301), "alive");
  assert.equal(classifyStatus(403), "blocked");
  assert.equal(classifyStatus(405), "blocked");
  assert.equal(classifyStatus(429), "blocked");
  assert.equal(classifyStatus(451), "blocked");
  assert.equal(classifyStatus(503), "blocked");
  assert.equal(classifyStatus(404), "dead");
  assert.equal(classifyStatus(410), "dead");
  assert.equal(classifyStatus(500), "unknown");
  assert.equal(classifyStatus(null), "unknown");
});

test("probeUrl: HEAD 200 is alive without a GET", async () => {
  hits.length = 0;
  const result = await probeUrl(`${base}/ok`, { timeoutMs: 2000 });
  assert.equal(result.verdict, "alive");
  assert.equal(result.finalStatus, 200);
  assert.equal(result.finalMethod, "HEAD");
  assert.deepEqual(hits, ["HEAD /ok"]);
});

test("probeUrl: HEAD 405 falls back to GET and stays alive", async () => {
  hits.length = 0;
  const result = await probeUrl(`${base}/head-405`, { timeoutMs: 2000 });
  assert.equal(result.headStatus, 405);
  assert.equal(result.getStatus, 200);
  assert.equal(result.verdict, "alive");
  assert.equal(result.finalMethod, "GET");
  assert.deepEqual(hits, ["HEAD /head-405", "GET /head-405"]);
});

test("probeUrl: a 403 on both methods is blocked, not dead", async () => {
  const result = await probeUrl(`${base}/blocked`, { timeoutMs: 2000 });
  assert.equal(result.headStatus, 403);
  assert.equal(result.getStatus, 403);
  assert.equal(result.verdict, "blocked");
});

test("probeUrl: a 404 on both methods is dead", async () => {
  const result = await probeUrl(`${base}/dead`, { timeoutMs: 2000 });
  assert.equal(result.verdict, "dead");
  assert.equal(result.finalStatus, 404);
});

test("probeUrl: a HEAD 404 that GETs a page is alive", async () => {
  const result = await probeUrl(`${base}/head-misleading`, { timeoutMs: 2000 });
  assert.equal(result.headStatus, 404);
  assert.equal(result.getStatus, 200);
  assert.equal(result.verdict, "alive");
});

test("probeUrl: a 5xx on both methods is unknown", async () => {
  const result = await probeUrl(`${base}/server-error`, { timeoutMs: 2000 });
  assert.equal(result.verdict, "unknown");
  assert.equal(result.finalStatus, 500);
});

test("probeUrl: a timeout is unknown and names itself", async () => {
  const result = await probeUrl(`${base}/slow`, { timeoutMs: 50 });
  assert.equal(result.verdict, "unknown");
  assert.equal(result.headError, "TIMEOUT");
});

test("the default user agent is a desktop browser, not a bot token", () => {
  assert.match(BROWSER_UA, /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\)/);
  assert.ok(!/skyhook/i.test(BROWSER_UA));
});

test("selectRows: tier A is the cull candidate set, not every low score", () => {
  const db = makeDb("tier-a");
  addUrl(db, { id: "deadlow", score: 1 });
  addUrl(db, { id: "good", score: 7 });
  addUrl(db, { id: "thin", score: 3, thin: 1 });
  addUrl(db, { id: "flagged", score: 7, broken: 1 });
  addUrl(db, { id: "parked", score: 7, parked: 1 });
  addUrl(db, { id: "staged", score: 1, staged: 1 });
  addUrl(db, { id: "inactive", score: 1, inactive: 1 });
  addUrl(db, { id: "protected", score: 1 });
  addUrl(db, { id: "unassessed", score: null });
  addUrl(db, { id: "sourcerow", score: 9, source: "s" });
  db.prepare("INSERT INTO ratings (id, url_id) VALUES ('r1', 'protected')").run();

  const rows = selectRows({ db, rules, mode: "tierA" });
  assert.deepEqual(rows.map((r) => r.id), ["deadlow", "flagged", "parked"]);
});

test("selectRows: --flag narrows tier A to one flag, and score keeps its cut", () => {
  const db = makeDb("flags");
  addUrl(db, { id: "broken", score: 7, broken: 1 });
  addUrl(db, { id: "broken-protected", score: 7, broken: 1 });
  addUrl(db, { id: "low", score: 1 });
  addUrl(db, { id: "spam", score: 7, spam: 1 });
  db.prepare("INSERT INTO saved_urls (id, url_id) VALUES ('s1', 'broken-protected')").run();

  assert.deepEqual(selectRows({ db, rules, mode: "flag", flag: "broken" }).map((r) => r.id), ["broken"]);
  assert.deepEqual(selectRows({ db, rules, mode: "flag", flag: "spam" }).map((r) => r.id), ["spam"]);
  assert.deepEqual(selectRows({ db, rules, mode: "flag", flag: "score" }).map((r) => r.id), ["low"]);
});

test("selectRows: --source takes every active, non-staged row, assessed or not", () => {
  const db = makeDb("source");
  addUrl(db, { id: "a", source: "s", score: 9 });
  addUrl(db, { id: "b", source: "s", score: null });
  addUrl(db, { id: "c", source: "other", score: 1 });
  addUrl(db, { id: "d", source: "s", score: 1, inactive: 1 });
  addUrl(db, { id: "e", source: "s", score: 1, staged: 1 });
  const rows = selectRows({ db, rules, mode: "source", source: "s" });
  assert.deepEqual(rows.map((r) => r.id), ["a", "b"]);
});

test("sampleRows: the seed decides membership, not the row order", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: `id-${String(i).padStart(2, "0")}`, url: `https://e/${i}` }));
  const first = sampleRows(rows, { size: 10, seed: 231 }).map((r) => r.id);
  const again = sampleRows(rows, { size: 10, seed: 231 }).map((r) => r.id);
  const reversed = sampleRows([...rows].reverse(), { size: 10, seed: 231 }).map((r) => r.id);
  const other = sampleRows(rows, { size: 10, seed: 232 }).map((r) => r.id);
  assert.equal(first.length, 10);
  assert.deepEqual(first, again);
  assert.deepEqual(first, reversed);
  assert.notDeepEqual(first, other);
  assert.deepEqual(sampleRows(rows, { size: 100, seed: 1 }).length, 40);
});

test("rowsFromFile: a report, a plain list and duplicates", () => {
  const dir = join(tmp, "files");
  mkdirSync(dir, { recursive: true });
  const report = join(dir, "report.json");
  writeFileSync(report, JSON.stringify({ kind: "skyhook-reverify", rows: [{ url: "https://a.example/x" }, { url: "https://b.example/y" }] }));
  assert.deepEqual(rowsFromFile(report).map((r) => r.url), ["https://a.example/x", "https://b.example/y"]);

  const plain = join(dir, "list.txt");
  writeFileSync(plain, "# comment\nhttps://a.example/x\n\nnot a url\nhttps://a.example/x\n");
  assert.deepEqual(rowsFromFile(plain).map((r) => r.url), ["https://a.example/x"]);
});

test("summarize: per-flag buckets count a row once per flag it carries", () => {
  const results = [
    { verdict: "alive", finalStatus: 200, score: 8, flags: { is_broken: true } },
    { verdict: "dead", finalStatus: 404, score: 1, flags: { is_broken: true } },
    { verdict: "blocked", finalStatus: 403, score: 8, flags: { is_parked: true } },
    { verdict: "unknown", finalStatus: 500, score: 2, flags: {} },
  ];
  const summary = summarize(results, { scoreAtMost: 2 });
  assert.deepEqual(summary.totals, { total: 4, alive: 1, blocked: 1, dead: 1, unknown: 1 });
  assert.deepEqual(summary.byFlag.is_broken, { total: 2, alive: 1, blocked: 0, dead: 1, unknown: 0 });
  assert.equal(summary.byFlag.is_parked.total, 1);
  assert.equal(summary.byFlag.score_at_most.total, 2);
  assert.deepEqual(summary.byStatus, { 200: 1, 403: 1, 404: 1, 500: 1 });
});

test("runProbes: the probe result keeps the row's flag metadata", async () => {
  const rows = [
    { id: "a", url: `${base}/ok`, title: "A", source: "s", score: 8, flags: { is_broken: true } },
    { id: "b", url: `${base}/dead`, title: "B", source: "s", score: 1, flags: {} },
  ];
  const results = await runProbes(rows, { concurrency: 2, timeoutMs: 2000 });
  assert.deepEqual(results.map((r) => r.id), ["a", "b"]);
  assert.equal(results[0].verdict, "alive");
  assert.equal(results[0].flags.is_broken, true);
  const summary = summarize(results, { scoreAtMost: 2 });
  assert.equal(summary.byFlag.is_broken.total, 1);
  assert.equal(summary.byFlag.score_at_most.total, 1);
  assert.equal(summary.totals.alive, 1);
  assert.equal(summary.totals.dead, 1);
});

test("wilson: a 300-row sample carries an honest interval", () => {
  const ci = wilson(270, 300);
  assert.ok(ci.low > 0.85 && ci.low < 0.9);
  assert.ok(ci.high > 0.9 && ci.high < 0.95);
  assert.deepEqual(wilson(0, 0), { low: 0, high: 0 });
});
