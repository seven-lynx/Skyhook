#!/usr/bin/env node
/**
 * run-roam-feed.mjs - run any skyhook verb against the Roam profile.
 *
 * `.skyhook/roam/` is gitignored, and the credential it needs lives in the target project's own
 * `.env`. This is the one command that puts the two together: it sets `SKYHOOK_CONFIG` to the
 * profile, reads the env file into the child's environment, and then runs `bin/skyhook.js`.
 *
 * Nothing here prints a value. `--print` names the files and the variables they supply, because
 * the report of a run is evidence and a credential in a log is a leak.
 *
 *   node scripts/run-roam-feed.mjs storage test
 *   node scripts/run-roam-feed.mjs --print
 *   node scripts/run-roam-feed.mjs --env-file ../Roam/.env pull
 *
 *   ROAM_ENV_FILE   the env file to read (default ../Roam/.env)
 *   SKYHOOK_CONFIG  the profile config to run (default .skyhook/roam/profile.json)
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ENV = join(root, "..", "Roam", ".env");
const DEFAULT_CONFIG = ".skyhook/roam/profile.json";
/** The two the storage adapter reads. Named here so a missing env file can say what it wanted. */
const REQUIRED = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  if (i === -1) return fallback;
  const value = argv[i + 1];
  if (!value) throw new Error(`${name} needs a value`);
  argv.splice(i, 2);
  return value;
};

const print = argv.includes("--print");
if (print) argv.splice(argv.indexOf("--print"), 1);

const abs = (p) => (isAbsolute(p) ? p : resolve(process.cwd(), p));
const envFile = abs(flag("--env-file", process.env.ROAM_ENV_FILE || DEFAULT_ENV));
const configFile = abs(flag("--config", process.env.SKYHOOK_CONFIG || DEFAULT_CONFIG));

/** Parse an env file the way dotenv does: `KEY=value`, optional quotes, no expansion. */
function readEnvFile(file) {
  const out = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const envExists = existsSync(envFile);
const configExists = existsSync(configFile);
const env = envExists ? readEnvFile(envFile) : {};
const supplied = REQUIRED.filter((k) => env[k] || process.env[k]);

if (print) {
  console.log("Roam feed profile");
  console.log(`  config   ${configFile}${configExists ? "" : "  (missing)"}`);
  console.log(`  env      ${envFile}${envExists ? "" : "  (missing)"}`);
  console.log(`  vars     ${REQUIRED.join(", ")}  ->  ${supplied.length ? supplied.join(", ") : "none set"}`);
  console.log(`  child    ${[...REQUIRED, "SKYHOOK_CONFIG"].join(", ")}  (only these leave this file)`);
  console.log(`  command  node bin/skyhook.js ${argv.join(" ") || "<verb>"}`);
  process.exit(0);
}

if (!configExists) {
  console.error(`roam profile: no config at ${configFile}`);
  console.error("  create it: mkdir .skyhook/roam && cp config/examples/roam.config.example.json .skyhook/roam/profile.json");
  process.exit(1);
}
if (!envExists) {
  console.error(`roam profile: no env file at ${envFile}`);
  console.error(`  it must supply: ${REQUIRED.join(", ")}`);
  console.error("  or name another: --env-file <path> / ROAM_ENV_FILE");
  process.exit(1);
}
const missing = REQUIRED.filter((k) => !env[k] && !process.env[k]);
if (missing.length) {
  console.error(`roam profile: ${envFile} does not supply ${missing.join(", ")}`);
  process.exit(1);
}

// Only the two credentials cross into the child. A project's `.env` is a file about that project,
// and copying it wholesale into another program's environment hands over every key it holds - a
// database password, an API token for a different service - for no reason this runner can name.
const childEnv = { ...process.env, SKYHOOK_CONFIG: configFile };
for (const key of REQUIRED) if (env[key]) childEnv[key] = env[key];
if (!argv.length) {
  console.error("roam profile: no verb given (try: storage test, run <seeder>, pull, tag, upload --dry-run)");
  process.exit(1);
}

const res = spawnSync(process.execPath, [join(root, "bin", "skyhook.js"), ...argv], {
  cwd: process.cwd(),
  stdio: "inherit",
  env: childEnv,
});
process.exit(res.status ?? 1);
