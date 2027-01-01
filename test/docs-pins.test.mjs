// Every documented way to install Skyhook as a dependency names a tag, and a tag is what a release
// publishes. Nothing compared those pins to the manifest until #93: v0.6.0 shipped with three of them
// reading v0.5.1, v0.5.1 and v0.3.7, so a reader who followed the README installed 0.5.1 while the
// README's Status paragraph, the tag and the installer all said 0.6.0.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = join(root, "package.json");

// The docs that show a consumer how to depend on Skyhook. deployment.md carries two: the snippet in
// "Releasing to a consumer" and the fresh-machine proof that follows it.
const PINNING_DOCS = ["README.md", join("docs", "quickstart.md"), join("docs", "deployment.md")];

function manifestVersion() {
  return JSON.parse(readFileSync(manifest, "utf8")).version;
}

// `seven-lynx/skyhook#vX.Y.Z` and nothing else: a branch, a bare tag and a semver range all read as
// no pin here, which is what unpinnedDocs() is for.
function pins(source) {
  return [...source.matchAll(/seven-lynx\/skyhook#(v\d+\.\d+\.\d+)/g)].map((match) => ({
    tag: match[1],
    line: source.slice(0, match.index).split("\n").length,
  }));
}

function stalePins(sources, version) {
  const want = `v${version}`;
  const stale = [];
  for (const { file, text } of sources) {
    for (const { tag, line } of pins(text)) {
      if (tag !== want) stale.push(`${file}:${line} pins ${tag}, the manifest says ${want}`);
    }
  }
  return stale;
}

function unpinnedDocs(sources) {
  return sources.filter(({ text }) => pins(text).length === 0).map(({ file }) => file);
}

test("docs: every install pin names the version in package.json", () => {
  const version = manifestVersion();
  const sources = PINNING_DOCS.map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }));
  assert.deepEqual(stalePins(sources, version), [], `the install pins in ${PINNING_DOCS.join(", ")} name v${version}`);
});

test("docs: every doc that shows an install still shows one", () => {
  const sources = PINNING_DOCS.map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }));
  assert.deepEqual(unpinnedDocs(sources), [], "each of the three docs still carries a pinned install line");
});

test("docs: the pin rule refuses a doc a bump left behind", () => {
  const stale = stalePins([{ file: "README.md", text: "add `github:seven-lynx/skyhook#v0.5.1` as a dependency" }], "0.6.0");
  assert.deepEqual(stale, ["README.md:1 pins v0.5.1, the manifest says v0.6.0"]);
  assert.deepEqual(stalePins([{ file: "README.md", text: "github:seven-lynx/skyhook#v0.6.0" }], "0.6.0"), [], "the current pin passes");
});

test("docs: the pin rule refuses a snippet that stopped naming a tag", () => {
  const source = { file: "docs/quickstart.md", text: "npm install github:seven-lynx/skyhook" };
  assert.deepEqual(stalePins([source], "0.6.0"), [], "a bare install names no version to compare");
  assert.deepEqual(unpinnedDocs([source]), ["docs/quickstart.md"]);
});

function helpCommands() {
  const run = spawnSync(process.execPath, [join(root, "bin", "skyhook.js"), "help"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  return [...run.stdout.matchAll(/^\s{2}([a-z][a-z-]*)\s{2,}\S/gm)].map((match) => match[1]);
}

function userGuideCommandCells(guide) {
  const body = guide.replace(/\r\n/g, "\n");
  const start = body.indexOf("## 5. Command reference");
  const end = body.indexOf("\n## ", start + 1);
  if (start === -1 || end === -1) return null;
  const names = new Set();
  for (const line of body.slice(start, end).split("\n")) {
    if (!line.startsWith("| ")) continue;
    const cell = line.split("|")[1] ?? "";
    for (const name of cell.split("/")) {
      const trimmed = name.trim();
      if (trimmed !== "") names.add(trimmed);
    }
  }
  return names;
}

function commandsMissingFrom(guide, commands) {
  const cells = userGuideCommandCells(guide);
  if (cells === null) return [...commands];
  return commands.filter((name) => !cells.has(name));
}

test("docs: the user guide command table names every CLI command", () => {
  const commands = helpCommands();
  assert.ok(commands.length > 20, "help printed its command table");
  const guide = readFileSync(join(root, "docs", "user-guide.md"), "utf8");
  assert.deepEqual(commandsMissingFrom(guide, commands), [], "every command `skyhook help` lists has a user-guide row");
});

test("docs: the command coverage check refuses a missing row", () => {
  const guide = "## 5. Command reference\n\n| Command | Syntax |\n|---|---|\n| list | `list` |\n\n## 6. Next\n";
  assert.deepEqual(commandsMissingFrom(guide, ["list", "search"]), ["search"]);
});

// npm 12 runs no install script a project does not name in `allowScripts`, so a bare `npm ci` leaves
// better-sqlite3 without its native binding and every test that opens a database dies with "Could not locate
// the bindings file". CI never showed it: its npm is 11, which runs the scripts unasked. The packages named
// here are the ones whose install step builds something a clean tree needs.
test("package.json allows the install scripts a clean tree needs", () => {
  const allow = JSON.parse(readFileSync(manifest, "utf8")).allowScripts || {};
  for (const name of ["better-sqlite3", "sharp"]) {
    assert.equal(allow[name], true, `package.json allowScripts names ${name}`);
  }
});
