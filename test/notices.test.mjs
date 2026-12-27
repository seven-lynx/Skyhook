/**
 * notices.test.mjs - THIRD_PARTY_NOTICES.md stays the lockfile's answer.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkNotices,
  collectNotices,
  licenseOf,
  OUT,
  packageName,
  renderNotices,
} from "../scripts/notices.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, `.tmp-notices-${process.pid}`);
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const FIXTURE = {
  lockfileVersion: 3,
  packages: {
    "": { name: "fixture", version: "1.0.0", license: "MIT" },
    "node_modules/b": { version: "2.0.0", license: "MIT" },
    "node_modules/a": { version: "1.0.0", license: "Apache-2.0" },
    "node_modules/@s/c": { version: "3.0.0", license: "MIT" },
    "node_modules/a/node_modules/d": { version: "0.5.0", license: "ISC" },
    "node_modules/e": { version: "1.2.3" },
    "node_modules/linked": { link: true, resolved: "../linked" },
  },
};

function fixture(name, lock, notices) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock), "utf8");
  if (notices !== null) writeFileSync(join(dir, OUT), notices, "utf8");
  return dir;
}

test("notices: the committed file matches package-lock.json", () => {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  // Compare content, not line endings: a Windows checkout with core.autocrlf hands the file back
  // as CRLF while the renderer emits LF, and that is the checkout, not a stale notices file.
  const have = readFileSync(join(root, OUT), "utf8").split("\r\n").join("\n");
  assert.equal(have, renderNotices(lock));
  assert.deepEqual(checkNotices(root), { ok: true, reason: `${OUT} matches package-lock.json` });
});

test("notices: packages group under their declared license, sorted", () => {
  const groups = collectNotices(FIXTURE);
  assert.deepEqual([...groups.keys()].sort(), ["Apache-2.0", "ISC", "MIT", "No license declared"]);
  assert.deepEqual(groups.get("MIT"), [
    { name: "@s/c", version: "3.0.0" },
    { name: "b", version: "2.0.0" },
  ]);
  assert.equal(packageName("node_modules/a/node_modules/d"), "d");
  assert.equal(packageName("node_modules/@s/c"), "@s/c");
});

test("notices: an array license is joined and a missing license is named", () => {
  assert.equal(licenseOf({ license: ["MIT", "Apache2"] }), "MIT OR Apache2");
  assert.equal(licenseOf({}), "No license declared");
  const text = renderNotices(FIXTURE);
  assert.ok(text.indexOf("## Apache-2.0") < text.indexOf("## ISC"));
  assert.ok(text.indexOf("## ISC") < text.indexOf("## MIT"));
  assert.ok(text.indexOf("## MIT") < text.indexOf("## No license declared"));
  assert.match(text, /^## MIT \(2\)$/m);
  assert.match(text, /^## No license declared \(1\)$/m);
  assert.match(text, /^- `e` 1\.2\.3$/m);
  assert.match(text, /^5 package\(s\) in 4 license group\(s\)\.$/m);
  assert.ok(!text.includes("linked"), "a link entry is not a package");
});

test("notices: check is red when the file is stale or missing, green when fresh", () => {
  const fresh = renderNotices(FIXTURE);
  const stale = fixture("stale", FIXTURE, "# old notices\n");
  assert.deepEqual(checkNotices(stale), { ok: false, reason: `${OUT} is stale against package-lock.json` });
  const missing = fixture("missing", FIXTURE, null);
  assert.deepEqual(checkNotices(missing), { ok: false, reason: `${OUT} is missing` });
  const good = fixture("good", FIXTURE, fresh);
  assert.equal(checkNotices(good).ok, true);
});

test("notices: --check exits 0 on the committed file", () => {
  const run = spawnSync(process.execPath, [join(root, "scripts", "notices.mjs"), "--check"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`${OUT} matches package-lock.json`));
});
