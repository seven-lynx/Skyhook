/**
 * cull.js - retire low-quality URLs in the offline DB, in four steps.
 *
 * `plan` is read-only: it decides the row set from a rules file, writes a plan file carrying the
 * rules hash and the row ids, and prints the counts. `apply` is soft only: it journals each row's
 * prior `inactive` / `inactive_since` values BEFORE the batch that changes them, sets both columns,
 * and re-counts after every batch. `restore` replays that journal. `purge` is the only hard delete,
 * and it refuses rows that have not soaked and refuses without a typed count from the plan it printed.
 *
 * The rules file is the policy: tier A (score <= 2 or spam, parked, broken), never `thin`, and never
 * a row a person has touched (ratings, saved, collections, shares, reports) or one with no quality
 * row at all. The hash of the rules plus the row ids is what `apply` verifies, so a plan made under
 * one policy cannot be applied under another.
 */
import { createHash } from "crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, writeSync,
  writeFileSync,
} from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const PACKAGE_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** The shipped default: tier A only, thin pages kept, user data and unassessed rows protected. */
export const DEFAULT_RULES_FILE = join(PACKAGE_ROOT, "config", "cull-rules.json");

/** The flags a rules file may name. `is_thin` is deliberately absent: thin pages stay. */
export const TIER_A_FLAGS = ["is_spam", "is_parked", "is_broken"];

/** The tables that prove a person touched a URL. A row here is never culled. */
export const USER_DATA_TABLES = ["ratings", "saved_urls", "collection_items", "shared_urls", "url_reports"];

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Stable JSON: object keys sorted, arrays in order. Two rules files that mean the same hash the same. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function intIn(value, fallback, name, min, max) {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || (max != null && n > max)) {
    throw new Error(`cull rules: ${name} must be a whole number ${min}..${max ?? "or more"} (got ${JSON.stringify(value)})`);
  }
  return n;
}

function tableName(value, name) {
  if (typeof value !== "string" || !IDENT.test(value)) {
    throw new Error(`cull rules: ${name} must be a SQL table name (got ${JSON.stringify(value)})`);
  }
  return value;
}

/**
 * Read and validate a rules file. Unknown shapes are refused rather than defaulted, because a
 * misspelt `is_thin` would quietly widen or narrow what gets culled.
 */
export function normalizeRules(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("cull rules: the file must hold a JSON object");
  const tierA = raw.tierA ?? {};
  const flags = tierA.flags ?? TIER_A_FLAGS;
  if (!Array.isArray(flags) || flags.length === 0) throw new Error("cull rules: tierA.flags must be a non-empty array");
  for (const flag of flags) {
    if (!TIER_A_FLAGS.includes(flag)) {
      throw new Error(`cull rules: tierA.flags may name ${TIER_A_FLAGS.join(", ")} only (got ${JSON.stringify(flag)})`);
    }
  }
  if (new Set(flags).size !== flags.length) throw new Error("cull rules: tierA.flags repeats a flag");

  const protect = raw.protect ?? {};
  const userTables = protect.userTables ?? USER_DATA_TABLES;
  if (!Array.isArray(userTables)) throw new Error("cull rules: protect.userTables must be an array");
  const tables = userTables.map((t) => tableName(t, "protect.userTables[]"));
  if (new Set(tables).size !== tables.length) throw new Error("cull rules: protect.userTables repeats a table");
  // These five are the definition of "a person touched it", not a default a rules file may drop.
  for (const t of USER_DATA_TABLES) {
    if (!tables.includes(t)) throw new Error(`cull rules: protect.userTables must keep ${t} (user data is never culled)`);
  }
  if (protect.noQualityRow === false) {
    throw new Error("cull rules: protect.noQualityRow must stay true (an unassessed URL is never culled)");
  }

  const qualityTables = raw.qualityTables ?? ["local_url_quality", "url_quality"];
  if (!Array.isArray(qualityTables) || qualityTables.length === 0) {
    throw new Error("cull rules: qualityTables must be a non-empty array");
  }

  const limits = raw.limits ?? {};
  const maxPercent = Number(limits.maxPercent ?? 12);
  if (!Number.isFinite(maxPercent) || maxPercent <= 0 || maxPercent > 100) {
    throw new Error(`cull rules: limits.maxPercent must be a number 0..100 (got ${JSON.stringify(limits.maxPercent)})`);
  }
  return {
    version: 1,
    tierA: { scoreAtMost: intIn(tierA.scoreAtMost, 2, "tierA.scoreAtMost", 0, 100), flags: [...flags].sort() },
    protect: { userTables: tables, noQualityRow: true },
    tables: { urls: tableName(raw.tables?.urls ?? "urls", "tables.urls"), qualityTables: qualityTables.map((t) => tableName(t, "qualityTables[]")) },
    limits: {
      maxPercent,
      batchSize: intIn(limits.batchSize, 500, "limits.batchSize", 1, 10000),
      soakDays: intIn(limits.soakDays, 30, "limits.soakDays", 0, 3650),
      samplesPerRule: intIn(limits.samplesPerRule, 50, "limits.samplesPerRule", 0, 500),
    },
  };
}

export function loadRules(file = DEFAULT_RULES_FILE) {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`cull rules file not found: ${path}`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`cull rules ${path} is not valid JSON: ${err.message}`);
  }
  const rules = normalizeRules(raw);
  return { path, rules, hash: rulesHash(rules) };
}

export function rulesHash(rules) {
  return sha256(canonicalJson(normalizeRules(rules)));
}

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

/** Every table the plan or a write needs, or a refusal naming the ones that are absent. */
export function resolveTables(db, rules) {
  const have = tableNames(db);
  const missing = [];
  if (!have.has(rules.tables.urls)) missing.push(rules.tables.urls);
  const quality = rules.tables.qualityTables.find((t) => have.has(t)) ?? null;
  if (!quality) missing.push(rules.tables.qualityTables.join(" or "));
  for (const t of rules.protect.userTables) if (!have.has(t)) missing.push(t);
  if (missing.length) {
    throw new Error(`cull: missing table(s) ${missing.join(", ")} - refusing to guess what the target holds`);
  }
  return { urls: rules.tables.urls, quality };
}

/** A host for a report line. A URL SQLite cannot parse keeps its raw text, truncated. */
function hostOf(url) {
  try { return new URL(url).host; } catch { return String(url ?? "").slice(0, 60); }
}

function truncatedTitle(title, max = 80) {
  const text = String(title ?? "").trim().replace(/\s+/g, " ");
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

/** `null` in a legacy row means "never written"; only a truthy `inactive` is culled. */
const ACTIVE = "COALESCE(u.inactive, 0) = 0";

function inScopeSql(rules, cols) {
  return cols.has("is_staged") ? `u.is_staged = 0 AND ${ACTIVE}` : ACTIVE;
}

function tierASql(rules, score) {
  const flags = rules.tierA.flags.map((f) => `q.${f} = 1`).join(" OR ");
  return [`(q.quality_score <= ?${flags ? ` OR ${flags}` : ""})`, score];
}

/**
 * Decide the plan. Reads only: no CREATE TEMP TABLE, no pragma that writes, and no transaction
 * that could journal a page. The row set is the tier A rows that are in scope, unprotected, and
 * carry a quality row; everything else is counted so the refusal or the sample can be explained.
 */
export function buildPlan({ db, rules, rulesFile = null, now = new Date() }) {
  const tables = resolveTables(db, rules);
  const cols = columnsOf(db, tables.urls);
  const scope = inScopeSql(rules, cols);
  const [tierA, score] = tierASql(rules, rules.tierA.scoreAtMost);

  // The table a percentage is taken over is the production-mirrored one: staged rows are local
  // drafts with a local id, and culling one would say nothing about the row it would become.
  const tableRows = cols.has("is_staged")
    ? db.prepare(`SELECT COUNT(*) AS n FROM ${tables.urls} u WHERE u.is_staged = 0`).get().n
    : db.prepare(`SELECT COUNT(*) AS n FROM ${tables.urls} u`).get().n;
  const stagedRows = cols.has("is_staged")
    ? db.prepare(`SELECT COUNT(*) AS n FROM ${tables.urls} u WHERE u.is_staged = 1`).get().n
    : 0;
  const inScope = db.prepare(`SELECT COUNT(*) AS n FROM ${tables.urls} u WHERE ${scope}`).get().n;
  const noQuality = rules.protect.noQualityRow
    ? db.prepare(`SELECT COUNT(*) AS n FROM ${tables.urls} u LEFT JOIN ${tables.quality} q ON q.url_id = u.id WHERE ${scope} AND q.url_id IS NULL`).get().n
    : 0;

  const flags = rules.tierA.flags;
  const rows = db.prepare(
    `SELECT u.id, u.url, u.title, ${cols.has("source") ? "u.source" : "NULL"} AS source,
            q.quality_score, ${flags.map((f) => `q.${f}`).join(", ")}
       FROM ${tables.urls} u JOIN ${tables.quality} q ON q.url_id = u.id
      WHERE ${scope} AND ${tierA}
      ORDER BY u.id`,
  ).all(score);

  const protectedByReason = Object.fromEntries(rules.protect.userTables.map((t) => [t, 0]));
  const protectedIds = new Set();
  for (const t of rules.protect.userTables) {
    for (const r of db.prepare(`SELECT url_id FROM ${t} WHERE url_id IS NOT NULL`).all()) {
      protectedIds.add(r.url_id);
      protectedByReason[t]++;
    }
  }

  const tierAIds = new Set(rows.map((r) => r.id));
  // `protectedByReason` counts every row in the table; keep the tier A intersection as well, since
  // that is the number a reader compares with the tier A total.
  const protectedTierAByReason = Object.fromEntries(rules.protect.userTables.map((t) => [t, 0]));
  const protectedTierAIds = new Set();
  for (const t of rules.protect.userTables) {
    for (const r of db.prepare(`SELECT url_id FROM ${t} WHERE url_id IS NOT NULL`).all()) {
      if (!tierAIds.has(r.url_id)) continue;
      protectedTierAIds.add(r.url_id);
      protectedTierAByReason[t]++;
    }
  }

  const candidates = rows.filter((r) => !protectedTierAIds.has(r.id));
  const matches = (r) => {
    const out = [];
    if (r.quality_score != null && r.quality_score <= rules.tierA.scoreAtMost) out.push("score_at_most");
    for (const f of flags) if (r[f] === 1) out.push(f.replace(/^is_/, ""));
    return out;
  };
  const byRule = Object.fromEntries(["score_at_most", ...flags.map((f) => f.replace(/^is_/, ""))].map((k) => [k, 0]));
  const overlap = {};
  for (const r of candidates) {
    const hit = matches(r);
    for (const k of hit) byRule[k]++;
    for (let i = 0; i < hit.length; i++) {
      for (let j = i + 1; j < hit.length; j++) {
        const key = `${hit[i]}+${hit[j]}`;
        overlap[key] = (overlap[key] ?? 0) + 1;
      }
    }
    if (hit.length > 1) overlap.multi = (overlap.multi ?? 0) + 1;
    if (hit.length === 0) overlap.none = (overlap.none ?? 0) + 1;
  }

  const bySource = {};
  for (const r of candidates) {
    const src = r.source ?? "(none)";
    bySource[src] = (bySource[src] ?? 0) + 1;
  }

  const samples = {};
  for (const key of Object.keys(byRule)) {
    samples[key] = [];
    for (const r of candidates) {
      if (samples[key].length >= rules.limits.samplesPerRule) break;
      if (!matches(r).includes(key)) continue;
      const flagsOn = Object.fromEntries(flags.map((f) => [f, r[f] === 1]));
      samples[key].push({
        id: r.id,
        host: hostOf(r.url),
        title: truncatedTitle(r.title),
        score: r.quality_score,
        flags: flagsOn,
      });
    }
  }

  const rowIds = candidates.map((r) => r.id).sort();
  const rowIdsHash = sha256(rowIds.join("\n"));
  const percent = tableRows ? (candidates.length / tableRows) * 100 : 0;
  const rulesDigest = rulesHash(rules);

  const plan = {
    kind: "skyhook-cull-plan",
    version: 1,
    createdAt: now.toISOString(),
    database: { urls: tables.urls, quality: tables.quality },
    rules: { file: rulesFile, hash: rulesDigest, rules },
    table: {
      rows: tableRows,
      inScope,
      alreadyInactive: tableRows - inScope,
      staged: stagedRows,
      noQualityRows: noQuality,
    },
    tierA: {
      matched: rows.length,
      protected: protectedTierAIds.size,
      candidates: candidates.length,
      percent: Number(percent.toFixed(4)),
    },
    rulesCounts: byRule,
    overlap,
    bySource: Object.fromEntries(Object.entries(bySource).sort((a, b) => b[1] - a[1])),
    protected: {
      tierA: { total: protectedTierAIds.size, byReason: protectedTierAByReason },
      byReason: protectedByReason,
      distinctIds: protectedIds.size,
    },
    samples,
    rowIds,
    rowIdsHash,
  };
  plan.planHash = sha256(`${rulesDigest}|${tableRows}|${rowIdsHash}`);
  return plan;
}

/** The directory a plan or journal writes to: `<dataDir>/cull` unless configured elsewhere. */
export function cullDir(config) {
  return config.cull?.dir ? resolve(config.cull.dir) : join(config.dataDir, "cull");
}

export function stampOf(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function latestFile(dir, prefix, suffix) {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(suffix)).sort().reverse();
  return files.length ? join(dir, files[0]) : null;
}

export function writePlanFile({ plan, dir, now = new Date() }) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `plan-${stampOf(now)}-${plan.rules.hash.slice(0, 8)}.json`);
  writeFileSync(path, `${JSON.stringify(plan, null, 2)}\n`);
  return path;
}

export function loadPlanFile(path) {
  if (!path) throw new Error("cull apply: no plan file (run `skyhook cull plan` first, or pass --plan)");
  if (!existsSync(path)) throw new Error(`cull apply: plan file not found: ${path}`);
  let plan;
  try {
    plan = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`cull apply: ${path} is not valid JSON: ${err.message}`);
  }
  if (plan?.kind !== "skyhook-cull-plan") throw new Error(`cull apply: ${path} is not a cull plan`);
  return plan;
}

/** The plan's own integrity: its ids are the ids the hash was made over. */
export function verifyPlan(plan) {
  if (!Array.isArray(plan.rowIds)) throw new Error("cull apply: the plan has no row ids");
  const ids = [...plan.rowIds].sort();
  const rowIdsHash = sha256(ids.join("\n"));
  if (rowIdsHash !== plan.rowIdsHash) throw new Error("cull apply: the plan's row ids do not match its rowIdsHash");
  const hash = sha256(`${plan.rules?.hash}|${plan.table?.rows}|${rowIdsHash}`);
  if (hash !== plan.planHash) throw new Error("cull apply: the plan file failed its integrity check (planHash)");
  return plan;
}

function ensureInactiveSince(db, urls) {
  const cols = columnsOf(db, urls);
  if (cols.has("inactive_since")) return false;
  db.exec(`ALTER TABLE ${urls} ADD COLUMN inactive_since TEXT`);
  return true;
}

function appendDurable(path, text) {
  const fd = openSync(path, "a");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The live cullable set, re-decided at apply/purge time so a row that gained user data is kept. */
export function liveCullableIds(db, rules) {
  const tables = resolveTables(db, rules);
  const cols = columnsOf(db, tables.urls);
  const scope = inScopeSql(rules, cols);
  const [tierA, score] = tierASql(rules, rules.tierA.scoreAtMost);
  const rows = db.prepare(
    `SELECT u.id FROM ${tables.urls} u JOIN ${tables.quality} q ON q.url_id = u.id
      WHERE ${scope} AND ${tierA}`,
  ).all(score);
  const protectedIds = new Set();
  for (const t of rules.protect.userTables) {
    for (const r of db.prepare(`SELECT url_id FROM ${t} WHERE url_id IS NOT NULL`).all()) protectedIds.add(r.url_id);
  }
  return { tables, ids: new Set(rows.map((r) => r.id).filter((id) => !protectedIds.has(id))) };
}

function countInactive(db, urls) {
  return db.prepare(`SELECT COUNT(*) AS n FROM ${urls} WHERE inactive = 1`).get().n;
}

/**
 * Soft-cull the plan's rows. The journal line for a batch is written and fsynced before the UPDATE
 * that batch performs, so a crash between the two leaves a restore that can only agree with the DB.
 */
export function applyPlan({
  db, plan, rules, journalPath, allowLarge = false, log = () => {}, hooks = {}, now = new Date(),
}) {
  verifyPlan(plan);
  const currentHash = rulesHash(rules);
  if (plan.rules?.hash !== currentHash) {
    throw new Error(`cull apply: the rules changed since the plan (${plan.rules?.hash?.slice(0, 8)} -> ${currentHash.slice(0, 8)}); run \`cull plan\` again`);
  }
  const maxPercent = rules.limits.maxPercent;
  if (plan.tierA.percent > maxPercent && !allowLarge) {
    throw new Error(`cull apply: the plan covers ${plan.tierA.percent}% of the table, over the ${maxPercent}% limit; pass --allow-large to accept it`);
  }

  const { tables, ids: live } = liveCullableIds(db, rules);
  const urls = tables.urls;
  const addedInactiveSince = ensureInactiveSince(db, urls);
  if (!journalPath) throw new Error("cull apply: a journal path is required");
  if (journalPath && existsSync(journalPath)) throw new Error(`cull apply: journal already exists: ${journalPath}`);
  mkdirSync(dirname(journalPath), { recursive: true });
  writeFileSync(journalPath, "");
  const at = now.toISOString();
  appendDurable(journalPath, `${JSON.stringify({
    type: "header", version: 1, at, urls, rulesHash: currentHash,
    planHash: plan.planHash, tableRows: plan.table.rows, addedInactiveSince,
  })}\n`);

  const planned = plan.rowIds.length;
  const toApply = plan.rowIds.filter((id) => live.has(id));
  const skipped = planned - toApply.length;
  const batchSize = rules.limits.batchSize;
  let updated = 0;
  let before = countInactive(db, urls);
  log(`  plan            ${planned.toLocaleString()} rows, ${plan.tierA.percent}% of ${plan.table.rows.toLocaleString()}${allowLarge ? " (large plan allowed)" : ""}`);
  log(`  live now        ${toApply.length.toLocaleString()} still cullable, ${skipped.toLocaleString()} skipped`);
  log(`  inactive        ${before.toLocaleString()} before`);

  const priorStmt = db.prepare(`SELECT id, inactive, inactive_since FROM ${urls} WHERE id = ?`);
  for (let i = 0; i < toApply.length; i += batchSize) {
    const batch = toApply.slice(i, i + batchSize);
    const rows = batch.map((id) => priorStmt.get(id)).filter(Boolean);
    // A row that vanished between the live count and this read is not journaled and not updated.
    if (!rows.length) continue;
    const line = { type: "batch", at, rows };
    appendDurable(journalPath, `${JSON.stringify(line)}\n`);
    if (hooks.beforeUpdate) hooks.beforeUpdate({ index: i / batchSize, rows });
    const set = rows.map(() => "?").join(", ");
    const update = db.prepare(`UPDATE ${urls} SET inactive = 1, inactive_since = ? WHERE id IN (${set}) AND COALESCE(inactive, 0) = 0`);
    const result = update.run(at, ...rows.map((r) => r.id));
    updated += result.changes;
    const after = countInactive(db, urls);
    log(`  batch ${String(i / batchSize + 1).padStart(3)}       ${result.changes} updated, inactive ${after.toLocaleString()} (+${after - before})`);
    before = after;
  }
  const remaining = toApply.length - updated;
  log(`  done            ${updated.toLocaleString()} soft-culled, ${remaining.toLocaleString()} unchanged`);
  return { planned, applied: toApply.length, updated, skipped, remaining, journalPath, addedInactiveSince };
}

export function restoreJournal({ db, journalPath, log = () => {} }) {
  if (!journalPath || !existsSync(journalPath)) throw new Error(`cull restore: journal not found: ${journalPath ?? "(none)"}`);
  const lines = readFileSync(journalPath, "utf8").split("\n").filter(Boolean);
  if (!lines.length) throw new Error(`cull restore: journal is empty: ${journalPath}`);
  const header = JSON.parse(lines[0]);
  if (header.type !== "header") throw new Error("cull restore: the journal has no header line");
  const urls = header.urls ?? "urls";
  ensureInactiveSince(db, urls);
  const update = db.prepare(`UPDATE ${urls} SET inactive = ?, inactive_since = ? WHERE id = ?`);
  let restored = 0;
  let batches = 0;
  const run = db.transaction((rows) => {
    for (const r of rows) {
      update.run(r.inactive ?? 0, r.inactive_since ?? null, r.id);
      restored++;
    }
  });
  for (const line of lines.slice(1)) {
    const entry = JSON.parse(line);
    if (entry.type !== "batch" || !Array.isArray(entry.rows)) continue;
    run(entry.rows);
    batches++;
  }
  log(`  restored        ${restored.toLocaleString()} rows from ${batches} batch(es)`);
  return { restored, batches, header };
}

/** Everything purge would delete, and everything it must explain instead. */
export function purgeCandidates({ db, rules, now = new Date(), soakDays = rules.limits.soakDays }) {
  const tables = resolveTables(db, rules);
  const cols = columnsOf(db, tables.urls);
  const scoped = cols.has("is_staged") ? `${tables.urls}.is_staged = 0 AND` : "";
  const sinceCol = cols.has("inactive_since");
  const cutoff = new Date(now.getTime() - soakDays * 86400000).toISOString();
  const protectedIds = new Set();
  for (const t of rules.protect.userTables) {
    for (const r of db.prepare(`SELECT url_id FROM ${t} WHERE url_id IS NOT NULL`).all()) protectedIds.add(r.url_id);
  }
  const rows = sinceCol
    ? db.prepare(
      `SELECT id, url, source, inactive_since FROM ${tables.urls}
        WHERE ${scoped} inactive = 1 AND inactive_since IS NOT NULL AND inactive_since <= ?
        ORDER BY id`,
    ).all(cutoff)
    : [];
  const noSince = sinceCol
    ? db.prepare(`SELECT COUNT(*) AS n FROM ${tables.urls} WHERE ${scoped} inactive = 1 AND inactive_since IS NULL`).get().n
    : db.prepare(`SELECT COUNT(*) AS n FROM ${tables.urls} WHERE ${scoped} inactive = 1`).get().n;
  const young = sinceCol
    ? db.prepare(`SELECT COUNT(*) AS n FROM ${tables.urls} WHERE ${scoped} inactive = 1 AND inactive_since IS NOT NULL AND inactive_since > ?`).get(cutoff).n
    : 0;
  const eligible = rows.filter((r) => !protectedIds.has(r.id));
  const protectedRows = rows.length - eligible.length;
  return {
    cutoff, soakDays, sinceColumn: sinceCol, eligible, protectedRows, noSince, young,
    bySource: eligible.reduce((acc, r) => { const s = r.source ?? "(none)"; acc[s] = (acc[s] ?? 0) + 1; return acc; }, {}),
  };
}

export function purgeCulled({
  db, rules, confirm = null, soakDays = rules.limits.soakDays, now = new Date(), journalPath, log = () => {},
}) {
  const found = purgeCandidates({ db, rules, now, soakDays });
  log(`  soak            ${soakDays}d, cutoff ${found.cutoff}`);
  log(`  eligible        ${found.eligible.length.toLocaleString()} rows${found.sinceColumn ? "" : " (no inactive_since column: nothing can prove a soak)"}`);
  log(`  not eligible    ${found.noSince.toLocaleString()} with no inactive_since, ${found.young.toLocaleString()} younger than the soak, ${found.protectedRows.toLocaleString()} protected`);
  if (confirm == null) {
    log("  dry run         nothing deleted; pass --confirm <the eligible count> to delete");
    return { dryRun: true, ...found, deleted: 0 };
  }
  const typed = Number(String(confirm).trim());
  if (!Number.isInteger(typed) || typed !== found.eligible.length) {
    throw new Error(`cull purge: --confirm ${confirm} does not match the ${found.eligible.length.toLocaleString()} eligible rows; nothing deleted`);
  }
  if (!found.eligible.length) {
    log("  done            nothing to delete");
    return { dryRun: false, ...found, deleted: 0 };
  }
  if (!journalPath) throw new Error("cull purge: a journal path is required");
  mkdirSync(dirname(journalPath), { recursive: true });
  if (existsSync(journalPath)) throw new Error(`cull purge: journal already exists: ${journalPath}`);
  writeFileSync(journalPath, "");
  appendDurable(journalPath, `${JSON.stringify({ type: "purge", at: now.toISOString(), soakDays, cutoff: found.cutoff })}\n`);
  const batchSize = rules.limits.batchSize;
  let deleted = 0;
  for (let i = 0; i < found.eligible.length; i += batchSize) {
    const batch = found.eligible.slice(i, i + batchSize);
    appendDurable(journalPath, `${JSON.stringify({ type: "delete", at: now.toISOString(), rows: batch })}\n`);
    const set = batch.map(() => "?").join(", ");
    const result = db.prepare(`DELETE FROM ${rules.tables.urls} WHERE id IN (${set})`).run(...batch.map((r) => r.id));
    deleted += result.changes;
    log(`  batch ${String(i / batchSize + 1).padStart(3)}       ${result.changes} deleted`);
  }
  log(`  done            ${deleted.toLocaleString()} rows hard-deleted`);
  return { dryRun: false, ...found, deleted, journalPath };
}
