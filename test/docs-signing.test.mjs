// The signing docs have to describe one closed state: the SignPath Foundation applications
// were rejected on 2026-12-22, Windows releases are unsigned, and no certificate or signing
// job is used. Pending or deferred wording makes a reader wait for a decision that is over.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SIGNING_DOCS = ["CODE_SIGNING.md", "README.md", join("docs", "deployment.md"), join("docs", "desktop.md")];
const STALE = /not applied for|application is deferred|pending as of|Free code signing provided by SignPath\.io/i;

function read(file) {
  return readFileSync(join(root, file), "utf8");
}

test("docs: signing pages state the rejected application and unsigned releases", () => {
  for (const file of SIGNING_DOCS) {
    const text = read(file);
    assert.match(text, /2026-12-22/, `${file} names the ruling date`);
    assert.match(text, /rejected|declined/i, `${file} records the rejection`);
    assert.match(text, /unsigned/i, `${file} says Windows releases are unsigned`);
    assert.doesNotMatch(text, STALE, `${file} carries no pending or deferred wording`);
  }
});

test("docs: CODE_SIGNING.md rules out a SignPath certificate and signing job", () => {
  const text = read("CODE_SIGNING.md");
  assert.match(text, /no SignPath\s+certificate or signing job will be used/i);
  assert.match(text, /no Authenticode/i);
});
