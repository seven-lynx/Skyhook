/**
 * offline-pipeline.js — pull untagged/all URLs from storage into the offline DB
 * and upload local tags/URLs back. (Migrated from Roam's export-db / export-untagged /
 * sync-existing / import-staged / upload-tagged / upload-tags scripts.)
 *
 * The offline DB (pipeline.offlineDb) is a local SQLite copy of the production
 * `urls` table plus the local tagging tables written by the offline tag worker.
 */
import Database from "better-sqlite3";
import { existsSync, readdirSync, readFileSync, mkdirSync, renameSync } from "fs";
import { join, dirname, resolve } from "path";
import { randomUUID } from "crypto";
import { enumTable, mapRow, mergeStats } from "../adapters/tagging/enums.js";
import {
  ensureDedupeSchema, prepareDedupeUpsert, runDedupeUpsert, dedupeFields,
} from "./dedupe.js";

export async function sbClient(config) {
  const { createClient } = await import("@supabase/supabase-js");
  if (!config.storage?.url || !config.storage?.serviceRoleKey) {
    throw new Error("storage.url and storage.serviceRoleKey are required (set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in .env).");
  }
  return createClient(config.storage.url, config.storage.serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export function openOffline(config) {
  const p = config.pipeline?.offlineDb;
  if (!p) throw new Error("pipeline.offlineDb is not configured");
  // A fresh data directory has no file: a pull or an import into one is the first command a new
  // profile runs. Refusing here is what made `pull` and `import-staged` both answer "run a full
  // export first" on a directory that had never been exported - the export being refused.
  const fresh = !existsSync(p);
  mkdirSync(dirname(p), { recursive: true });
  const db = new Database(p);
  db.pragma("journal_mode = WAL");
  if (fresh) {
    // Types matter: `approved = 1` and `inactive = 0` are integer comparisons, and a TEXT column
    // holding '1.0' matches neither - the tag queue then answers "0 eligible" over a full DB.
    const TEXT_COLS = [
      "id", "url", "title", "description", "og_image_url", "category_id", "subcategory_id",
      "source", "language", "published_at", "created_at", "domain",
    ];
    const NUM_COLS = { seeder_score: "REAL", wilson_score: "REAL", approved: "INTEGER", inactive: "INTEGER" };
    const cols = [
      ...TEXT_COLS.map((c) => `"${c}" TEXT`),
      ...Object.entries(NUM_COLS).map(([c, t]) => `"${c}" ${t}`),
    ].join(", ");
    db.exec(`CREATE TABLE urls (${cols}, is_staged INTEGER DEFAULT 0, PRIMARY KEY (id))`);
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_urls_url_uniq ON urls(url)");
  }
  return db;
}

function knownDbPath(config) {
  return config.pipeline?.knownUrlsDb || join(config.dataDir || ".skyhook", "known-urls.db");
}

function stagedDir(config) {
  return config.stagedDir || join(config.dataDir || ".skyhook", "staged");
}

// ── 1. Sync the "known URLs" dedup index ────────────────────────────────────
async function syncKnownUrls(sb, config) {
  const path = knownDbPath(config);
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE IF NOT EXISTS known_urls (url TEXT PRIMARY KEY)");
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
  ensureDedupeSchema(db);
  const setMeta = (k, v) => db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(k, v);
  const insertStmt = db.prepare("INSERT OR IGNORE INTO known_urls (url) VALUES (?)");
  const dedupeStmt = prepareDedupeUpsert(db);

  // Full re-scan by primary key (id), idempotent via INSERT OR IGNORE. We re-scan
  // the whole table every time because urls.id is a random UUID (not time-ordered),
  // so a cursor resume would silently miss newly-inserted rows. This keeps the
  // index a complete superset so staged seeder URLs can be dedup'd before tagging.
  const PAGE = 2000;
  let lastId = null, scanned = 0, inserted = 0;
  const t0 = Date.now();
  while (true) {
    let q = sb.from("urls").select("url, id").order("id", { ascending: true }).limit(PAGE);
    if (lastId) q = q.gt("id", lastId);
    const { data, error } = await q;
    if (error) throw error;
    if (!data || data.length === 0) break;

    db.transaction((rows) => {
      const now = new Date().toISOString();
      for (const r of rows) {
        inserted += insertStmt.run(r.url).changes;
        const fields = dedupeFields({ url: r.url });
        runDedupeUpsert(dedupeStmt, { url: r.url }, fields, now);
      }
    })(data);
    scanned += data.length;
    lastId = data[data.length - 1].id;
    process.stdout.write(`\r  indexed ${scanned.toLocaleString()} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }
  console.log("");
  setMeta("last_sync_at", new Date().toISOString());
  db.close();
  return { scanned, inserted };
}

// ── 2. Pull URLs from storage → offline DB ──────────────────────────────────
const PULL_COLS = [
  "id", "url", "title", "description", "og_image_url", "category_id", "subcategory_id",
  "source", "language", "published_at", "seeder_score", "approved", "inactive",
  "wilson_score", "created_at", "domain",
];

async function pullUrls(sb, db, { force = false, max = null }) {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='urls'").get()) {
    throw new Error("'urls' table not found in offline DB — run a full export first.");
  }
  const cols = db.prepare("PRAGMA table_info(urls)").all().map((c) => c.name);
  const insertCols = PULL_COLS.filter((c) => cols.includes(c));
  const insertStmt = db.prepare(`INSERT OR IGNORE INTO urls (${insertCols.join(", ")}) VALUES (${insertCols.map(() => "?").join(", ")})`);
  const insertMany = db.transaction((rows) => {
    for (const row of rows) {
      insertStmt.run(...insertCols.map((col) => {
        const v = row[col];
        if (v == null) return null;
        if (typeof v === "boolean") return v ? 1 : 0;
        if (typeof v === "object") return JSON.stringify(v);
        return v;
      }));
    }
  });

  // A fresh offline DB has no tag tables yet - the worker creates them on its first pass.
  // "Untagged only" with no table means every row is untagged, not a crash on the way there.
  const hasTagTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_url_tags'").get();
  const taggedIds = new Set(hasTagTable ? db.prepare("SELECT url_id FROM local_url_tags").all().map((r) => r.url_id) : []);
  const existingIds = new Set(db.prepare("SELECT id FROM urls").all().map((r) => r.id));

  const PAGE = 2000;
  let lastId = null, fetched = 0, inserted = 0;
  const t0 = Date.now();
  while (true) {
    let q = sb.from("urls").select(PULL_COLS.join(",")).eq("approved", true).eq("inactive", false).order("id", { ascending: true }).limit(PAGE);
    if (lastId) q = q.gt("id", lastId);
    const { data, error } = await q;
    if (error) throw error;
    if (!data || data.length === 0) break;

    const fresh = force
      ? data.filter((u) => !existingIds.has(u.id))
      : data.filter((u) => !taggedIds.has(u.id) && !existingIds.has(u.id));

    if (fresh.length) { insertMany(fresh); inserted += fresh.length; }
    fetched += data.length;
    lastId = data[data.length - 1].id;
    if (max && inserted >= max) break;
    process.stdout.write(`\r  fetched ${fetched.toLocaleString()} | new ${inserted.toLocaleString()} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }
  console.log("");
  return { fetched, inserted };
}

// ── 3. Import staged seeder JSONL → offline DB ──────────────────────────────
function importStaged(db, config, knownDb) {
  const dir = stagedDir(config);
  if (!existsSync(dir)) return { files: 0, imported: 0, skipped: 0 };
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  if (!files.length) return { files: 0, imported: 0, skipped: 0 };

  let cols = db.prepare("PRAGMA table_info(urls)").all().map((c) => c.name);
  if (!cols.includes("is_staged")) { db.exec("ALTER TABLE urls ADD COLUMN is_staged INTEGER DEFAULT 0"); cols.push("is_staged"); }
  db.exec("CREATE INDEX IF NOT EXISTS idx_urls_url ON urls(url)");
  try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_urls_url_uniq ON urls(url)"); } catch { /* legacy duplicate rows - in-memory + known/roam checks still guard */ }

  ensureDedupeSchema(knownDb);
  const knownHas = knownDb.prepare("SELECT 1 FROM known_urls WHERE url = ?");
  const knownAdd = knownDb.prepare("INSERT OR IGNORE INTO known_urls (url) VALUES (?)");
  const knownKeyHas = knownDb.prepare("SELECT 1 FROM url_dedupe WHERE url_key = ?");
  const knownHashHas = knownDb.prepare("SELECT 1 FROM url_dedupe WHERE content_hash = ?");
  const dedupeStmt = prepareDedupeUpsert(knownDb);
  const roamHas = db.prepare("SELECT 1 FROM urls WHERE url = ?");

  const FIELD_TO_COL = {
    id: "id", url: "url", title: "title", description: "description",
    og_image_url: "og_image_url", category_id: "category_id", subcategory_id: "subcategory_id",
    source: "source", language: "language", published_at: "published_at",
    seeder_score: "seeder_score", approved: "approved", inactive: "inactive", is_staged: "is_staged",
  };
  const insertCols = Object.values(FIELD_TO_COL).filter((c) => cols.includes(c));
  const insertStmt = db.prepare(`INSERT OR IGNORE INTO urls (${insertCols.join(", ")}) VALUES (${insertCols.map(() => "?").join(", ")})`);

  const consumedDir = join(dir, "consumed");
  let imported = 0, skipped = 0, total = 0;
  const seen = new Set(); // URLs inserted this run (in-memory dedup within the import)
  const seenKeys = new Set();
  const seenHashes = new Set();

  for (const file of files) {
    const path = join(dir, file);
    let lines;
    try { lines = readFileSync(path, "utf8").trim().split("\n").filter(Boolean); } catch { continue; }
    const rows = [];
    for (const line of lines) { try { rows.push(JSON.parse(line)); } catch {} }

    db.transaction(() => {
      for (const r of rows) {
        if (!r.url) continue;
        total++;
        const fields = dedupeFields(r);
        const key = fields.url_key ?? r.url_key ?? null;
        const hash = fields.content_hash ?? r.content_hash ?? null;
        const sim = fields.simhash ?? r.simhash ?? null;
        if (!key) { skipped++; continue; }
        if (seen.has(r.url) || seenKeys.has(key) || (hash && seenHashes.has(hash))) { skipped++; continue; }
        if (knownHas.get(r.url) || knownKeyHas.get(key) || (hash && knownHashHas.get(hash))) { skipped++; continue; }
        if (roamHas.get(r.url)) {
          skipped++;
          knownAdd.run(r.url);
          runDedupeUpsert(dedupeStmt, { url: r.url }, { url_key: key, content_hash: hash, simhash: sim });
          continue;
        }
        const vals = insertCols.map((col) => {
          switch (col) {
            case "id": return randomUUID();
            case "url": return r.url;
            case "title": return r.title ?? null;
            case "description": return r.description ?? null;
            case "og_image_url": return r.og_image_url ?? null;
            case "category_id": return r.category_id ?? null;
            case "subcategory_id": return r.subcategory_id ?? null;
            case "source": return r.source ?? "manual";
            case "language": return r.language ?? "en";
            case "published_at": return r.published_at ?? null;
            case "seeder_score": return typeof r.seeder_score === "number" ? r.seeder_score : 0;
            case "approved": return 1;
            case "inactive": return 0;
            case "is_staged": return 1;
            default: return null;
          }
        });
        insertStmt.run(...vals);
        seen.add(r.url);
        seenKeys.add(key);
        if (hash) seenHashes.add(hash);
        knownAdd.run(r.url);
        runDedupeUpsert(dedupeStmt, {
          url: r.url,
          duplicate_of: r.duplicate_of ?? null,
          duplicate_tier: r.duplicate_tier ?? null,
        }, { url_key: key, content_hash: hash, simhash: sim });
        imported++;
      }
    })();

    mkdirSync(consumedDir, { recursive: true });
    renameSync(path, join(consumedDir, file));
  }
  return { files: files.length, imported, skipped };
}

/** Import staged seeder JSONL into the offline DB without a Supabase round-trip. */
export function importStagedToOffline({ config }) {
  const db = openOffline(config);
  try {
    const kPath = knownDbPath(config);
    mkdirSync(dirname(kPath), { recursive: true });
    const kdb = new Database(kPath);
    try {
      kdb.exec("CREATE TABLE IF NOT EXISTS known_urls (url TEXT PRIMARY KEY)");
      kdb.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
      return importStaged(db, config, kdb);
    } finally {
      kdb.close();
    }
  } finally {
    db.close();
  }
}

/** Pull: sync known-URLs index, pull untagged/all URLs, import staged seeders. */
export async function pullOffline({ config, force = false, max = null, indexOnly = false, skipIndex = false }) {
  const sb = await sbClient(config);

  // The index is a full re-scan by primary key every time (urls.id is a random UUID, so a
  // cursor would miss inserts) and costs minutes on a large table. `--skip-index` is for the
  // pulls that do not need it — a gap fill right after one, or a rerun that failed late.
  let known = { scanned: 0, inserted: 0 };
  if (!skipIndex) {
    console.log("Syncing known-URLs index…");
    known = await syncKnownUrls(sb, config);
    console.log(`  ${known.scanned.toLocaleString()} scanned, ${known.inserted.toLocaleString()} new`);
  }

  if (indexOnly) return { known };

  const db = openOffline(config);
  try {
    console.log(`${force ? "Full" : "Untagged"} pull from storage…`);
    const pulled = await pullUrls(sb, db, { force, max });
    console.log(`  fetched ${pulled.fetched.toLocaleString()}, inserted ${pulled.inserted.toLocaleString()}`);

    console.log("Importing staged seeder URLs…");
    const kdb = new Database(knownDbPath(config));
    // The staged import looks URLs up in `known_urls`, which only the index scan creates —
    // so a `--skip-index` pull on a fresh data directory would throw "no such table".
    kdb.exec("CREATE TABLE IF NOT EXISTS known_urls (url TEXT PRIMARY KEY)");
    try { const imp = importStaged(db, config, kdb); console.log(`  ${imp.imported.toLocaleString()} imported, ${imp.skipped.toLocaleString()} skipped`); }
    finally { kdb.close(); }

    return { pulled, known };
  } finally {
    db.close();
  }
}

// ── 4. Upload staged URLs → storage (remap local UUID → production id) ─────
export async function uploadStagedUrls(sb, db, { dryRun = false }) {
  const staged = db.prepare("SELECT * FROM urls WHERE is_staged = 1").all();
  // The rerun that confirms there is nothing left is the common path, and it reads the same
  // fields as a full run: an early return missing `approved`/`held` threw a TypeError from the
  // summary line the moment the batch was empty.
  if (!staged.length) return { staged: 0, inserted: 0, remapped: 0, existing: 0, approved: 0, held: 0 };

  const TAG_TABLES = ["local_url_tags", "local_url_attributes", "local_url_quality"];
  const remap = db.transaction((fromId, toId) => {
    for (const t of TAG_TABLES) {
      if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='${t}'`).get()) {
        db.prepare(`UPDATE ${t} SET url_id = ? WHERE url_id = ?`).run(toId, fromId);
      }
    }
  });

  const toInsert = [];
  let existing = 0, remapped = 0;
  // One round trip per CHUNK, not per row: a 180k-row import otherwise spends
  // 180k queries before it inserts anything.
  // 25, not 100: a `.in()` list of 100 long URLs builds a 10-13 KB query string, and the project
  // drops the connection on it while the same rows succeed in smaller groups.
  const CHUNK = 25;
  const idByUrl = new Map();
  // A dropped keep-alive socket is not a verdict about the rows: the same chunk succeeds on a
  // second try, and one refused connection used to abort a dry run before it printed a number.
  const existingIn = async (chunk) => {
    for (let attempt = 1; ; attempt++) {
      const { data, error } = await sb.from("urls").select("id, url").in("url", chunk);
      if (!error) return data || [];
      if (attempt >= 3) throw new Error(`Existence check failed: ${error.message}`);
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  };
  for (let i = 0; i < staged.length; i += CHUNK) {
    const chunk = staged.slice(i, i + CHUNK).map((r) => r.url);
    const data = await existingIn(chunk);
    for (const r of data) idByUrl.set(r.url, r.id);
  }
  for (const r of staged) {
    const realId = idByUrl.get(r.url);
    if (realId) {
      if (realId !== r.id) { if (!dryRun) remap(r.id, realId); remapped++; }
      existing++;
    } else {
      toInsert.push(r);
    }
  }

  let inserted = 0;
  // Approval is a decision, not a constant. A row the target should not serve yet is uploaded with
  // `approved = false` rather than dropped: the row keeps its identity and its tags, and the URL is
  // in the dedupe index either way. `skyhook promote` is the way back - the upsert cannot flip it.
  // Both tag tables may be absent on a data directory that never ran `tag`, which is a legitimate
  // upload: every row is then untagged and none can be approved.
  const tagTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_url_tags'").get();
  const tagSlugs = tagTable
    ? db.prepare("SELECT tag_slug FROM local_url_tags WHERE url_id = ?")
    : { all: () => [] };
  const qualityTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_url_quality'").get();
  const qualityOf = qualityTable
    ? db.prepare("SELECT * FROM local_url_quality WHERE url_id = ?")
    : { get: () => null };
  // A tag that the target vocabulary does not hold is skipped by uploadTagRows, so it cannot be
  // the reason a row is approved: approval and the tag upload have to agree on what "has a tag"
  // means. A failed lookup holds every row, which is the safe direction to be wrong in.
  const { data: tagRows, error: tagLookupError } = await sb.from("tags").select("id, slug");
  const targetTags = tagLookupError ? null : new Set((tagRows || []).map((t) => t.slug));
  const approve = (r) => {
    if (!targetTags) return false;                             // cannot verify the vocabulary
    if (!tagSlugs.all(r.id).some((t) => targetTags.has(t.tag_slug))) return false; // no tag that resolves
    if (!qualityTable) return false;                           // never assessed
    const q = qualityOf.get(r.id);
    if (!q) return false;
    if (q.quality_score <= 2) return false;
    if (q.is_spam || q.is_parked || q.is_paywalled || q.is_thin || q.is_broken) return false;
    return true;
  };
  let approvedCount = 0, heldCount = 0;
  const rowsFor = (r) => {
    const ok = approve(r);
    if (ok) approvedCount++; else heldCount++;
    return {
      id: r.id, url: r.url,
      // `original_url` is never carried locally - neither PULL_COLS nor FIELD_TO_COL has it - so the
      // fetch URL is the only value there is. A target that declares the column NOT NULL rejects the
      // whole batch without it, which is how this line was found.
      original_url: r.original_url ?? r.url,
      title: r.title ?? null, description: r.description ?? null,
      og_image_url: r.og_image_url ?? null, category_id: r.category_id ?? null,
      subcategory_id: r.subcategory_id ?? null, source: r.source ?? "manual",
      language: r.language ?? "en", published_at: r.published_at ?? null,
      seeder_score: typeof r.seeder_score === "number" ? r.seeder_score : 0,
      approved: ok,
    };
  };
  const BATCH = 500;
  let failedBatches = 0;
  let firstError = null;
  for (let i = 0; i < toInsert.length; i += BATCH) {
    const batch = toInsert.slice(i, i + BATCH).map(rowsFor);
    if (!dryRun) {
      const { error } = await sb.from("urls").upsert(batch, { onConflict: "url", ignoreDuplicates: true });
      if (error) {
        // A rejected batch is not a written row. The staged flag is cleared only when every batch
        // landed, or a rerun after a failure would find nothing to send and report success.
        failedBatches++;
        firstError ??= error.message;
        console.error(`  ❌ Insert error: ${error.message}`);
      } else {
        inserted += batch.length;
      }
    }
    if (dryRun) inserted += batch.length;
  }

  if (failedBatches) {
    const err = new Error(`${failedBatches} of ${Math.ceil(toInsert.length / BATCH)} insert batch(es) were rejected: ${firstError}`);
    // The count a caller can trust after a rejection: only the batches that landed.
    err.inserted = inserted;
    err.approved = approvedCount;
    err.held = heldCount;
    throw err;
  }
  if (!dryRun) db.prepare("UPDATE urls SET is_staged = 0 WHERE is_staged = 1").run();
  return { staged: staged.length, inserted, remapped, existing, approved: approvedCount, held: heldCount };
}

// ── 5. Upload local tags/attributes/quality → storage ───────────────────────
//
// Every loop pages by a `rowid` keyset, not by `limit`/`offset`. The loop marks
// the rows it just sent, so those rows leave the `synced = 0` predicate; an
// OFFSET cursor then steps over an equal number of still-unsynced rows, and one
// pass uploads about half its backlog.
/** Add the `synced` column to whichever local tag tables exist, and to no others. */
export function ensureSyncedColumns(db) {
  const added = [];
  for (const table of ["local_url_tags", "local_url_attributes", "local_url_quality"]) {
    // `PRAGMA table_info` on a table that does not exist answers an empty list, so the loop used
    // to run `ALTER TABLE` on nothing and crash an upload whose local DB had never been tagged.
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.length) continue;
    if (!cols.includes("synced")) { db.exec(`ALTER TABLE ${table} ADD COLUMN synced INTEGER DEFAULT 0`); added.push(table); }
  }
  return added;
}

function unsyncedPager(db, table, columns, batchSize) {
  const sql = `SELECT rowid AS _rowid, ${columns} FROM ${table}
               WHERE (synced = 0 OR synced IS NULL) AND rowid > ?
               ORDER BY rowid LIMIT ?`;
  const stmt = db.prepare(sql);
  return (last) => stmt.all(last, batchSize);
}

export async function uploadTagRows(sb, db, { batchSize = 500, uploadSource = "llm", dryRun = false }) {
  const { data: tagRows, error: lookupErr } = await sb.from("tags").select("id, slug");
  if (lookupErr) throw new Error(`Failed to load tags: ${lookupErr.message}`);
  const idBySlug = new Map((tagRows || []).map((t) => [t.slug, t.id]));

  const page = unsyncedPager(db, "local_url_tags",
    "url_id, tag_slug, confidence, source, created_at", batchSize);
  const mark = db.prepare("UPDATE local_url_tags SET synced = 1 WHERE url_id = ? AND tag_slug = ?");

  let lastRowid = 0, uploaded = 0, skipped = 0;
  while (true) {
    const rows = page(lastRowid);
    if (rows.length === 0) break;
    const resolved = [], markSynced = [];
    for (const r of rows) {
      const tagId = idBySlug.get(r.tag_slug);
      if (!tagId) { skipped++; continue; }
      resolved.push({
        url_id: r.url_id, tag_id: tagId, confidence: r.confidence,
        source: uploadSource, created_at: r.created_at,
      });
      markSynced.push([r.url_id, r.tag_slug]);
    }
    if (resolved.length) {
      // One upsert cannot carry the same (url_id, tag_id) twice: two local slugs can canonicalise
      // to one production tag, and the API answers "ON CONFLICT DO UPDATE cannot affect row a
      // second time" for the whole batch. Highest confidence wins.
      const unique = [...resolved.reduce((m, row) => {
        const key = `${row.url_id}:${row.tag_id}`;
        const prior = m.get(key);
        if (!prior || (row.confidence ?? 0) > (prior.confidence ?? 0)) m.set(key, row);
        return m;
      }, new Map()).values()];
      // A dry run counts what it would send and writes nothing — the `synced`
      // mark included, so the same rows are still pending for the real run.
      if (!dryRun) {
        const { error } = await sb.from("url_tags").upsert(unique, { onConflict: "url_id, tag_id" });
        if (error) throw error;
        for (const [urlId, tagSlug] of markSynced) mark.run(urlId, tagSlug);
      }
      uploaded += unique.length;
    }
    lastRowid = rows[rows.length - 1]._rowid;
  }
  return { uploaded, skipped };
}

export async function uploadAttrRows(sb, db, { batchSize = 500, enums, dropped = {}, dryRun = false }) {
  const page = unsyncedPager(db, "local_url_attributes",
    "url_id, audience_level, content_type, depth, tone, is_news, confidence, created_at", batchSize);
  const mark = db.prepare("UPDATE local_url_attributes SET synced = 1 WHERE url_id = ?");

  let lastRowid = 0, uploaded = 0;
  while (true) {
    const rows = page(lastRowid);
    if (rows.length === 0) break;
    const payload = rows.map((r) => {
      const { row, reasons } = mapRow({
        url_id: r.url_id, audience_level: r.audience_level, content_type: r.content_type,
        depth: r.depth, tone: r.tone, is_news: r.is_news, confidence: r.confidence,
        created_at: r.created_at,
      }, enums);
      mergeStats(dropped, reasons);
      return row;
    });
    if (!dryRun) {
      const { error } = await sb.from("url_attributes").upsert(payload, { onConflict: "url_id" });
      if (error) throw error;
      for (const r of rows) mark.run(r.url_id);
    }
    uploaded += rows.length;
    lastRowid = rows[rows.length - 1]._rowid;
  }
  return { uploaded };
}

export async function uploadQualityRows(sb, db, { batchSize = 500, enums, dropped = {}, dryRun = false }) {
  const page = unsyncedPager(db, "local_url_quality",
    "url_id, url_type, quality_score, is_parked, is_product, is_spam, is_paywalled, is_login_required, is_broken, is_thin, is_clickbait, is_english, confidence, created_at", batchSize);
  const mark = db.prepare("UPDATE local_url_quality SET synced = 1 WHERE url_id = ?");

  let lastRowid = 0, uploaded = 0;
  while (true) {
    const rows = page(lastRowid);
    if (rows.length === 0) break;
    const payload = rows.map((r) => {
      const { row, reasons } = mapRow({
        url_id: r.url_id, url_type: r.url_type, quality_score: r.quality_score,
        is_parked: r.is_parked, is_product: r.is_product, is_spam: r.is_spam,
        is_paywalled: r.is_paywalled, is_login_required: r.is_login_required,
        is_broken: r.is_broken, is_thin: r.is_thin, is_clickbait: r.is_clickbait,
        is_english: r.is_english, confidence: r.confidence, created_at: r.created_at,
      }, enums);
      mergeStats(dropped, reasons);
      return row;
    });
    if (!dryRun) {
      const { error } = await sb.from("url_quality").upsert(payload, { onConflict: "url_id" });
      if (error) throw error;
      for (const r of rows) mark.run(r.url_id);
    }
    uploaded += rows.length;
    lastRowid = rows[rows.length - 1]._rowid;
  }
  return { uploaded };
}

/** Upload: push staged URLs + local tags/attributes/quality → storage. */
export async function uploadOffline({ config, dryRun = false, batchSize = 500 }) {
  const sb = await sbClient(config);
  const db = openOffline(config);
  try {
    ensureSyncedColumns(db);

    if (dryRun) console.log("Dry run — nothing is written; the counts report what a real upload would send.");
    const enums = enumTable(config);
    const uploadSource = config.tagging?.uploadSource || "llm";
    const dropped = {};

    console.log("Uploading staged URLs…");
    const urls = await uploadStagedUrls(sb, db, { dryRun });
    console.log(`  ${urls.staged.toLocaleString()} staged, ${urls.inserted.toLocaleString()} new, ${urls.existing.toLocaleString()} existing (${urls.remapped} remapped)`);
    console.log(`  approved ${urls.approved.toLocaleString()}, held back (approved = false) ${urls.held.toLocaleString()}`);

    console.log("Uploading tags…");
    const tags = await uploadTagRows(sb, db, { batchSize, uploadSource, dryRun });
    console.log(`  ${tags.uploaded.toLocaleString()} tags uploaded${tags.skipped ? ` (${tags.skipped} skipped: slug not in the target vocabulary)` : ""}`);

    console.log("Uploading attributes…");
    const attrs = await uploadAttrRows(sb, db, { batchSize, enums, dropped, dryRun });
    console.log(`  ${attrs.uploaded.toLocaleString()} attributes uploaded`);

    console.log("Uploading quality…");
    const quality = await uploadQualityRows(sb, db, { batchSize, enums, dropped, dryRun });
    console.log(`  ${quality.uploaded.toLocaleString()} quality assessments uploaded`);

    if (Object.keys(dropped).length) {
      const summary = Object.entries(dropped).map(([c, n]) => `${c} ${n}`).join(", ");
      console.log(`  mapped or dropped values: ${summary}`);
    }

    return { urls, tags, attrs, quality, mapped: dropped };
  } finally {
    db.close();
  }
}