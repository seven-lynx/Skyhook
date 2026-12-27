/**
 * promote.test.mjs - `skyhook promote` re-decides only the `approved` column.
 *
 * A held row is uploaded with `approved = false`, and an upsert with `ignoreDuplicates` cannot flip
 * it afterwards, so the row stays invisible to `roam()` for good unless something updates that one
 * column. These cases pin the gate to the upload's own (a tag that resolves, an assessment, a score
 * above 2, no spam, parked, paywalled, thin or broken flag) and pin the dry run to zero writes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "fs";
import { join } from "path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { meetsGate, parseMax, promoteHeld } from "../src/core/promote.js";

const root = process.cwd();

/** A chainable stub: select/in/eq, update/eq, resolved on await. */
function sbStub({
  heldUrls, tags = [{ id: "t1", slug: "cities" }], tagLinks = {}, quality = {},
  failUpdateFor = null, updateTouches = 1, alreadyApproved = [],
  failTags = false, failTagLinksFor = null, failQualityFor = null,
}) {
  const updates = [];
  return {
    updates,
    from(table) {
      const state = { filters: {}, mode: "select", patch: null };
      const api = {
        select: () => api,
        in: (col, values) => { state.filters[col] = values; return api; },
        eq: (col, value) => { state.filters[col] = value; return api; },
        update: (patch) => { state.mode = "update"; state.patch = patch; return api; },
        then: (resolve) => {
          if (state.mode === "update") {
            if (failUpdateFor && state.filters.id === failUpdateFor) {
              return resolve({ data: null, error: { message: "update refused" } });
            }
            updates.push({ id: state.filters.id, patch: state.patch });
            // What a real `.update(...).select("id")` answers: the rows it touched.
            return resolve({ data: updateTouches === 1 ? [{ id: state.filters.id }] : [], error: null });
          }
          if (table === "urls") {
            const ids = state.filters.id ?? [];
            // The `approved = false` filter is applied, not just recorded: a stub that ignores it
            // would let the `.eq("approved", false)` be deleted without a test going red.
            const rows = heldUrls.filter((id) => ids.includes(id));
            const filtered = state.filters.approved === false ? rows.filter((id) => !alreadyApproved.includes(id)) : rows;
            return resolve({ data: filtered.map((id) => ({ id })), error: null });
          }
          if (table === "tags") return resolve({ data: failTags ? null : tags, error: failTags ? { message: "vocabulary read failed" } : null });
          if (table === "url_tags") {
            if (state.filters.url_id === failTagLinksFor) return resolve({ data: null, error: { message: "tag read failed" } });
            return resolve({ data: (tagLinks[state.filters.url_id] ?? []).map((tag_id) => ({ tag_id })), error: null });
          }
          if (table === "url_quality") {
            if (state.filters.url_id === failQualityFor) return resolve({ data: null, error: { message: "quality read failed" } });
            const q = quality[state.filters.url_id];
            return resolve({ data: q ? [q] : [], error: null });
          }
          return resolve({ data: [], error: null });
        },
      };
      return api;
    },
  };
}

function dbWith(ids) {
  const dir = join(root, `.tmp-promote-${process.pid}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "offline.db"));
  db.exec("CREATE TABLE urls (id TEXT PRIMARY KEY, url TEXT, is_staged INTEGER DEFAULT 0)");
  for (const id of ids) db.prepare("INSERT INTO urls (id, url, is_staged) VALUES (?, ?, 0)").run(id, `https://a.example/${id}`);
  db.dir = dir;
  return db;
}

test("promote: a held row that now meets the gate has its approved column set", async () => {
  const db = dbWith(["u1"]);
  const sb = sbStub({ heldUrls: ["u1"], tagLinks: { u1: ["t1"] }, quality: { u1: { quality_score: 8 } } });
  const r = await promoteHeld({ sb, db });
  assert.deepEqual({ held: r.held, promoted: r.promoted }, { held: 1, promoted: 1 });
  assert.deepEqual(sb.updates, [{ id: "u1", patch: { approved: true } }], "only the approved column");
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("promote: dry run counts the same rows and writes nothing", async () => {
  const db = dbWith(["u1"]);
  const sb = sbStub({ heldUrls: ["u1"], tagLinks: { u1: ["t1"] }, quality: { u1: { quality_score: 8 } } });
  const r = await promoteHeld({ sb, db, dryRun: true });
  assert.equal(r.promoted, 1);
  assert.deepEqual(sb.updates, [], "a dry run writes nothing");
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("promote: every reason a row stays held is counted, not merged", async () => {
  const ids = ["untagged", "unassessed", "low", "spam", "unknownSlug"];
  const db = dbWith(ids);
  const sb = sbStub({
    heldUrls: ids,
    tags: [{ id: "t1", slug: "cities" }],
    tagLinks: { untagged: [], unassessed: ["t1"], low: ["t1"], spam: ["t1"], unknownSlug: ["tx"] },
    quality: {
      unassessed: undefined,
      low: { quality_score: 2 },
      spam: { quality_score: 8, is_spam: true },
      unknownSlug: { quality_score: 8 },
    },
  });
  const r = await promoteHeld({ sb, db });
  assert.equal(r.promoted, 0);
  assert.deepEqual(r.skipped, { untagged: 2, unassessed: 1, lowScore: 1, flagged: 1, notUpdated: 0 }, "unknownSlug has a tag id the vocabulary does not hold, so it reads as untagged");
  assert.deepEqual(sb.updates, []);
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("5: an update that touches no row is skipped, not counted as promoted", async () => {
  const db = dbWith(["u1"]);
  const sb = sbStub({ heldUrls: ["u1"], tagLinks: { u1: ["t1"] }, quality: { u1: { quality_score: 8 } }, updateTouches: 0 });
  const r = await promoteHeld({ sb, db });
  assert.equal(r.promoted, 0, "no affected row means no promotion");
  assert.equal(r.skipped.notUpdated, 1);
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("promote: only rows still unapproved on the target are candidates", async () => {
  const db = dbWith(["u1", "u2"]);
  const sb = sbStub({ heldUrls: ["u2"], tagLinks: { u1: ["t1"], u2: ["t1"] }, quality: { u1: { quality_score: 8 }, u2: { quality_score: 8 } } });
  const r = await promoteHeld({ sb, db });
  assert.deepEqual({ uploaded: r.uploaded, held: r.held, promoted: r.promoted }, { uploaded: 2, held: 1, promoted: 1 });
  assert.equal(sb.updates[0].id, "u2");
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("promote: max stops after that many promotions", async () => {
  const db = dbWith(["u1", "u2", "u3"]);
  const sb = sbStub({ heldUrls: ["u1", "u2", "u3"], tagLinks: { u1: ["t1"], u2: ["t1"], u3: ["t1"] }, quality: { u1: { quality_score: 8 }, u2: { quality_score: 8 }, u3: { quality_score: 8 } } });
  const r = await promoteHeld({ sb, db, max: 2 });
  assert.equal(r.promoted, 2);
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("promote: the gate is the upload's gate", () => {
  const vocab = new Set(["cities"]);
  assert.equal(meetsGate({ tags: ["cities"], quality: { quality_score: 8 }, vocab }), true);
  assert.equal(meetsGate({ tags: ["cities"], quality: { quality_score: 2 }, vocab }), false);
  assert.equal(meetsGate({ tags: ["made-up"], quality: { quality_score: 8 }, vocab }), false);
  assert.equal(meetsGate({ tags: ["cities"], quality: { quality_score: 8, is_thin: true }, vocab }), false);
  assert.equal(meetsGate({ tags: ["cities"], quality: null, vocab }), false);
  assert.equal(meetsGate({ tags: ["cities"], quality: { quality_score: 8 }, vocab: null }), false);
});

test("1: --max is absent or a whole number of rows, never a guess", () => {
  assert.equal(parseMax("3"), 3);
  assert.equal(parseMax(" 12 "), 12);
  for (const bad of ["abc", "50x", "0", "-3", "", "1.5"]) {
    assert.throws(() => parseMax(bad), /--max must be a whole number/, `"${bad}" must be refused`);
  }
});

test("1: a malformed --max refuses before any request or write", () => {
  for (const bad of ["abc", "50x", "0", "-3"]) {
    const res = spawnSync(process.execPath, [join(root, "bin", "skyhook.js"), "promote", "--max", bad], {
      cwd: root, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" },
    });
    assert.equal(res.status, 1, `--max ${bad} exits 1`);
    assert.match(res.stderr, /promote: --max must be a whole number of rows/);
    assert.doesNotMatch(res.stderr, /storage\.url/, "it refuses before asking for a credential");
  }
});

test("4: the plan is printed before the first update", async () => {
  const db = dbWith(["u1", "u2"]);
  const lines = [];
  const sb = sbStub({ heldUrls: ["u1", "u2"], tagLinks: { u1: ["t1"], u2: [] }, quality: { u1: { quality_score: 8 } } });
  let updatesWhenPlanned = -1;
  const spy = {
    ...sb,
    from(table) {
      const api = sb.from(table);
      const update = api.update;
      api.update = (patch) => { updatesWhenPlanned = updatesWhenPlanned === -1 ? sb.updates.length : updatesWhenPlanned; return update(patch); };
      return api;
    },
  };
  await promoteHeld({ sb: spy, db, log: (line) => lines.push(line) });
  assert.match(lines[0], /plan\s+2 held, 1 meet the gate, 1 to promote/);
  assert.equal(updatesWhenPlanned, 0, "the plan line came first");
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("4: a mid-run failure says how many were promoted", async () => {
  const db = dbWith(["u1", "u2"]);
  const sb = sbStub({ heldUrls: ["u1", "u2"], tagLinks: { u1: ["t1"], u2: ["t1"] }, quality: { u1: { quality_score: 8 }, u2: { quality_score: 8 } }, failUpdateFor: "u2" });
  await assert.rejects(async () => {
    try { await promoteHeld({ sb, db }); } catch (err) { throw err; }
  }, (err) => {
    assert.match(err.message, /Promoting u2 failed/);
    assert.equal(err.promoted, 1, "one row was already written");
    assert.ok("skipped" in err && "held" in err);
    return true;
  });
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("4: max defers the rest instead of hiding it", async () => {
  const db = dbWith(["u1", "u2", "u3"]);
  const sb = sbStub({ heldUrls: ["u1", "u2", "u3"], tagLinks: { u1: ["t1"], u2: ["t1"], u3: ["t1"] }, quality: { u1: { quality_score: 8 }, u2: { quality_score: 8 }, u3: { quality_score: 8 } } });
  const r = await promoteHeld({ sb, db, max: 2 });
  assert.deepEqual({ promotable: r.promotable, promoted: r.promoted, deferred: r.deferred }, { promotable: 3, promoted: 2, deferred: 1 });
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("6: the approved filter is applied, so a row the target already serves is not a candidate", async () => {
  const db = dbWith(["u1", "u2"]);
  const sb = sbStub({
    heldUrls: ["u1", "u2"],
    alreadyApproved: ["u2"],
    tagLinks: { u1: ["t1"], u2: ["t1"] },
    quality: { u1: { quality_score: 8 }, u2: { quality_score: 8 } },
  });
  const r = await promoteHeld({ sb, db });
  assert.deepEqual({ held: r.held, promoted: r.promoted }, { held: 1, promoted: 1 });
  assert.deepEqual(sb.updates.map((u) => u.id), ["u1"], "the approved row was never touched");
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("7: a vocabulary read error writes nothing", async () => {
  const db = dbWith(["u1"]);
  const sb = sbStub({ heldUrls: ["u1"], failTags: true, tagLinks: { u1: ["t1"] }, quality: { u1: { quality_score: 8 } } });
  await assert.rejects(() => promoteHeld({ sb, db }), /Reading the tag vocabulary failed/);
  assert.deepEqual(sb.updates, [], "nothing was written");
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("7: a per-row tag read error writes nothing, because deciding precedes writing", async () => {
  const db = dbWith(["u1", "u2"]);
  const sb = sbStub({
    heldUrls: ["u1", "u2"], failTagLinksFor: "u2",
    tagLinks: { u1: ["t1"], u2: ["t1"] }, quality: { u1: { quality_score: 8 }, u2: { quality_score: 8 } },
  });
  await assert.rejects(() => promoteHeld({ sb, db }), /Reading tags for u2 failed/);
  assert.deepEqual(sb.updates, [], "u1 was decided, not written");
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("7: a per-row quality read error writes nothing", async () => {
  const db = dbWith(["u1", "u2"]);
  const sb = sbStub({
    heldUrls: ["u1", "u2"], failQualityFor: "u1",
    tagLinks: { u1: ["t1"], u2: ["t1"] }, quality: { u1: { quality_score: 8 }, u2: { quality_score: 8 } },
  });
  await assert.rejects(() => promoteHeld({ sb, db }), /Reading quality for u1 failed/);
  assert.deepEqual(sb.updates, []);
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});

test("7: an update error stops at the written prefix and names it", async () => {
  const db = dbWith(["u1", "u2", "u3"]);
  const sb = sbStub({
    heldUrls: ["u1", "u2", "u3"], failUpdateFor: "u2",
    tagLinks: { u1: ["t1"], u2: ["t1"], u3: ["t1"] },
    quality: { u1: { quality_score: 8 }, u2: { quality_score: 8 }, u3: { quality_score: 8 } },
  });
  await assert.rejects(() => promoteHeld({ sb, db }), (err) => {
    assert.equal(err.promoted, 1);
    assert.deepEqual(sb.updates.map((u) => u.id), ["u1"], "exactly the prefix before the failure");
    return true;
  });
  db.close(); rmSync(db.dir, { recursive: true, force: true });
});
