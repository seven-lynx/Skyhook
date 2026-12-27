/**
 * cull.test.mjs - the four cull verbs against a throwaway offline DB.
 *
 * Every case builds its own SQLite file under `.tmp-cull-*` with the tables the rules name, so the
 * plan never touches a real `.skyhook/`. The cases pin the approved scope (tier A only, thin kept,
 * user data protected, no-quality kept), the plan hash, the journal-before-write order, the restore,
 * the 12 percent refusal, and the purge soak.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import Database from "better-sqlite3";
import {
  applyPlan, buildPlan, loadRules, normalizeRules, purgeCulled, restoreJournal, rulesHash,
  verifyPlan, writePlanFile, loadPlanFile,
} from "../src/core/cull.js";

const root = process.cwd();
const tmp = join(root, `.tmp-cull-${process.pid}`);
const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const USER_TABLES = ["ratings", "saved_urls", "collection_items", "shared_urls", "url_reports"];

function makeDb(name) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "offline.db"));
  db.exec(`
    CREATE TABLE urls (
      id TEXT PRIMARY KEY, url TEXT, title TEXT, source TEXT,
      is_staged INTEGER DEFAULT 0, inactive INTEGER DEFAULT 0,
      inactive_since TEXT
    );
    CREATE TABLE local_url_quality (
      url_id TEXT PRIMARY KEY, quality_score INTEGER,
      is_spam INTEGER DEFAULT 0, is_parked INTEGER DEFAULT 0,
      is_broken INTEGER DEFAULT 0, is_thin INTEGER DEFAULT 0
    );
  `);
  for (const t of USER_TABLES) db.exec(`CREATE TABLE ${t} (id TEXT PRIMARY KEY, url_id TEXT)`);
  db.dir = dir;
  opened.push(db);
  return db;
}

function addUrl(db, { id, url = `https://${id}.example/page`, title = `Title ${id}`, source = "test", staged = 0, inactive = 0, inactiveSince = null, score = 8, spam = 0, parked = 0, broken = 0, thin = 0 }) {
  db.prepare("INSERT INTO urls (id, url, title, source, is_staged, inactive, inactive_since) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, url, title, source, staged, inactive, inactiveSince);
  if (score !== null) {
    db.prepare("INSERT INTO local_url_quality (url_id, quality_score, is_spam, is_parked, is_broken, is_thin) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, score, spam, parked, broken, thin);
  }
}

function protectedBy(db, table, id) {
  db.prepare(`INSERT INTO ${table} (id, url_id) VALUES (?, ?)`).run(`${table}-${id}`, id);
}

const rules = () => normalizeRules({}); // the shipped default shape

test("cull rules: a thin-only row is kept and a user-data row is protected", () => {
  const db = makeDb("rules");
  addUrl(db, { id: "thin", score: 3, thin: 1 });        // thin with a decent score: kept
  addUrl(db, { id: "rated", score: 1 });                // tier A, but a person rated it
  addUrl(db, { id: "saved", score: 1 });
  addUrl(db, { id: "culled", score: 1 });               // tier A, untouched: the only candidate
  protectedBy(db, "ratings", "rated");
  protectedBy(db, "saved_urls", "saved");
  const plan = buildPlan({ db, rules: rules() });

  assert.deepEqual(plan.rowIds, ["culled"], "only the untouched tier A row is a candidate");
  assert.equal(plan.tierA.matched, 3, "thin is not tier A, so three rows match");
  assert.equal(plan.protected.tierA.byReason.ratings, 1);
  assert.equal(plan.protected.tierA.byReason.saved_urls, 1);
  assert.ok(!plan.rowIds.includes("thin"));
  assert.ok(!plan.rowIds.includes("rated"));
  assert.throws(
    () => normalizeRules({ protect: { userTables: ["ratings"] } }),
    /must keep saved_urls/,
    "the five user-data tables are not optional",
  );
  db.close();
});

test("cull plan: the rules hash and the plan hash change when the rules change", () => {
  const db = makeDb("hash");
  addUrl(db, { id: "low", score: 2 });
  addUrl(db, { id: "mid", score: 3 });
  const a = { ...rules(), tierA: { scoreAtMost: 2, flags: ["is_spam", "is_parked", "is_broken"] } };
  const b = { ...rules(), tierA: { scoreAtMost: 3, flags: ["is_spam", "is_parked", "is_broken"] } };
  const planA = buildPlan({ db, rules: a });
  const planB = buildPlan({ db, rules: b });

  assert.notEqual(rulesHash(a), rulesHash(b), "a changed score bound changes the rules hash");
  assert.notEqual(planA.planHash, planB.planHash, "and the plan hash with it");
  assert.deepEqual(planA.rowIds, ["low"]);
  assert.deepEqual(planB.rowIds, ["low", "mid"]);
  db.close();
});

test("cull plan: the plan file carries its hash and survives a round trip", () => {
  const db = makeDb("planfile");
  addUrl(db, { id: "a", score: 1 });
  const plan = buildPlan({ db, rules: rules() });
  const path = writePlanFile({ plan, dir: join(db.dir, "cull") });
  const loaded = loadPlanFile(path);
  assert.equal(loaded.planHash, plan.planHash);
  assert.deepEqual(loaded.rowIds, plan.rowIds);
  assert.equal(loaded.rules.hash, rulesHash(rules()));
  assert.doesNotThrow(() => verifyPlan(loaded));
  assert.throws(() => verifyPlan({ ...loaded, rowIds: [] }), /rowIdsHash|integrity/);
  db.close();
});

test("cull plan: a missing target table is a refusal, not a guess", () => {
  const db = makeDb("missing");
  db.exec("DROP TABLE url_reports");
  assert.throws(() => buildPlan({ db, rules: rules() }), /missing table.*url_reports/);
  db.close();
});

test("cull apply: the journal is written before the write, and restore undoes it", () => {
  const db = makeDb("apply");
  addUrl(db, { id: "a", score: 1, inactive: 0, inactiveSince: null });
  const plan = buildPlan({ db, rules: rules() });
  const journal = join(db.dir, "journal-throws.jsonl");

  // The hook runs after the journal line is fsynced and before the UPDATE. Throwing here is a crash
  // between the two: the journal must already hold the prior values, and the row must be untouched.
  assert.throws(
    () => applyPlan({ db, plan, rules: rules(), journalPath: journal, allowLarge: true, hooks: { beforeUpdate: () => { throw new Error("crash"); } } }),
    /crash/,
  );
  const lines = readFileSync(journal, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "header");
  assert.equal(lines[1].type, "batch");
  assert.deepEqual(lines[1].rows.map((r) => r.id), ["a"]);
  assert.equal(db.prepare("SELECT inactive FROM urls WHERE id = 'a'").get().inactive, 0, "the write did not happen");

  // A real run journals the same prior values and writes both columns.
  const journal2 = join(db.dir, "journal.jsonl");
  const result = applyPlan({ db, plan, rules: rules(), journalPath: journal2, allowLarge: true });
  assert.equal(result.updated, 1);
  const after = db.prepare("SELECT inactive, inactive_since FROM urls WHERE id = 'a'").get();
  assert.equal(after.inactive, 1);
  assert.ok(after.inactive_since);

  const undone = restoreJournal({ db, journalPath: journal2 });
  assert.equal(undone.restored, 1);
  const back = db.prepare("SELECT inactive, inactive_since FROM urls WHERE id = 'a'").get();
  assert.equal(back.inactive, 0);
  assert.equal(back.inactive_since, null);
  db.close();
});

test("cull apply: a plan over 12 percent is refused without --allow-large", () => {
  const db = makeDb("large");
  for (let i = 0; i < 10; i++) addUrl(db, { id: `u${i}`, score: i < 2 ? 1 : 8 }); // 2/10 = 20%
  const plan = buildPlan({ db, rules: rules() });
  assert.equal(plan.tierA.percent, 20);
  const journal = join(db.dir, "journal.jsonl");
  assert.throws(
    () => applyPlan({ db, plan, rules: rules(), journalPath: journal }),
    /20% of the table.*12% limit.*--allow-large/,
  );
  assert.ok(!existsSync(journal), "a refused plan writes no journal");
  const ok = applyPlan({ db, plan, rules: rules(), journalPath: journal, allowLarge: true });
  assert.equal(ok.updated, 2);
  db.close();
});

test("cull apply: a plan made under another rules file is refused", () => {
  const db = makeDb("hashmismatch");
  addUrl(db, { id: "a", score: 1 });
  const plan = buildPlan({ db, rules: rules() });
  const changed = { ...rules(), tierA: { scoreAtMost: 1, flags: ["is_spam", "is_parked", "is_broken"] } };
  assert.throws(
    () => applyPlan({ db, plan, rules: changed, journalPath: join(db.dir, "j.jsonl") }),
    /the rules changed since the plan/,
  );
  db.close();
});

test("cull purge: rows inside the soak are refused, and the typed count must match", () => {
  const db = makeDb("purge");
  const now = new Date();
  const recent = new Date(now.getTime() - 10 * 86400000).toISOString();
  const old = new Date(now.getTime() - 40 * 86400000).toISOString();
  addUrl(db, { id: "young", score: 1, inactive: 1, inactiveSince: recent });
  addUrl(db, { id: "soaked", score: 1, inactive: 1, inactiveSince: old });
  addUrl(db, { id: "active", score: 1 });

  const dry = purgeCulled({ db, rules: rules(), now, log: () => {} });
  assert.equal(dry.eligible.length, 1, "only the 40-day-old row is past a 30-day soak");
  assert.equal(dry.young, 1);

  assert.throws(() => purgeCulled({ db, rules: rules(), now, confirm: 2, log: () => {} }), /does not match/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM urls").get().n, 3, "a refused purge deletes nothing");

  const done = purgeCulled({ db, rules: rules(), now, confirm: 1, journalPath: join(db.dir, "purge.jsonl"), log: () => {} });
  assert.equal(done.deleted, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM urls").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM urls WHERE id = 'soaked'").get().n, 0);
  db.close();
});

test("cull purge: a protected row is never a candidate even when it has soaked", () => {
  const db = makeDb("purge-protected");
  const old = new Date(Date.now() - 60 * 86400000).toISOString();
  addUrl(db, { id: "kept", score: 1, inactive: 1, inactiveSince: old });
  protectedBy(db, "collection_items", "kept");
  const dry = purgeCulled({ db, rules: rules(), log: () => {} });
  assert.equal(dry.eligible.length, 0);
  assert.equal(dry.protectedRows, 1);
  db.close();
});

test("cull rules: the shipped file loads and names tier A without thin", () => {
  const loaded = loadRules();
  assert.equal(loaded.rules.tierA.scoreAtMost, 2);
  assert.deepEqual(loaded.rules.tierA.flags, ["is_broken", "is_parked", "is_spam"]);
  assert.ok(!loaded.rules.tierA.flags.includes("is_thin"));
  assert.equal(loaded.hash.length, 64);
});

test("cull: a config-declared cull job reaches the pipeline page", async () => {
  const { pipelineStatus } = await import("../src/interfaces/pipeline.js");
  const { getConfig } = await import("../src/config.js");
  const cfg = getConfig();
  const before = { jobs: cfg.pipeline.jobs, stagedDir: cfg.stagedDir, status: cfg.pipeline.status };
  mkdirSync(join(tmp, "staged-empty"), { recursive: true });
  cfg.pipeline.status = null;
  cfg.stagedDir = join(tmp, "staged-empty");
  cfg.pipeline.jobs = {
    "cull-plan": { label: "Cull plan (read-only)", command: ["bin/skyhook.js", "cull", "plan"] },
    "cull-apply": { label: "Cull apply (soft)", command: ["bin/skyhook.js", "cull", "apply"], danger: true },
  };
  try {
    const status = pipelineStatus();
    const plan = status.jobs.find((j) => j.key === "cull-plan");
    const apply = status.jobs.find((j) => j.key === "cull-apply");
    assert.ok(plan, "the read-only plan is listed");
    assert.equal(plan.label, "Cull plan (read-only)");
    assert.equal(plan.danger, false);
    assert.ok(apply);
    assert.equal(apply.danger, true, "apply is the dangerous button");
  } finally {
    cfg.pipeline.jobs = before.jobs;
    cfg.pipeline.status = before.status;
    cfg.stagedDir = before.stagedDir;
  }
});
