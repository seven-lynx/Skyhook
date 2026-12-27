/**
 * roam-profile.test.mjs - the tracked half of the Roam profile.
 *
 * `.skyhook/roam/` is gitignored, so a fresh clone rebuilds it from three tracked things: the
 * template in `config/examples/`, the doc, and the runner. This file is what keeps those three
 * honest. It proves the template parses and every key it sets is a real config key that resolves
 * inside the profile, that the profile carries no credential, that `.skyhook/` cannot be
 * committed, and that the doc and the runner name the same paths the template does.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { loadConfig } from "../src/config.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const templateFile = join(root, "config", "examples", "roam.config.example.json");
const docFile = join(root, "docs", "roam-profile.md");
const runnerFile = join(root, "scripts", "run-roam-feed.mjs");

const read = (file) => readFileSync(file, "utf8");

// Loaded against the repo root: every relative path in the template resolves the way a real run
// from the checkout resolves it, and `loadConfig` writes nothing.
const cfg = loadConfig({ file: templateFile, cwd: root, reload: true });

test("the profile template parses and sets no key the config does not have", () => {
  const template = JSON.parse(read(templateFile));
  assert.deepEqual(
    Object.keys(template).sort(),
    [
      "categoriesFile", "dataDir", "descriptionsFile", "logDir", "manifestFile", "name",
      "pipeline", "seedersDir", "settingsFile", "stagedDir", "stateDb", "storage", "tagging", "userAgent",
    ],
    "the template's top-level keys are the ones this test knows how to check",
  );
  assert.deepEqual(Object.keys(template.pipeline).sort(), ["knownUrlsDb", "offlineDb"]);
  assert.deepEqual(Object.keys(template.storage).sort(), ["provider", "schemaFile"]);
});

test("every path the template sets lands inside .skyhook/roam", () => {
  const inside = (value, label) => {
    assert.ok(
      String(value).toLowerCase().startsWith(join(root, ".skyhook", "roam").toLowerCase()),
      `${label} must live under .skyhook/roam, not ${value}`,
    );
  };
  for (const key of [
    "dataDir", "seedersDir", "stagedDir", "logDir", "stateDb", "settingsFile",
    "manifestFile", "descriptionsFile", "categoriesFile",
  ]) {
    inside(cfg[key], key);
  }
  inside(cfg.storage.schemaFile, "storage.schemaFile");
  inside(cfg.tagging.promptFile, "tagging.promptFile");
  inside(cfg.tagging.vocabFile, "tagging.vocabFile");
  inside(cfg.pipeline.offlineDb, "pipeline.offlineDb");
  inside(cfg.pipeline.knownUrlsDb, "pipeline.knownUrlsDb");
  assert.equal(cfg.storage.provider, "supabase");
});

test("the profile carries no credential", () => {
  const raw = read(templateFile);
  assert.equal(cfg.storage.serviceRoleKey, null, "no service-role key in the profile");
  assert.ok(!("serviceRoleKey" in JSON.parse(raw).storage), "the template does not name the key at all");
  assert.ok(!/sb_secret|SUPABASE_SERVICE_ROLE_KEY\s*[:=]\s*["']?[A-Za-z0-9]/.test(raw), "no key value");
  assert.ok(!/eyJ[A-Za-z0-9_-]{10,}/.test(raw), "no JWT in the template");
});

test(".skyhook/ is gitignored, so the profile cannot be committed", () => {
  const ignored = read(join(root, ".gitignore")).split(/\r?\n/).map((l) => l.trim());
  assert.ok(ignored.includes(".skyhook/"), ".gitignore lists .skyhook/");
});

test("the runner sets SKYHOOK_CONFIG and reads the env file by name, never a value", () => {
  const tmp = join(root, `.tmp-roam-runner-${process.pid}`);
  mkdirSync(tmp, { recursive: true });
  const envFile = join(tmp, ".env");
  writeFileSync(envFile, "SUPABASE_URL=https://example.supabase.co\nSUPABASE_SERVICE_ROLE_KEY=example-value-only\n");
  const run = (args) => spawnSync(process.execPath, [runnerFile, ...args], {
    cwd: tmp,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ROAM_ENV_FILE: envFile, SKYHOOK_CONFIG: "" },
  });

  try {
    const printed = run(["--print"]);
    assert.equal(printed.status, 0, printed.stderr);
    assert.match(printed.stdout, /config\s+.*\.skyhook[\\/]roam[\\/]profile\.json/);
    assert.match(printed.stdout, /SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY/);
    assert.match(printed.stdout, /child\s+SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SKYHOOK_CONFIG/, "only the credentials cross into the child");
    assert.ok(!printed.stdout.includes("example-value-only"), "the value is never printed");

    const noConfig = run(["storage", "test"]);
    assert.equal(noConfig.status, 1, "a missing profile config is refused");
    assert.match(noConfig.stderr, /no config at/);

    const noEnv = spawnSync(process.execPath, [runnerFile, "storage", "test"], {
      cwd: tmp, encoding: "utf8", timeout: 30_000,
      env: { ...process.env, ROAM_ENV_FILE: join(tmp, "absent.env"), SKYHOOK_CONFIG: templateFile },
    });
    assert.equal(noEnv.status, 1, "a missing env file is refused");
    assert.match(noEnv.stderr, /SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY/);

    // The spawn path itself: a real verb, the child's own output, the exit code it returned.
    writeFileSync(join(tmp, "profile.json"), JSON.stringify({ name: "t" }) + "\n");
    const child = spawnSync(process.execPath, [runnerFile, "list"], {
      cwd: tmp, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, ROAM_ENV_FILE: envFile, SKYHOOK_CONFIG: join(tmp, "profile.json") },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /Seeders: \d+ shown/, "the child ran bin/skyhook.js and its output reached us");
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the guide ships and names what the example sets", () => {
  assert.ok(existsSync(docFile), "docs/roam-profile.md ships");
  const doc = read(docFile);
  for (const fragment of [".skyhook/roam", "SKYHOOK_CONFIG", "config/examples/roam.config.example.json"]) {
    assert.ok(doc.includes(fragment), `the doc names ${fragment}`);
  }
});
