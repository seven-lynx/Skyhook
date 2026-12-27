/**
 * offline-upload.test.mjs - `upload --dry-run` writes nothing.
 *
 * The flag used to gate only the staged-URL insert: the three row uploaders ran
 * regardless, so a dry upload pushed a full copy of the local tag tables into
 * storage and marked them synced (src/core/offline-pipeline.js, uploadOffline).
 * These cases hold each uploader to the promise on a temp database with a fake
 * client, and one guard reads the wiring so a dropped `dryRun` argument fails
 * here rather than in production.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import Database from "better-sqlite3";
import {
  uploadTagRows, uploadAttrRows, uploadQualityRows, uploadStagedUrls, ensureSyncedColumns,
} from "../src/core/offline-pipeline.js";

const root = process.cwd();
const enums = { values: {}, aliases: {}, fallbacks: {}, arrays: ["tone"], booleans: [] };

/** A fake Supabase client: records upserts, answers the tags lookup. */
function fakeClient() {
  const upserts = [];
  return {
    upserts,
    from(table) {
      return {
        select: () => Promise.resolve({ data: [{ id: "tag-1", slug: "cities" }], error: null }),
        upsert: (rows, opts) => {
          upserts.push({ table, rows, opts });
          return Promise.resolve({ error: null });
        },
      };
    },
  };
}

function fixture(name) {
  const dir = join(root, ".tmp-upload-" + name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "offline.db"));
  db.exec("CREATE TABLE urls (id TEXT PRIMARY KEY, title TEXT, url TEXT, is_staged INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE local_url_tags (url_id TEXT, tag_slug TEXT, confidence REAL, source TEXT, created_at TEXT, synced INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE local_url_attributes (url_id TEXT, audience_level TEXT, content_type TEXT, depth TEXT, tone TEXT, is_news INTEGER, confidence REAL, created_at TEXT, synced INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE local_url_quality (url_id TEXT, url_type TEXT, quality_score INTEGER, is_parked INTEGER, is_product INTEGER, is_spam INTEGER, is_paywalled INTEGER, is_login_required INTEGER, is_broken INTEGER, is_thin INTEGER, is_clickbait INTEGER, is_english INTEGER, confidence REAL, created_at TEXT, synced INTEGER DEFAULT 0)");
  db.prepare("INSERT INTO urls (id, title, url) VALUES (?, ?, ?)").run("u1", "A page", "https://a.example/x");
  db.prepare("INSERT INTO local_url_tags (url_id, tag_slug, confidence, source) VALUES (?, ?, ?, ?)").run("u1", "cities", 0.9, "llm");
  db.prepare("INSERT INTO local_url_attributes (url_id, audience_level, content_type, depth, tone, is_news, confidence) VALUES (?, ?, ?, ?, ?, ?, ?)").run("u1", "general", "article", "medium", JSON.stringify(["neutral"]), 0, 0.9);
  db.prepare("INSERT INTO local_url_quality (url_id, url_type, quality_score, is_english, confidence) VALUES (?, ?, ?, ?, ?)").run("u1", "article", 7, 1, 0.9);
  return db;
}

test("dry run: tags are counted, not sent, and stay pending", async () => {
  const db = fixture("tags-dry");
  const sb = fakeClient();
  const result = await uploadTagRows(sb, db, { dryRun: true });
  assert.equal(result.uploaded, 1, "the row is counted");
  assert.deepEqual(sb.upserts, [], "nothing reached storage");
  assert.equal(db.prepare("SELECT synced FROM local_url_tags").get().synced, 0, "still pending for the real run");
});

test("a real upload sends tags and marks them synced", async () => {
  const db = fixture("tags-real");
  const sb = fakeClient();
  const result = await uploadTagRows(sb, db, {});
  assert.equal(result.uploaded, 1);
  assert.equal(sb.upserts.length, 1);
  assert.equal(sb.upserts[0].table, "url_tags");
  assert.equal(sb.upserts[0].rows[0].tag_id, "tag-1", "the slug resolves to the target tag id");
  assert.equal(db.prepare("SELECT synced FROM local_url_tags").get().synced, 1);
});

test("dry run: attributes and quality are counted, not sent", async () => {
  const sb = fakeClient();
  const attrs = await uploadAttrRows(sb, fixture("attrs-dry"), { enums, dryRun: true });
  const quality = await uploadQualityRows(sb, fixture("quality-dry"), { enums, dryRun: true });
  assert.equal(attrs.uploaded, 1);
  assert.equal(quality.uploaded, 1);
  assert.deepEqual(sb.upserts, [], "no table received a write");
});

test("a real upload writes attributes and quality", async () => {
  const sb = fakeClient();
  await uploadAttrRows(sb, fixture("attrs-real"), { enums });
  await uploadQualityRows(sb, fixture("quality-real"), { enums });
  assert.deepEqual(sb.upserts.map((u) => u.table), ["url_attributes", "url_quality"]);
});

test("guard: uploadOffline passes dryRun to all three row uploaders", () => {
  const source = readFileSync(join(root, "src", "core", "offline-pipeline.js"), "utf8");
  for (const call of [
    "uploadTagRows(sb, db, { batchSize, uploadSource, dryRun })",
    "uploadAttrRows(sb, db, { batchSize, enums, dropped, dryRun })",
    "uploadQualityRows(sb, db, { batchSize, enums, dropped, dryRun })",
  ]) {
    assert.ok(source.includes(call), "uploadOffline must pass dryRun to " + call);
  }
});

/** A client stub for the staged-URL path: records upserts, answers the existence check. */
function sbStub({ tags = [{ id: "tag-1", slug: "cities" }], existing = [], failIn = 0, failUpsert = 0, failUpsertAt = 0 } = {}) {
  const upserts = [];
  let inCalls = 0, upsertCalls = 0;
  return {
    upserts,
    from(table) {
      return {
        select() {
          if (table === "tags") return Promise.resolve({ data: tags, error: null });
          return {
            in: (col, values) => {
              inCalls++;
              if (failIn && inCalls <= failIn) return Promise.resolve({ data: null, error: { message: "fetch failed" } });
              return Promise.resolve({ data: existing.filter((e) => values.includes(e.url)), error: null });
            },
          };
        },
        upsert: (rows, opts) => {
          upsertCalls++;
          upserts.push({ table, rows, opts });
          if (failUpsert && upsertCalls <= failUpsert) return Promise.resolve({ error: { message: "invalid input syntax" } });
          if (failUpsertAt && upsertCalls === failUpsertAt) return Promise.resolve({ error: { message: "invalid input syntax" } });
          return Promise.resolve({ error: null });
        },
      };
    },
  };
}

test("M2: an empty staged set returns approved and held as zero", async () => {
  const db = fixture("empty");
  db.prepare("UPDATE urls SET is_staged = 0").run();
  const result = await uploadStagedUrls(sbStub(), db, {});
  assert.deepEqual(result, { staged: 0, inserted: 0, remapped: 0, existing: 0, approved: 0, held: 0 },
    "the summary line reads these fields on every run");
});

test("M3: a DB that never ran tag gets no ALTER TABLE and uploads with every row held", async () => {
  const dir = join(root, ".tmp-upload-nottag");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "offline.db"));
  db.exec("CREATE TABLE urls (id TEXT PRIMARY KEY, title TEXT, url TEXT, original_url TEXT, is_staged INTEGER DEFAULT 0)");
  db.prepare("INSERT INTO urls (id, title, url, original_url, is_staged) VALUES (?, ?, ?, ?, 1)").run("u1", "A page", "https://a.example/x", "https://a.example/x");
  assert.deepEqual(ensureSyncedColumns(db), [], "no table, no ALTER");
  const result = await uploadStagedUrls(sbStub(), db, {});
  assert.equal(result.approved, 0, "no tags, no approval");
  assert.equal(result.held, 1);
  assert.equal(db.prepare("SELECT is_staged FROM urls WHERE id = 'u1'").get().is_staged, 0, "sent, so marked");
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("M3: ensureSyncedColumns adds the column only where the table exists", () => {
  const dir = join(root, ".tmp-upload-synced");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "offline.db"));
  db.exec("CREATE TABLE local_url_tags (url_id TEXT, tag_slug TEXT)");
  assert.deepEqual(ensureSyncedColumns(db), ["local_url_tags"]);
  assert.deepEqual(ensureSyncedColumns(db), [], "idempotent");
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("M3: the payload for an untagged row carries approved false", async () => {
  const dir = join(root, ".tmp-upload-nottag2");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "offline.db"));
  db.exec("CREATE TABLE urls (id TEXT PRIMARY KEY, title TEXT, url TEXT, is_staged INTEGER DEFAULT 0)");
  db.prepare("INSERT INTO urls (id, title, url, is_staged) VALUES (?, ?, ?, 1)").run("u1", "A page", "https://a.example/x");
  const sb = sbStub();
  await uploadStagedUrls(sb, db, {});
  assert.equal(sb.upserts[0].rows[0].approved, false, "no tag table means no approval");
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A fixture with the tag/quality tables and one row per spec. */
function stagedFixture(name, specs) {
  const dir = join(root, ".tmp-upload-" + name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "offline.db"));
  db.exec("CREATE TABLE urls (id TEXT PRIMARY KEY, title TEXT, url TEXT, original_url TEXT, is_staged INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE local_url_tags (url_id TEXT, tag_slug TEXT, confidence REAL, source TEXT, synced INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE local_url_quality (url_id TEXT, quality_score INTEGER, is_parked INTEGER DEFAULT 0, is_spam INTEGER DEFAULT 0, is_paywalled INTEGER DEFAULT 0, is_thin INTEGER DEFAULT 0, is_broken INTEGER DEFAULT 0, synced INTEGER DEFAULT 0)");
  for (const s of specs) {
    db.prepare("INSERT INTO urls (id, title, url, original_url, is_staged) VALUES (?, ?, ?, ?, 1)").run(s.id, s.id, s.url ?? `https://a.example/${s.id}`, s.url ?? `https://a.example/${s.id}`);
    for (const slug of s.tags ?? []) db.prepare("INSERT INTO local_url_tags (url_id, tag_slug, confidence, source) VALUES (?, ?, ?, ?)").run(s.id, slug, 0.9, "llm");
    if (s.score !== undefined) db.prepare("INSERT INTO local_url_quality (url_id, quality_score, is_spam, is_parked, is_paywalled, is_thin, is_broken) VALUES (?, ?, ?, ?, ?, ?, ?)").run(s.id, s.score, s.is_spam ?? 0, s.is_parked ?? 0, s.is_paywalled ?? 0, s.is_thin ?? 0, s.is_broken ?? 0);
  }
  return db;
}

test("M4a: a rejected batch throws and leaves every row staged", async () => {
  const db = stagedFixture("m4a", [{ id: "r1", tags: ["cities"], score: 8 }]);
  const sb = sbStub({ failUpsert: 1 });
  await assert.rejects(() => uploadStagedUrls(sb, db, {}), /insert batch\(es\) were rejected|Insert error|rejected/);
  assert.equal(db.prepare("SELECT is_staged FROM urls WHERE id = 'r1'").get().is_staged, 1, "still staged, so a rerun sends it");
  db.close();
});

test("M4b: the approval gate holds untagged, unassessed, low-score and flagged rows", async () => {
  const db = stagedFixture("m4b", [
    { id: "clean", tags: ["cities"], score: 8 },
    { id: "untagged", tags: [], score: 8 },
    { id: "unassessed", tags: ["cities"] },
    { id: "low", tags: ["cities"], score: 2 },
    { id: "spam", tags: ["cities"], score: 8, is_spam: 1 },
    { id: "thin", tags: ["cities"], score: 8, is_thin: 1 },
  ]);
  const sb = sbStub();
  const result = await uploadStagedUrls(sb, db, {});
  assert.deepEqual({ approved: result.approved, held: result.held }, { approved: 1, held: 5 });
  const byId = Object.fromEntries(sb.upserts.flatMap((u) => u.rows).map((r) => [r.id, r.approved]));
  assert.equal(byId.clean, true);
  for (const id of ["untagged", "unassessed", "low", "spam", "thin"]) assert.equal(byId[id], false, `${id} must be held`);
  db.close();
});

test("M4c: two local slugs that resolve to one target tag send one row", async () => {
  const db = fixture("m4c");
  db.prepare("INSERT INTO local_url_tags (url_id, tag_slug, confidence, source) VALUES (?, ?, ?, ?)").run("u1", "city", 0.4, "llm");
  const sb = sbStub({ tags: [{ id: "tag-1", slug: "cities" }, { id: "tag-1", slug: "city" }] });
  const result = await uploadTagRows(sb, db, {});
  assert.equal(result.uploaded, 1, "one row, not two");
  assert.equal(sb.upserts[0].rows.length, 1);
  assert.equal(sb.upserts[0].rows[0].confidence, 0.9, "the higher confidence wins");
  db.close();
});

test("M4d: a chunk whose retries are exhausted aborts before any insert", async () => {
  const db = stagedFixture("m4d", [{ id: "r1", tags: ["cities"], score: 8 }]);
  const sb = sbStub({ failIn: 3 });
  await assert.rejects(() => uploadStagedUrls(sb, db, {}), /Existence check failed/);
  assert.deepEqual(sb.upserts, [], "no insert reached storage");
  assert.equal(db.prepare("SELECT is_staged FROM urls WHERE id = 'r1'").get().is_staged, 1);
  db.close();
});

test("m2: a tag the target vocabulary does not hold cannot approve a row", async () => {
  const db = stagedFixture("m2", [
    { id: "good", tags: ["cities"], score: 8 },
    { id: "invented", tags: ["made-up-slug"], score: 8 },
    { id: "mixed", tags: ["made-up-slug", "cities"], score: 8 },
  ]);
  const sb = sbStub({ tags: [{ id: "tag-1", slug: "cities" }] });
  const result = await uploadStagedUrls(sb, db, {});
  const byId = Object.fromEntries(sb.upserts.flatMap((u) => u.rows).map((r) => [r.id, r.approved]));
  assert.equal(byId.good, true);
  assert.equal(byId.invented, false, "uploadTagRows would skip this slug");
  assert.equal(byId.mixed, true, "one resolving tag is enough");
  assert.deepEqual({ approved: result.approved, held: result.held }, { approved: 2, held: 1 });
  db.close();
});

test("m1: only the batches that landed are counted when a later batch is rejected", async () => {
  const specs = Array.from({ length: 501 }, (_, i) => ({ id: `r${i}`, tags: ["cities"], score: 8 }));
  const db = stagedFixture("m1", specs);
  const sb = sbStub({ failUpsertAt: 2 });
  await assert.rejects(() => uploadStagedUrls(sb, db, {}), (err) => {
    assert.match(err.message, /1 of 2 insert batch\(es\) were rejected/);
    assert.equal(err.inserted, 500, "the first batch's rows, not the second's");
    assert.equal(err.held, 0, "every spec is clean");
    return true;
  });
  db.close();
});
