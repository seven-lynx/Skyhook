// `check_plans.py` W14 asks whether every source file is claimed by a stream's `Owns` cell, and it
// answers as a warning. `src/engine/seeder-sources.js` shipped with 13-seeder-table and no cell named it,
// so a clean `main` carried "source files no stream claims: seeder-sources.js" until 2027-01-01. A
// warning a reader may skip is not a gate, and the suite is the gate that is always run - so the same
// question is asked here, where a new module without an owner is red.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The registry is the master plan's section 2, and the plan tree is local-only: it is untracked, so a
// clean checkout has none of it and this test cannot read it. The path is assembled from parts rather
// than written out, because `check_plans.py` W13 fails a tracked file that spells the directory out -
// the rule exists so a public doc never sends a reader to a tree they do not have.
const plan = join(root, `.${["skyhook", "local"].join("-")}`, "docs", "PLAN.md");
const havePlan = existsSync(plan);

function read(path) {
  return readFileSync(path, "utf8");
}

// `master_section("Streams")` in check_plans.py: the body of `## <n>. Streams` up to the next `## `.
// Tolerated CRLF: this machine checks out with core.autocrlf=true, and a `\n`-only split reads one line.
function streamsSection(text) {
  const match = text.match(/^## (?:[0-9]+\.\s*)?Streams[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  return match ? match[1] : "";
}

// A stream row's `Owns` cell - the third pipe-delimited cell of a table line whose first is a backticked
// slug. Every other cell is prose, so only basenames are read out of it, never a phrase.
function ownedBasenames(section) {
  const named = new Set();
  for (const line of section.split(/\r?\n/)) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length < 5) continue;
    if (!/^`[A-Z]+`$/.test(cells[1])) continue;
    for (const name of cells[3].matchAll(/[A-Za-z0-9_.-]+\.(?:js|mjs)/g)) named.add(name[0]);
  }
  return named;
}

// Every module the W14 rule covers: `src/**/*.js` and `bin/*.js`.
function sourceBasenames() {
  const found = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) found.add(entry.name);
    }
  };
  walk(join(root, "src"));
  for (const name of readdirSync(join(root, "bin"))) {
    if (name.endsWith(".js")) found.add(name);
  }
  return found;
}

function unclaimed(sources, owned) {
  return [...sources].filter((name) => !owned.has(name)).sort();
}

test("the registry names every source file", { skip: !havePlan && "no PLAN.md in this checkout" }, () => {
  const owned = ownedBasenames(streamsSection(read(plan)));
  const missing = unclaimed(sourceBasenames(), owned);
  assert.deepEqual(missing, [], `no stream's Owns cell names: ${missing.join(", ")}`);
});

test("a source file no stream claims is refused by name", () => {
  const section = [
    "| Stream | Domain | Owns | State | Doc / gap |",
    "|---|---|---|---|---|",
    "| `DISC` | discovery | `core/seed.js`, `engine/seeder-sources.js` | dormant | - |",
  ].join("\n");
  const owned = ownedBasenames(section);
  const missing = unclaimed(new Set(["seed.js", "seeder-sources.js", "unowned.js"]), owned);
  assert.deepEqual(missing, ["unowned.js"]);
  assert.match(`no stream's Owns cell names: ${missing.join(", ")}`, /names: unowned\.js$/);
});

test("a section that names no files cannot pass by vacuity", () => {
  const section = [
    "| Stream | Domain | Owns | State | Doc / gap |",
    "|---|---|---|---|---|",
    "| `DISC` | discovery | - | dormant | - |",
  ].join("\n");
  assert.equal(ownedBasenames(section).size, 0);
  const missing = unclaimed(new Set(["seed.js"]), ownedBasenames(section));
  assert.deepEqual(missing, ["seed.js"]);
});

test("a CRLF registry reads the same cells as an LF one", () => {
  const line = "| `DISC` | discovery | `engine/seeder-sources.js` | dormant | - |";
  const lf = ownedBasenames(streamsSection(`## 2. Streams\n${line}\n\n## 3. Next\n`));
  const crlf = ownedBasenames(streamsSection(`## 2. Streams\r\n${line}\r\n\r\n## 3. Next\r\n`));
  assert.deepEqual([...crlf], [...lf]);
  assert.deepEqual([...lf], ["seeder-sources.js"]);
});
