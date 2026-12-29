#!/usr/bin/env node
/**
 * skyhook.js — Skyhook Control Center (CLI).
 *
 * One entry point for ALL seeding management: browse the 606 seeders, see what
 * is due, run seeders, edit the schedule, inspect history, and regenerate the
 * systemd timer. Runs identically on the Raspberry Pi and the PC.
 *
 *   skyhook --help          # list all commands
 *   skyhook help <command>  # help for one command
 *   skyhook list            # full schedule + last-run + result
 *   skyhook run nyt guardian
 *   skyhook run-due --force
 *   skyhook schedule nyt daily --is-news --max-age-days 180
 */
import {
  buildIndex, openState, getState, listRuns, isDue, runPool, dueSeeders,
  editManifest, enableSeeder, disableSeeder, resolveSeeder, emitTimer, writeTimer,
  CADENCES, CADENCE_MS, scriptsDir,
} from "../src/engine/seeder-engine.js";
import { nodeId, getConfig } from "../src/config.js";
import { routeSeeders, peerFor, runRemote, getPeers, pullStaged } from "../src/core/remote.js";
import { settingsView, saveSettings, getActiveTaggingProvider } from "../src/core/settings.js";
import { statsFromStaged } from "../src/core/analytics.js";
import { listCache, pruneStaged, clearDiscovery, clearStaged } from "../src/core/data.js";
import { mergeRemoteRows, pushStagedToStorage } from "../src/core/sync.js";
import { spawnSync } from "child_process";
import { join, resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { existsSync, mkdirSync, writeFileSync, copyFileSync, readFileSync } from "fs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const COMMANDS = [
  ["list",       "Show all seeders with schedule, last run, result, and next run"],
  ["status",     "Alias for list"],
  ["due",        "List seeders that are due to run now"],
  ["run",        "Run one or more specific seeders now"],
  ["run-due",    "Run every seeder that is due (the scheduled/systemd action)"],
  ["schedule",   "View or change a seeder's cadence / tier / max age"],
  ["enable",     "Add a seeder to the schedule (opt it in)"],
  ["disable",    "Remove a seeder from the schedule (make it manual)"],
  ["history",    "Show a seeder's recent run history"],
  ["validate",   "Validate seeder category/subcategory wiring (needs Supabase)"],
  ["emit-timer", "Regenerate the systemd timer from the fastest enabled cadence"],
  ["stats",      "Analytics: total URLs + per-seeder/category/subcategory percentages"],
  ["cache",      "Inspect / prune staged results and discovery cache (delete URLs)"],
  ["backup",     "Copy the local SQLite DBs and state into .skyhook/backups (--keep N, --dry-run)"],
  ["sync",       "Merge staged results with a peer (Pi ⇄ PC) with URL dedup"],
  ["push",       "Push the merged staged set into the configured storage"],
  ["tag",        "Offline LLM tag worker (resumes; --mode retag-add|retag-replace, --retry-failed, --requeue-untagged, --eject)"],
  ["pull",       "Pull untagged (--force all, --index-only just the dedup index, --skip-index no index rescan) URLs from storage"],
  ["upload",     "Upload staged URLs + local tags/attributes/quality to storage"],
  ["promote",    "Approve held-back rows the target carries as approved=false (--dry-run, --max N); updates that column only"],
  ["cull",       "Retire low-quality URLs: plan (read-only), apply (soft), restore, purge"],
  ["reverify",   "Re-check URL liveness with HEAD then a ranged GET (read-only, no writes)"],
  ["refetch",    "Fetch each page's text again and re-tag it, writing only a checkpoint and a report (read-only)"],
  ["import-staged", "Import staged seeder JSONL into the offline DB (no Supabase round-trip)"],
  ["search",     "Full-text search the offline DB (FTS5 BM25; --rebuild, --limit N, --json)"],
  ["settings",   "View or toggle node settings (allowRemote, peers)"],
  ["storage",    "Show the storage target and probe it (storage test: mapping vs the live table)"],
  ["init",       "Scaffold a new Skyhook setup (config, config/, seeders/, .skyhook/)"],
  ["connect",    "Wire a database: provider, credential, table and column mapping (wizard)"],
  ["tui",        "Interactive menu (terminal control center)"],
  ["serve",      "Start the HTTP JSON API (for the GUI / remote control)"],
  ["app",        "Open the GUI in a chromeless app window (browser app mode)"],
  ["help",       "Show help (help <cmd> for one command)"],
];

function usage() {
  const w = Math.max(...COMMANDS.map((c) => c[0].length));
  let out = "Skyhook Control Center\n\nUsage: skyhook <command> [options]\n\nCommands:\n";
  for (const [name, desc] of COMMANDS) out += `  ${name.padEnd(w)}  ${desc}\n`;
  out += `\nGlobal: --help  Show this help\n`;
  out += `Cadence values: ${CADENCES.join(" | ")}\n`;
  console.log(out);
}

function helpFor(cmd) {
  const entry = COMMANDS.find((c) => c[0] === cmd);
  if (!entry) { console.error(`Unknown command: ${cmd}`); usage(); process.exit(2); }
  const [name, desc] = entry;
  console.log(`${name} — ${desc}\n`);
  const details = {
    list:      "list [--filter <substr>] [--tier news|evergreen] [--due] [--errors] [--scheduled] [--manual] [--limit N]",
    status:    "Same as list.",
    due:       "due [--tier news|evergreen]",
    run:       "run <source|script|substring> [...] [--parallel N] [--with-headless] [--aggressive] [--force-headless] [--no-cache]",
    "run-due": "run-due [--tier news|evergreen] [--source X] [--force] [--parallel N] [--with-headless] [--aggressive] [--force-headless] [--no-cache] [--dry-run]",
    schedule:  "schedule <query> <cadence> [--is-news] [--max-age-days N]  |  schedule <query>  (view)",
    enable:    "enable <query> [--cadence weekly]",
    disable:   "disable <query>",
    history:   "history <query> [--limit N]",
    validate:  "validate [--json] [--verbose]",
    "emit-timer": "emit-timer [--dry-run]",
    stats:      "stats [--source <slug>]",
    cache:      "cache                          (list staged + discovery cache)  |  cache prune [--source X] [--category Y] [--subcategory Z] [--before DATE] [--after DATE] [--url U] [--hard]  |  cache clear <source> [--discovery] [--hard]",
    backup:     "backup [--keep N] [--dir PATH] [--include-staged] [--dry-run]  (SQLite online backup into .skyhook/backups)",
    sync:       "sync pull <peer-id>            (merge a peer's staged results locally)  |  sync peers (list peers)",
    push:       "push [--dry-run] [--source X] [--limit N]",
  promote:    "promote [--dry-run] [--max N]  (re-decide `approved` for held rows; that column only)",
  cull:       "cull plan [--rules FILE] [--out FILE]  |  cull apply [--plan FILE] [--allow-large]  |  cull restore [--journal FILE]  |  cull purge [--soak-days N] [--confirm N]",
  reverify:   "reverify [--tier-a] [--flag broken|parked|spam|score] [--source S] [--from FILE] [--sample N] [--seed N] [--all] [--concurrency N] [--per-host N] [--gap MS] [--retry N] [--timeout MS] [--user-agent UA] [--out FILE] [--json]",
  refetch:    "refetch [--tier-a] [--flag broken|parked|spam|score] [--source S] [--from FILE] [--only-status skipped|refused|failed] [--sample N] [--seed N] [--all] [--concurrency N] [--per-host N] [--gap MS] [--retry N] [--backoff-after N] [--timeout MS] [--max-bytes N] [--max-chars N] [--provider ID] [--model NAME] [--prompt FILE] [--checkpoint FILE] [--out FILE] [--allow-remote] [--json]",
    tag:        "tag [--task KEY] [--model NAME] [--provider NAME] [--mode tag|retag-add|retag-replace] [--retry-failed] [--requeue-untagged] [--reask-no-tags] [--batch-size N] [--max N] [--min-tags N] [--tier N] [--model-source X] [--eject]",
    settings:   "settings                       (view)  |  settings allow-remote on|off",
    storage:    "storage                        (view)  |  storage test [--table T]",
    search:     "search <query> [--limit N] [--rebuild] [--json]",
    init:       "init [--provider stage|sqlite|supabase|postgres] [--yes]",
    connect:    "connect [--provider supabase|postgres|sqlite|stage] [--url U] [--table T] [--columns a,b] [--schema PATH] [--db FILE] [--extra k=v,...] [--no-extra] [--conflict-key COL] [--dry-run] [--force] [--yes]",
    tui: "tui",
    serve:     "serve [--port N] [--host ADDR]  (default 127.0.0.1:4173)",
    app:       "app [--port N]  (default: a free port on 127.0.0.1)",
    help:      "help [<command>]",
  };
  console.log(`Usage: skyhook ${details[name] ?? name}`);
  console.log(`\nRun 'skyhook help <command>' for more.`);
}

// ── arg helpers ─────────────────────────────────────────────────────────────
function has(a, f) { return a.includes(f); }
function val(a, f, dflt) {
  const eq = a.find((x) => x.startsWith(f + "="));
  if (eq) return eq.slice(f.length + 1);
  const i = a.indexOf(f);
  if (i === -1) return dflt;
  const v = a[i + 1];
  return v && !v.startsWith("--") ? v : dflt;
}

function fmtAgo(iso) {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 0) return "just now";
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m ago";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function fmtDur(ms) {
  if (ms == null) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtResult(json) {
  if (!json) return "";
  try {
    const r = JSON.parse(json);
    return `+${r.staged ?? 0} -${r.dead ?? 0} skip${r.skipped ?? 0}`;
  } catch { return ""; }
}

function fmtNext(iso) {
  if (!iso) return "—";
  return fmtAgo(iso).replace(" ago", " from now").replace("never", "—");
}

const tierOf = (s) => (s.isNews ? "news" : "evergreen");
const catOf = (s) => (s.subcategoryLabel ? `${s.subcategoryLabel}` : (s.categoryLabel ?? "—"));

function fmtIn(iso) {
  if (!iso) return "—";
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "now";
  if (ms < 3600e3) return `in ${Math.round(ms / 60000)}m`;
  if (ms < 24 * 3600e3) return `in ${Math.round(ms / 3600e3)}h`;
  return `in ${Math.round(ms / (24 * 3600e3))}d`;
}

// ── list / status ───────────────────────────────────────────────────────────
function cmdList(a) {
  const idx = buildIndex();
  const db = openState();
  const filter = val(a, "--filter", null);
  const tier = val(a, "--tier", null);
  const onlyDue = has(a, "--due");
  const onlyErrors = has(a, "--errors");
  const onlyScheduled = has(a, "--scheduled");
  const onlyManual = has(a, "--manual");
  const limit = parseInt(val(a, "--limit", "0"), 10) || 0;

  let rows = idx;
  if (filter) {
    const f = filter.toLowerCase();
    rows = rows.filter((s) =>
      s.source.toLowerCase().includes(f) ||
      s.script.includes(f) ||
      (s.displayName || "").toLowerCase().includes(f) ||
      (s.category || "").toLowerCase().includes(f));
  }
  if (tier === "news") rows = rows.filter((s) => s.isNews);
  if (tier === "evergreen") rows = rows.filter((s) => !s.isNews);
  if (onlyScheduled) rows = rows.filter((s) => s.scheduled);
  if (onlyManual) rows = rows.filter((s) => !s.scheduled);

  let enriched = rows.map((s) => {
    const st = getState(db, s.source);
    return { s, st, due: isDue(s, st) };
  });
  if (onlyDue) enriched = enriched.filter((r) => r.due);
  if (onlyErrors) enriched = enriched.filter((r) => r.st && r.st.last_status && r.st.last_status !== "ok");
  if (limit) enriched = enriched.slice(0, limit);

  const nErr = enriched.filter((r) => r.st && r.st.last_status && r.st.last_status !== "ok").length;
  console.log(`\nSeeders: ${enriched.length} shown  ·  total ${idx.length}  ·  scheduled ${idx.filter((s) => s.scheduled).length}  ·  due ${enriched.filter((r) => r.due).length}  ·  errors ${nErr}${filter ? `  ·  filter "${filter}"` : ""}\n`);

  const cols = { source: "SOURCE", cadence: "CADENCE", tier: "TIER", cat: "CATEGORY", last: "LAST RUN", res: "RESULT", next: "NEXT" };
  const data = enriched.map((r) => ({
    source: r.s.source,
    cadence: r.s.cadence,
    tier: tierOf(r.s),
    cat: catOf(r.s),
    last: r.st?.last_run_at ? `${fmtAgo(r.st.last_run_at)}${r.st.last_status && r.st.last_status !== "ok" ? " ❌" : ""}` : "never",
    res: r.st ? fmtResult(r.st.last_result) : "",
    next: r.s.cadence === "manual" ? "manual" : (r.st?.next_run_at ? fmtIn(r.st.next_run_at) : "now"),
  }));
  const w = (key, min) => Math.max(min, cols[key].length, ...data.map((d) => d[key].length));
  const W = {
    source: w("source", 10), cadence: w("cadence", 8), tier: w("tier", 9),
    cat: Math.min(w("cat", 10), 32), last: w("last", 10), res: w("res", 10), next: w("next", 8),
  };
  const hdr = `${cols.source.padEnd(W.source)} ${cols.cadence.padEnd(W.cadence)} ${cols.tier.padEnd(W.tier)} ${cols.cat.padEnd(W.cat)} ${cols.last.padEnd(W.last)} ${cols.res.padEnd(W.res)} ${cols.next.padEnd(W.next)}`;
  console.log(hdr);
  console.log("─".repeat(hdr.length));
  for (const d of data) {
    const cat = d.cat.length > W.cat ? d.cat.slice(0, W.cat - 1) + "…" : d.cat;
    console.log(`${d.source.padEnd(W.source)} ${d.cadence.padEnd(W.cadence)} ${d.tier.padEnd(W.tier)} ${cat.padEnd(W.cat)} ${d.last.padEnd(W.last)} ${d.res.padEnd(W.res)} ${d.next.padEnd(W.next)}`);
  }
  db.close();
}

// ── due ─────────────────────────────────────────────────────────────────────
function cmdDue(a) {
  const tier = val(a, "--tier", "all");
  const { due, db } = dueSeeders({ tier });
  const w = Math.max(6, ...due.map((s) => s.source.length));
  console.log(`\nDue now (tier=${tier}): ${due.length}\n`);
  for (const s of due) {
    const st = getState(db, s.source);
    console.log(`  ${s.source.padEnd(w)}  ${s.cadence.padEnd(8)} ${tierOf(s).padEnd(9)} last: ${st?.last_run_at ? fmtAgo(st.last_run_at) : "never"}`);
  }
  if (!due.length) console.log("  (none — everything is within its cadence window)");
  console.log("");
  db.close();
}

// ── run ─────────────────────────────────────────────────────────────────────
function pickSeeders(queries, idx) {
  const selected = [];
  for (const q of queries) {
    const s = resolveSeeder(q, idx);
    if (!s) { console.error(`✗ No unique match for "${q}"`); return null; }
    selected.push(s);
  }
  return selected;
}

function printRunSummary(results) {
  const failed = results.filter((r) => r.status !== "ok");
  console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`🏁 Done. ${results.length - failed.length} ok, ${failed.length} failed.`);
  for (const r of results) {
    const res = r.result ? ` +${r.result.staged} -${r.result.dead}` : "";
    console.log(`  ${r.status === "ok" ? "✓" : "✗"} ${r.seeder.source.padEnd(22)} ${r.status}${res} (${fmtDur(r.durationMs)})`);
  }
  if (failed.length) for (const f of failed) console.log(`    ↳ ${f.error ?? ""}`);
  console.log("");
}

async function cmdRun(a) {
  const queries = a.filter((x) => !x.startsWith("--"));
  const parallel = Math.max(1, parseInt(val(a, "--parallel", "2"), 10) || 2);
  const withHeadless = has(a, "--with-headless");
  const aggressive = has(a, "--aggressive");
  const forceHeadless = has(a, "--force-headless");
  const noCache = has(a, "--no-cache");
  if (!queries.length) { console.error("No seeders specified.\nUsage: skyhook run <query> [...] [--parallel N]"); process.exitCode = 1; return; }
  const idx = buildIndex();
  const selected = pickSeeders(queries, idx);
  if (!selected) { process.exitCode = 1; return; }
  console.log(`\n▶ Running ${selected.length} seeder(s), concurrency=${parallel}...\n`);
  const { local, remote } = routeSeeders(selected);
  const results = [];
  if (local.length) {
    results.push(...(await runPool(local, { concurrency: parallel, withHeadless, aggressive, forceHeadless, noCache })));
  }
  for (const [peerId, seeders] of remote) {
    const peer = peerFor(peerId);
    if (!peer) { console.error(`✗ No peer configured for node "${peerId}"`); process.exitCode = 1; continue; }
    console.log(`↳ Forwarding ${seeders.length} seeder(s) to peer "${peerId}" (${peer.url})...`);
    try {
      await runRemote(peer, seeders, { concurrency: parallel, withHeadless, aggressive, forceHeadless, noCache });
      console.log(`  ✓ forwarded to ${peerId}`);
    } catch (err) {
      console.error(`  ✗ forward to ${peerId} failed: ${err.message}`);
      process.exitCode = 1;
    }
  }
  printRunSummary(results);
  if (results.some((r) => r.status !== "ok")) process.exitCode = 1;
}

// ── run-due ─────────────────────────────────────────────────────────────────
async function cmdRunDue(a) {
  const tier = val(a, "--tier", "all");
  const source = val(a, "--source", null);
  const force = has(a, "--force");
  const parallel = Math.max(1, parseInt(val(a, "--parallel", "2"), 10) || 2);
  const withHeadless = has(a, "--with-headless");
  const aggressive = has(a, "--aggressive");
  const forceHeadless = has(a, "--force-headless");
  const noCache = has(a, "--no-cache");
  const dryRun = has(a, "--dry-run");
  const node = val(a, "--node", null);
  const { due, db } = dueSeeders({ tier, source, force, node });

  if (dryRun) {
    console.log(`\n[dry-run] Would run ${due.length} seeder(s) (tier=${tier}${source ? `, source=${source}` : ""}${force ? ", forced" : ""}):\n`);
    for (const s of due) console.log(`  node ${scriptsDir()}/${s.script} --stage-only${s.maxAgeDays != null ? ` --max-age-days ${s.maxAgeDays}` : ""}`);
    console.log("");
    db.close();
    return;
  }
  if (!due.length) { console.log("\n✅ Nothing due. All seeders are within their cadence windows.\n"); db.close(); return; }

  console.log(`\n📅 Running ${due.length} seeder(s) (tier=${tier}${node ? `, node=${node}` : ""}, concurrency=${parallel}${force ? ", FORCED" : ""})...\n`);
  const { local, remote } = routeSeeders(due);
  const results = [];
  if (local.length) {
    results.push(...(await runPool(local, { concurrency: parallel, withHeadless, aggressive, forceHeadless, noCache })));
  }
  for (const [peerId, seeders] of remote) {
    const peer = peerFor(peerId);
    if (!peer) { console.error(`✗ No peer configured for node "${peerId}"`); process.exitCode = 1; continue; }
    console.log(`↳ Forwarding ${seeders.length} seeder(s) to peer "${peerId}"...`);
    try {
      await runRemote(peer, seeders, { concurrency: parallel, withHeadless, aggressive, forceHeadless, noCache });
      console.log(`  ✓ forwarded to ${peerId}`);
    } catch (err) {
      console.error(`  ✗ forward to ${peerId} failed: ${err.message}`);
      process.exitCode = 1;
    }
  }
  printRunSummary(results);
  db.close();
  if (results.some((r) => r.status !== "ok")) process.exitCode = 1;
}

// ── schedule ────────────────────────────────────────────────────────────────
function showScheduler(s) {
  console.log(`\n${s.displayName ?? s.source}\n`);
  console.log(`  source     ${s.source}`);
  console.log(`  script     ${s.script}`);
  console.log(`  scheduled  ${s.scheduled ? "yes" : "no (manual)"}`);
  console.log(`  cadence    ${s.cadence}`);
  console.log(`  tier       ${tierOf(s)}`);
  console.log(`  maxAgeDays ${s.maxAgeDays ?? "—"}`);
  console.log(`  node       ${s.node ?? "local"}${s.node && s.node !== nodeId() ? " (remote)" : ""}`);
  console.log(`  category   ${s.categoryLabel ?? "—"}${s.subcategoryLabel ? " → " + s.subcategoryLabel : ""}`);
  console.log(`  access     ${s.access ?? "—"}\n`);
}

function cmdSchedule(a) {
  const args = a.filter((x) => !x.startsWith("--"));
  const query = args[0];
  if (!query) { console.error("Usage: skyhook schedule <query> [<cadence>] [--is-news|--not-news] [--max-age-days N]"); process.exitCode = 1; return; }
  const idx = buildIndex();
  const s = resolveSeeder(query, idx);
  if (!s) { console.error(`✗ No unique match for "${query}"`); process.exitCode = 1; return; }

  if (!args[1]) { showScheduler(s); return; }

  const cadence = args[1];
  if (!(cadence in CADENCE_MS)) { console.error(`✗ Invalid cadence "${cadence}". Use: ${CADENCES.join(" | ")}`); process.exitCode = 1; return; }

  let isNews;
  if (has(a, "--is-news")) isNews = true;
  if (has(a, "--not-news")) isNews = false;
  let maxAgeDays;
  if (a.some((x) => x === "--max-age-days" || x.startsWith("--max-age-days="))) {
    const v = val(a, "--max-age-days", "");
    maxAgeDays = (v === "" || v === "null") ? null : Number(v);
  }
  let node;
  if (a.some((x) => x === "--node" || x.startsWith("--node="))) {
    const v = val(a, "--node", "");
    node = (v === "" || v === "null") ? null : v;
  }

  const entry = editManifest({ query, cadence, isNews, maxAgeDays, node });
  if (!entry) { console.error(`✗ Could not update schedule for "${query}"`); process.exitCode = 1; return; }
  console.log(`✓ ${entry.source}: cadence=${entry.cadence}${entry.isNews !== undefined ? ` tier=${entry.isNews ? "news" : "evergreen"}` : ""}${entry.maxAgeDays !== undefined ? ` maxAgeDays=${entry.maxAgeDays ?? "—"}` : ""}`);
  console.log("  Reminder: run `skyhook emit-timer` to refresh the systemd timer, and push the manifest to the Pi if editing from the PC.\n");
}

// ── enable / disable ────────────────────────────────────────────────────────
function cmdEnable(a) {
  const query = a.filter((x) => !x.startsWith("--"))[0];
  if (!query) { console.error("Usage: skyhook enable <query> [--cadence weekly]"); process.exitCode = 1; return; }
  const cadence = val(a, "--cadence", "weekly");
  if (!(cadence in CADENCE_MS)) { console.error(`✗ Invalid cadence "${cadence}". Use: ${CADENCES.join(" | ")}`); process.exitCode = 1; return; }
  const entry = enableSeeder(query, cadence);
  if (!entry) { console.error(`✗ No unique match for "${query}"`); process.exitCode = 1; return; }
  console.log(`✓ Enabled ${entry.source} (cadence=${entry.cadence}).`);
  console.log("  Reminder: `skyhook emit-timer` + push the manifest to the Pi.\n");
}

function cmdDisable(a) {
  const query = a.filter((x) => !x.startsWith("--"))[0];
  if (!query) { console.error("Usage: skyhook disable <query>"); process.exitCode = 1; return; }
  const s = disableSeeder(query);
  if (!s) { console.error(`✗ "${query}" is not scheduled (or not a unique match).`); process.exitCode = 1; return; }
  console.log(`✓ Disabled ${s.source} (now manual — still runnable on demand).\n`);
}

// ── history ─────────────────────────────────────────────────────────────────
function cmdHistory(a) {
  const query = a.filter((x) => !x.startsWith("--"))[0];
  if (!query) { console.error("Usage: skyhook history <query> [--limit N]"); process.exitCode = 1; return; }
  const limit = parseInt(val(a, "--limit", "10"), 10) || 10;
  const idx = buildIndex();
  const s = resolveSeeder(query, idx);
  if (!s) { console.error(`✗ No unique match for "${query}"`); process.exitCode = 1; return; }
  const db = openState();
  const runs = listRuns(db, s.source, limit);
  console.log(`\n${s.source} — last ${runs.length} run(s)\n`);
  if (!runs.length) { console.log("  (no runs recorded)\n"); db.close(); return; }
  for (const r of runs) {
    const res = `+${r.staged} -${r.dead} skip${r.skipped}`;
    console.log(`  ${r.started_at.replace("T", " ").slice(0, 19)}  ${r.status.padEnd(12)} ${res}  (${fmtDur(r.duration_ms)})${r.error ? `\n      ↳ ${r.error}` : ""}`);
  }
  console.log("");
  db.close();
}

// ── validate ────────────────────────────────────────────────────────────────
function cmdValidate(a) {
  console.log("Running validate-seeders.mjs (needs Supabase creds — PC only)...\n");
  const res = spawnSync(process.execPath, [join(scriptsDir(), "validate-seeders.mjs"), ...a], { stdio: "inherit" });
  process.exit(res.status ?? 1);
}

// ── emit-timer ──────────────────────────────────────────────────────────────
function cmdEmitTimer(a) {
  const dryRun = has(a, "--dry-run");
  const idx = buildIndex();
  const { onCalendar, fastestCadence } = emitTimer(idx);
  if (dryRun) {
    console.log(`\nFastest enabled cadence: ${fastestCadence} → OnCalendar=${onCalendar}\n`);
    console.log(emitTimer(idx).unit);
    return;
  }
  writeTimer(idx);
  console.log(`✓ Wrote .skyhook/skyhook-seed.timer — OnCalendar=${onCalendar} (fastest cadence: ${fastestCadence})`);
  console.log("  Apply on the Pi:");
  console.log("    sudo cp .skyhook/skyhook-seed.timer /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl restart skyhook-seed.timer\n");
}

// ── stats ───────────────────────────────────────────────────────────────────
function cmdStats(a) {
  const source = val(a, "--source", null);
  const s = statsFromStaged({ source });
  console.log(`\n📊 Staged URLs: ${s.total}  ·  seeders: ${s.seeders}\n`);
  if (!s.total) { console.log("  (no staged results yet)\n"); return; }
  const bar = (n, max) => "█".repeat(Math.max(1, Math.round((n / max) * 24)));
  const maxSrc = Math.max(...s.bySource.map((r) => r.count), 1);
  console.log("  By seeder (top 20):");
  for (const r of s.bySource.slice(0, 20)) console.log(`    ${r.key.padEnd(28)} ${String(r.count).padStart(6)}  ${r.pct.toFixed(1).padStart(5)}%  ${bar(r.count, maxSrc)}`);
  console.log("  By category:");
  for (const r of s.byCategory) console.log(`    ${r.label.padEnd(28)} ${String(r.count).padStart(6)}  ${r.pct.toFixed(1).padStart(5)}%`);
  console.log("  By subcategory (top 20):");
  for (const r of s.bySubcategory.slice(0, 20)) console.log(`    ${r.label.padEnd(28)} ${String(r.count).padStart(6)}  ${r.pct.toFixed(1).padStart(5)}%`);
  if (s.byLanguage.length) {
    console.log("  By language:");
    for (const r of s.byLanguage.slice(0, 10)) console.log(`    ${r.label.padEnd(28)} ${String(r.count).padStart(6)}  ${r.pct.toFixed(1).padStart(5)}%`);
  }
  console.log("");
}

// ── cache ───────────────────────────────────────────────────────────────────
// ── backup ──────────────────────────────────────────────────────────────────
/**
 * Copy every configured SQLite DB and state file into `<dataDir>/backups/<stamp>/`.
 *
 * The databases go through SQLite's own backup API, so this is safe while the tagger or the
 * scheduler holds them open; a file copy would produce a torn database plus an orphan `-wal`.
 */
async function cmdBackup(a) {
  const { backupLocalState } = await import("../src/core/backup.js");
  const keep = parseInt(val(a, "--keep", "2"), 10);
  const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
  try {
    const r = await backupLocalState({
      dir: val(a, "--dir", null),
      keep: Number.isFinite(keep) ? keep : 2,
      dryRun: has(a, "--dry-run"),
      includeStaged: has(a, "--include-staged"),
    });
    console.log(`\nBackup ${r.stamp}${r.dryRun ? " — dry run, nothing was written" : ""}`);
    console.log(`  into      ${r.target}`);
    for (const f of r.files) console.log(`  ${f.kind.padEnd(7)} ${f.name.padEnd(26)} ${mb(f.bytes)}`);
    if (!r.files.length) console.log("  (nothing configured to back up)");
    console.log(`  total     ${mb(r.totalBytes)}`);
    if (r.pruned.length) console.log(`  pruned    ${r.pruned.join(", ")}`);
    if (!r.dryRun) console.log("");
  } catch (err) {
    console.error(`✘ ${err.message}`);
    process.exitCode = 1;
  }
}

function cmdCache(a) {
  const sub = a.find((x) => !x.startsWith("--"));
  if (!sub || sub === "list") {
    const c = listCache();
    const stagedRows = c.staged.reduce((n, f) => n + f.count, 0);
    console.log(`\n🗂 Staged (${c.staged.length} sources, ${stagedRows} rows):`);
    for (const f of c.staged.slice(0, 40)) console.log(`    ${f.source.padEnd(28)} ${String(f.count).padStart(6)} rows  ${(f.bytes / 1024).toFixed(1)} KB`);
    console.log(`\n🗂 Discovery cache (${c.discovery.length} files):`);
    for (const d of c.discovery.slice(0, 40)) console.log(`    ${d.source.padEnd(28)} ${(d.bytes / 1024).toFixed(1)} KB`);
    console.log("");
    return;
  }
  if (sub === "prune") {
    const hard = has(a, "--hard");
    const filter = {
      source: val(a, "--source", null),
      category: val(a, "--category", null),
      subcategory: val(a, "--subcategory", null),
      before: val(a, "--before", null),
      after: val(a, "--after", null),
      url: val(a, "--url", null),
      language: val(a, "--language", null),
    };
    const r = pruneStaged(filter, { soft: !hard });
    console.log(`\n✂ Deleted ${r.deleted} staged URL(s) (kept ${r.kept})${r.archived ? `\n  archived → ${r.archived}` : ""}\n`);
    return;
  }
  if (sub === "clear") {
    const source = a.find((x) => x !== "clear" && !x.startsWith("--"));
    if (!source) { console.error("Usage: skyhook cache clear <source> [--discovery] [--hard]"); process.exitCode = 1; return; }
    if (has(a, "--discovery")) {
      const r = clearDiscovery(source);
      console.log(r.cleared ? `✓ Cleared discovery cache for "${source}"` : `(no discovery cache for "${source}")`);
    } else {
      const r = clearStaged(source, { soft: !has(a, "--hard") });
      console.log(`✂ Deleted ${r.deleted} staged URL(s) for "${source}"`);
    }
    console.log("");
    return;
  }
  console.error("Usage: skyhook cache [list | prune ... | clear <source> ...]");
  process.exitCode = 1;
}

// ── sync ────────────────────────────────────────────────────────────────────
async function cmdSync(a) {
  const sub = a.find((x) => !x.startsWith("--"));
  if (sub === "peers") {
    const peers = getPeers();
    console.log(`\nConfigured peers (node id: ${nodeId()}):`);
    if (!peers.length) console.log("  (none — add remote.peers in skyhook.config.json)");
    for (const p of peers) console.log(`    ${p.id} → ${p.url}`);
    console.log("");
    return;
  }
  if (sub === "pull") {
    const peerId = a.find((x) => x !== "pull" && !x.startsWith("--"));
    if (!peerId) { console.error("Usage: skyhook sync pull <peer-id>"); process.exitCode = 1; return; }
    const peer = peerFor(peerId);
    if (!peer) { console.error(`✗ No peer configured for "${peerId}"`); process.exitCode = 1; return; }
    const data = await pullStaged(peer);
    const rows = Array.isArray(data.rows) ? data.rows : (Array.isArray(data) ? data : []);
    const r = mergeRemoteRows(rows);
    console.log(`\n⇄ Merged ${rows.length} remote row(s) from "${peerId}": ${r.total} total (${r.added} new), ${r.sources} sources\n`);
    return;
  }
  console.error("Usage: skyhook sync [peers | pull <peer-id>]");
  process.exitCode = 1;
}

// ── push ────────────────────────────────────────────────────────────────────
async function cmdPush(a = []) {
  const r = await pushStagedToStorage({
    dryRun: has(a, "--dry-run"),
    source: val(a, "--source", null),
    limit: parseInt(val(a, "--limit", "0"), 10) || null,
  });
  if (r.dryRun) {
    const detail = r.present == null ? ` ${r.note}.` : ` ${r.new} new, ${r.present} already present.`;
    console.log(`\n👀 Dry run: ${r.total} staged row(s) —${detail} Nothing was written.\n`);
    return;
  }
  console.log(`\n⬆ Pushed staged → storage: ${r.pushed} inserted, ${r.skipped} skipped (of ${r.total})\n`);
}

// ── settings ────────────────────────────────────────────────────────────────
function cmdSettings(a) {
  if (a[0] === "allow-remote") {
    const on = a[1] === "on" || a[1] === "true" || a[1] === "1";
    saveSettings({ allowRemote: on });
    console.log(`\n✓ allowRemote = ${on ? "ON (worker)" : "OFF (standalone)"}\n`);
    return;
  }
  const v = settingsView();
  console.log(`\n🛰 Skyhook node settings`);
  console.log(`  node id      ${v.node.id}`);
  console.log(`  allowRemote  ${v.node.allowRemote ? "ON (worker — accepts remote control)" : "OFF (standalone)"}`);
  console.log(`  token        ${v.remote.hasToken ? "set" : "(none — open API)"}`);
  console.log(`  peers        ${v.remote.peers.length ? v.remote.peers.map((p) => `${p.id}→${p.url}`).join(", ") : "(none)"}`);
  console.log(`\n  Toggle: skyhook settings allow-remote on|off\n`);
}

// ── init ────────────────────────────────────────────────────────────────────
async function cmdInit(a) {
  const { listStorageProviders } = await import("../src/adapters/storage/index.js");
  const providers = listStorageProviders();
  const provider = val(a, "--provider", "stage");
  if (!providers.includes(provider)) {
    console.error(`Unknown provider "${provider}". Use: ${providers.join(" | ")}`);
    process.exitCode = 1;
    return;
  }

  const dir = process.cwd();
  const configFile = join(dir, "skyhook.config.json");
  if (existsSync(configFile)) {
    console.error(`skyhook.config.json already exists in ${dir}`);
    process.exitCode = 1;
    return;
  }

  const bundled = resolve(__dirname, "..");
  const config = {
    name: "skyhook",
    node: { id: "local", allowRemote: false },
    seedersDir: "seeders",
    dataDir: ".skyhook",
    categoriesFile: "config/categories.json",
    seederSourcesFile: "config/seeder-sources.json",
    manifestFile: ".skyhook/seeders-manifest.json",
    descriptionsFile: ".skyhook/seeders-descriptions.json",
    stateDb: ".skyhook/seeder-state.db",
    logDir: ".skyhook/logs",
    stagedDir: ".skyhook/staged",
    settingsFile: ".skyhook/settings.json",
    storage: { provider, schemaFile: "config/schema.json" },
  };
  if (provider === "sqlite") config.storage.dbFile = ".skyhook/skyhook.db";

  writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n");

  mkdirSync(join(dir, "config"), { recursive: true });
  for (const f of ["categories.json", "schema.json", "seeder-sources.json"]) {
    const src = join(bundled, "config", f);
    const dst = join(dir, "config", f);
    if (existsSync(src) && !existsSync(dst)) copyFileSync(src, dst);
  }

  mkdirSync(join(dir, "seeders"), { recursive: true });
  for (const f of ["seed-example.js", "seed-table.js"]) {
    const src = join(bundled, "seeders", f);
    const dst = join(dir, "seeders", f);
    if (existsSync(src) && !existsSync(dst)) copyFileSync(src, dst);
  }

  mkdirSync(join(dir, ".skyhook"), { recursive: true });

  console.log(`\n✓ Initialized Skyhook (storage=${provider}) in ${dir}`);
  console.log(`  → skyhook list        # discover + list seeders`);
  console.log(`  → skyhook serve       # web GUI + JSON API on :4173`);
  if (provider === "supabase") console.log(`  → set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in .env`);
  if (provider === "postgres") console.log(`  → set POSTGRES_URL (or PG* env vars) in .env`);
  console.log("");

  // A scaffold naming a provider it has no credential for is half a setup, so offer the wizard
  // where somebody is looking at a terminal. `--yes`, a pipe and CI never reach this.
  if (provider !== "stage" && !has(a, "--yes") && process.stdin.isTTY && process.stdout.isTTY) {
    const { confirm } = await import("@inquirer/prompts");
    if (await confirm({ message: "Connect the database now?", default: true })) {
      await cmdConnect([`--provider=${provider}`]);
    }
  }
}

// ── connect ─────────────────────────────────────────────────────────────────
/**
 * `skyhook connect` — the guided path from a credential to a mapping.
 *
 * The wizard owns the prompts and the three write guards; this function only turns flags into
 * options and the result into a summary a person can check. `--dry-run` prints the same summary
 * with "would write" where "wrote" would be.
 */
async function cmdConnect(a) {
  const { runConnectWizard } = await import("../src/interfaces/connect-wizard.js");
  const opts = {
    provider: val(a, "--provider", null),
    url: val(a, "--url", null),
    table: val(a, "--table", null),
    columns: val(a, "--columns", null),
    schemaFile: val(a, "--schema", null),
    dbFile: val(a, "--db", null),
    extra: has(a, "--extra") ? val(a, "--extra", "") : undefined,
    noExtra: has(a, "--no-extra"),
    conflictKey: val(a, "--conflict-key", null),
    dryRun: has(a, "--dry-run"),
    force: has(a, "--force"),
    yes: has(a, "--yes") || !process.stdout.isTTY,
  };
  try {
    const r = await runConnectWizard({ cwd: process.cwd(), opts });
    console.log(`\n${r.dryRun ? "Dry run — nothing was written." : "✓ Connected."}`);
    console.log(`  provider  ${r.provider}`);
    if (r.target) console.log(`  target    ${r.target}`);
    if (r.table) console.log(`  table     ${r.table}${r.rows != null ? ` (${r.rows.toLocaleString()} rows)` : ""}`);
    if (r.schema) {
      const columns = new Set(Object.values(r.schema.columns)).size;
      const kept = r.preserved ? `, ${r.preserved} kept` : "";
      const drop = r.dropped && r.dropped.length ? `, dropped ${r.dropped.join(", ")}` : "";
      console.log(`  mapping   ${Object.keys(r.schema.columns).length} canonical field(s) → ${columns} column(s)${kept}${drop}`);
      console.log(`  extras    ${r.schema.extra ? Object.keys(r.schema.extra).join(", ") : "(none)"}`);
    }
    if (r.envKeys.length) console.log(`  env       ${r.envKeys.join(", ")} → .env (gitignored)`);
    if (r.sdk === false) {
      console.log("  ⚠ @supabase/supabase-js is not installed, so a push cannot run yet:");
      console.log("    npm i @supabase/supabase-js");
    }
    for (const file of r.wouldWrite) console.log(`  ${r.dryRun ? "would write" : "wrote     "} ${file}`);
    for (const file of r.unchanged) console.log(`  unchanged ${file}`);
    if (!r.dryRun && !r.wouldWrite.length) console.log("  nothing to change — the profile already matches this target");
    console.log(r.dryRun ? "" : "\n  verify it: skyhook storage test\n");
  } catch (err) {
    console.error(`✘ ${err.message}`);
    process.exitCode = 1;
  }
}

// ── storage ─────────────────────────────────────────────────────────────────
/** The host of a URL or connection string — never the credential inside it. */
function hostOf(value) {
  if (!value) return null;
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

/**
 * `skyhook storage` — what Skyhook is pointed at — and `storage test`, which proves it.
 *
 * The test is read-only by construction: an inspector (never an adapter factory), a mapping
 * verdict, and a row count. A table that is missing prints the `create table` it would need rather
 * than creating it.
 */
async function cmdStorage(a) {
  const { inspectStorage, loadSchema, validateMapping } = await import("../src/adapters/storage/index.js");
  const sub = a.find((x) => !x.startsWith("--"));
  const storage = getConfig().storage || {};
  const schema = loadSchema(storage.schemaFile);

  if (sub === "test") {
    // `--table` names a *candidate*: probe a table before pointing schema.json at it. A candidate
    // is read-only by construction — it travels to an inspector, never to an adapter factory.
    const override = val(a, "--table", null);
    const probe = await inspectStorage(getConfig(), { table: override ?? schema?.table ?? null });
    console.log(`\nStorage test — ${storage.provider || "stage"}`);
    if (probe.target) console.log(`  target    ${probe.target}`);
    if (!probe.ok) {
      console.error(`  ✘ ${probe.reason}`);
      process.exitCode = 1;
      return;
    }
    if (probe.note) console.log(`  note      ${probe.note}`);
    if (!schema) {
      // Not a failure: `sqlite` creates its table on the first write, and the adapters fall back to
      // the canonical field names. Worth saying out loud, because a push then writes `links`.
      console.log("  ⚠ no schema.json is configured, so a push uses the canonical field names");
      console.log("");
      return;
    }

    // The verdict follows the table that was actually probed: `schema.table` stays the write
    // target, so a candidate gets read against its own columns and an `ok` cannot be mistaken for
    // a pass on the table a push will write to.
    const verdict = validateMapping(override ? { ...schema, table: override } : schema, probe.tables);
    console.log(`  table     ${verdict.table}${probe.count != null ? ` (${probe.count.toLocaleString()} rows)` : ""}`);
    if (override && override !== schema.table) {
      console.log(`  candidate ${override} — schema.json writes to "${schema.table}"`);
    }
    console.log(`  mapping   ${Object.keys(schema.columns).length} canonical field(s) → ${new Set(Object.values(schema.columns)).size} column(s)`);

    if (probe.tables && !probe.tables[verdict.table]) {
      const { createTableSql } = await import("../src/interfaces/connect-wizard.js");
      console.error(`  ✘ ${verdict.reason}`);
      console.log(`\n  It would need:\n\n${createTableSql(schema)}\n`);
      process.exitCode = 1;
      return;
    }
    if (!verdict.verified) {
      console.log(`  ⚠ ${verdict.reason}`);
    } else if (verdict.ok) {
      console.log("  ✓ every mapped column exists in the table");
    } else {
      const { describeVerdict } = await import("../src/interfaces/connect-wizard.js");
      console.error(`  ✘ ${describeVerdict(verdict)}`);
      process.exitCode = 1;
    }
    if (verdict.unmapped?.length) console.log(`  · not mapped (dropped): ${verdict.unmapped.join(", ")}`);
    console.log("");
    return;
  }

  const target = storage.provider === "supabase" ? hostOf(storage.url) ?? "(no SUPABASE_URL)"
    : storage.provider === "postgres" ? hostOf(storage.connectionString) ?? "PG* environment"
      : storage.dbFile ?? "JSONL staging";
  console.log(`\n🗄  Storage`);
  console.log(`  provider    ${storage.provider || "stage"}`);
  console.log(`  target      ${target}`);
  console.log(`  schema      ${storage.schemaFile ?? "(none)"}`);
  if (schema) {
    console.log(`  table       ${schema.table}`);
    console.log(`  columns     ${Object.values(schema.columns ?? {}).join(", ")}`);
  }
  if (storage.provider === "supabase" || storage.provider === "postgres") {
    const set = Boolean(storage.serviceRoleKey || storage.connectionString);
    console.log(`  credential  ${set ? "set" : "not set"}`);
  }
  console.log(`\n  Probe it: skyhook storage test\n`);
}

// ── tui ─────────────────────────────────────────────────────────────────────
async function cmdTui() {
  try {
    const { runTui } = await import("../src/interfaces/tui.js");
    await runTui();
  } catch (err) {
    if (err.code === "ERR_MODULE_NOT_FOUND") {
      console.error("The interactive UI needs @inquirer/prompts. Run: npm install @inquirer/prompts");
    } else {
      console.error("TUI error:", err.message);
    }
    process.exitCode = 1;
  }
}

// ── tag (offline LLM worker) ───────────────────────────────────────────────
async function cmdTag(a) {
  const c = getConfig();
  const { runOfflineTagWorker, loadPrompt } = await import("../src/adapters/tagging/offline-worker.js");

  const providers = c.tagging?.providers || [];
  const provider = providers.find((p) => p.id === (val(a, "--provider") || null)) || getActiveTaggingProvider() || providers[0];

  const taskKey = val(a, "--task", null);
  const model = val(a, "--model", c.tagging?.model);

  // Resolve the id the provider actually offers before the first batch, so a
  // typo — or a configured id carrying a quantisation suffix — is a refusal
  // that names the ids it has, not a run that fails half a batch in (R7).
  const { resolveTaggingModel, ejectModels, maybeEjectAfterTask } = await import("../src/adapters/tagging/index.js");
  const resolved = await resolveTaggingModel(provider, model);
  if (!resolved.ok) {
    console.error(`Tag worker: ${resolved.error}`);
    process.exitCode = 1;
    return;
  }
  if (resolved.warning) console.warn(`Tag worker: ${resolved.warning}`);
  else if (resolved.loaded && resolved.loadTimeSeconds) console.log(`Tag worker: loaded ${model} in ${resolved.loadTimeSeconds}s`);

  // The vocabulary the model may emit. Without it the worker falls back to a `local_tags` table
  // that a fresh offline DB does not have, and every slug the model returned was dropped as
  // "not in the vocabulary" - one real pass marked 199 of 200 URLs as answered with no tags.
  let validTags = null;
  try {
    const raw = JSON.parse(readFileSync(c.tagging?.vocabFile, "utf8"));
    validTags = Array.isArray(raw) ? raw : (Array.isArray(raw?.tags) ? raw.tags : null);
  } catch { /* no vocab file: the worker's own fallback still applies */ }

  const opts = {
    dbPath: c.pipeline?.offlineDb,
    provider,
    model,
    validTags,
    prompt: loadPrompt(c.tagging?.promptFile),
    modelSource: val(a, "--model-source", c.tagging?.worker?.modelSource || "llm"),
    batchSize: parseInt(val(a, "--batch-size", String(c.tagging?.worker?.batchSize || 25)), 10) || 25,
    max: parseInt(val(a, "--max", "0"), 10) || null,
    mode: val(a, "--mode", "tag"),
    tier: parseInt(val(a, "--tier", "0"), 10) || 0,
    minTags: parseInt(val(a, "--min-tags", "0"), 10) || null,
    task: taskKey,
    retryFailed: has(a, "--retry-failed"),
    requeueUntagged: has(a, "--requeue-untagged"),
    reaskNoTags: has(a, "--reask-no-tags"),
    logFile: join(c.logDir, "tagger.log"),
  };

  try {
    await runOfflineTagWorker(opts);
  } catch (err) {
    console.error("Tag worker error:", err.message);
    process.exitCode = 1;
  } finally {
    // `--eject`, or `tagging.ollama.ejectAfterTask`, releases the model the pass
    // used: the preload asked for `keepAlive: -1`, so without this it stays
    // resident until the machine reboots. Ejecting after a failure is deliberate
    // — a crashed pass should not leave a multi-gigabyte model pinned either.
    const result = has(a, "--eject")
      ? await ejectModels(provider, model)
      : await maybeEjectAfterTask(provider, model);
    if (result?.error) console.warn(`Tag worker: model not ejected: ${result.error}`);
    else if (result?.ejected) {
      console.log(result.unloaded?.length
        ? `Tag worker: ejected ${result.unloaded.join(", ")}`
        : "Tag worker: nothing was loaded to eject");
    }
  }
}

// ── pull / upload (offline tagging pipeline) ───────────────────────────────
async function cmdPull(a) {
  const c = getConfig();
  const { pullOffline } = await import("../src/core/offline-pipeline.js");
  const force = has(a, "--force");
  const indexOnly = has(a, "--index-only");
  const max = parseInt(val(a, "--max", "0"), 10) || null;
  const skipIndex = has(a, "--skip-index");
  try {
    await pullOffline({ config: c, force, max, indexOnly, skipIndex });
  } catch (err) {
    console.error("Pull error:", err.message);
    process.exitCode = 1;
  }
}

async function cmdUpload(a) {
  const c = getConfig();
  const { uploadOffline } = await import("../src/core/offline-pipeline.js");
  const dryRun = has(a, "--dry-run");
  try {
    await uploadOffline({ config: c, dryRun });
  } catch (err) {
    console.error("Upload error:", err.message);
    process.exitCode = 1;
  }
}

async function cmdImportStaged(a) {
  const c = getConfig();
  const { importStagedToOffline } = await import("../src/core/offline-pipeline.js");
  try {
    const r = await importStagedToOffline({ config: c });
    console.log(`Imported ${r.imported.toLocaleString()} staged URLs, ${r.skipped.toLocaleString()} skipped (${r.files} files).`);
  } catch (err) {
    console.error("Import error:", err.message);
    process.exitCode = 1;
  }
}

// ── serve ───────────────────────────────────────────────────────────────────
/**
 * promote - re-decide `approved` for the rows an upload held back.
 *
 * The upsert cannot flip a stored row, so a held row is stuck at false until this runs. The gate is
 * the upload's own, applied to the target's tags and quality; the only column written is `approved`.
 */
async function cmdPromote(a) {
  const c = getConfig();
  const dryRun = has(a, "--dry-run");
  const { promoteHeld, parseMax } = await import("../src/core/promote.js");
  // Parsed before the client is built: a malformed bound on a verb that writes is a refusal, and it
  // must not be reachable as "no bound" (`parseInt("abc") || null`) or as a partial number (`50x`).
  let max = null;
  if (has(a, "--max")) {
    try {
      max = parseMax(val(a, "--max", ""));
    } catch (err) {
      console.error(`promote: ${err.message}`);
      process.exitCode = 1;
      return;
    }
  }
  const { openOffline, sbClient } = await import("../src/core/offline-pipeline.js");
  let db = null;
  try {
    const sb = await sbClient(c);
    db = openOffline(c);
    const r = await promoteHeld({ sb, db, dryRun, max, log: (line) => console.log(line) });
    console.log(`\nPromote${dryRun ? " (dry run - nothing is written)" : ""}`);
    console.log(`  uploaded rows   ${r.uploaded.toLocaleString()}`);
    console.log(`  held by target  ${r.held.toLocaleString()}`);
    if (!r.held) {
      console.log("  no held rows found in this data directory; rows uploaded elsewhere are not considered");
      return;
    }
    console.log(`  meet the gate   ${r.promotable.toLocaleString()}`);
    if (r.deferred) console.log(`  beyond --max    ${r.deferred.toLocaleString()}`);
    console.log(`  promoted        ${r.promoted.toLocaleString()}`);
    if (Object.values(r.skipped).some(Boolean)) {
      console.log(`  still held      untagged ${r.skipped.untagged}, unassessed ${r.skipped.unassessed}, score <= 2 ${r.skipped.lowScore}, flagged ${r.skipped.flagged}`);
    }
    if (!dryRun) console.log(`  approved set to true for ${r.promoted.toLocaleString()} row(s)\n`);
  } catch (err) {
    console.error("Promote error:", err.message);
    process.exitCode = 1;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

// ---- cull (plan / apply / restore / purge) ------------------------------------------------------
/**
 * `cull` - retire low-quality rows of the offline DB.
 *
 * `plan` opens the DB read-only and writes the plan file; `apply` writes `inactive` + a journal;
 * `restore` replays one; `purge` is the only hard delete, and it is dry by default. Every path is
 * local, so no address, key or connection string is printed here.
 */
async function cmdCull(a) {
  const c = getConfig();
  const {
    DEFAULT_RULES_FILE, applyPlan, buildPlan, cullDir, latestFile, loadPlanFile, loadRules,
    purgeCulled, restoreJournal, stampOf, verifyPlan, writePlanFile,
  } = await import("../src/core/cull.js");
  const sub = a.find((x) => !x.startsWith("--")) ?? "";
  const dir = cullDir(c);
  const rulesFile = val(a, "--rules", c.cull?.rulesFile ?? DEFAULT_RULES_FILE);
  const dbFile = c.pipeline?.offlineDb;
  if (!dbFile) {
    console.error("cull: pipeline.offlineDb is not configured");
    process.exitCode = 1;
    return;
  }

  let Database;
  let db = null;
  try {
    Database = (await import("better-sqlite3")).default;
    if (sub === "plan") {
      const { rules, hash, path } = loadRules(rulesFile);
      db = new Database(dbFile, { readonly: true });
      const plan = buildPlan({ db, rules, rulesFile: path });
      const out = val(a, "--out", null);
      let planPath;
      if (out) {
        planPath = resolve(out);
        mkdirSync(dirname(planPath), { recursive: true });
        writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
      } else {
        planPath = writePlanFile({ plan, dir });
      }
      const pct = plan.tierA.percent;
      const top = Object.entries(plan.bySource).slice(0, 10);
      console.log("\nCull plan (read-only)");
      console.log(`  rules          ${hash.slice(0, 12)}  ${path}`);
      console.log(`  database       ${plan.database.quality} over ${plan.database.urls}`);
      console.log(`  table          ${plan.table.rows.toLocaleString()} rows, ${plan.table.inScope.toLocaleString()} in scope, ${plan.table.alreadyInactive.toLocaleString()} already inactive, ${plan.table.staged.toLocaleString()} staged (left alone)`);
      console.log(`  no quality     ${plan.table.noQualityRows.toLocaleString()} rows kept (protected: never assessed)`);
      console.log(`  tier A         ${plan.tierA.matched.toLocaleString()} matched, ${plan.tierA.protected.toLocaleString()} protected by user data, ${plan.tierA.candidates.toLocaleString()} to cull (${pct}%)`);
      console.log(`  per rule       ${Object.entries(plan.rulesCounts).map(([k, v]) => `${k} ${v.toLocaleString()}`).join(" | ")}`);
      console.log(`  overlap        ${Object.entries(plan.overlap).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v.toLocaleString()}`).join(" | ") || "(none)"}`);
      console.log(`  sources        ${top.map(([k, v]) => `${k} ${v.toLocaleString()}`).join(" | ") || "(none)"}`);
      console.log(`  protected      ${Object.entries(plan.protected.tierA.byReason).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(" | ") || "(none)"}`);
      console.log(`  samples        ${plan.samples.score_at_most.length} per rule in the plan file`);
      console.log(`  plan           ${planPath}`);
      console.log(`  plan hash      ${plan.planHash}`);
      return;
    }

    if (sub === "apply") {
      const { rules, hash, path } = loadRules(rulesFile);
      const planPath = val(a, "--plan", null) ?? latestFile(dir, "plan-", ".json");
      const plan = loadPlanFile(planPath);
      verifyPlan(plan);
      const journalPath = val(a, "--journal", null) ?? join(dir, `journal-${stampOf(new Date())}.jsonl`);
      db = new Database(dbFile);
      db.pragma("journal_mode = WAL");
      console.log("\nCull apply (soft only)");
      console.log(`  rules          ${hash.slice(0, 12)}  ${path}`);
      console.log(`  plan           ${planPath}`);
      const result = applyPlan({
        db, plan, rules, journalPath, allowLarge: has(a, "--allow-large"), log: (line) => console.log(line),
      });
      console.log(`  journal        ${result.journalPath}`);
      if (result.addedInactiveSince) console.log("  schema         added urls.inactive_since (it did not exist)");
      return;
    }

    if (sub === "restore") {
      const journalPath = val(a, "--journal", null) ?? latestFile(dir, "journal-", ".jsonl");
      db = new Database(dbFile);
      db.pragma("journal_mode = WAL");
      console.log("\nCull restore");
      const result = restoreJournal({ db, journalPath, log: (line) => console.log(line) });
      console.log(`  journal        ${journalPath}`);
      console.log(`  rules hash     ${result.header.rulesHash?.slice(0, 12) ?? "(none)"}`);
      return;
    }

    if (sub === "purge") {
      const { rules } = loadRules(rulesFile);
      const soakRaw = val(a, "--soak-days", String(rules.limits.soakDays));
      const soakDays = Number(soakRaw);
      if (!Number.isInteger(soakDays) || soakDays < 0) {
        throw new Error(`--soak-days must be a whole number of days (got "${soakRaw}")`);
      }
      const confirm = val(a, "--confirm", null);
      const dryRun = has(a, "--dry-run") || confirm == null;
      const journalPath = dryRun ? null : (val(a, "--journal", null) ?? join(dir, `purge-${stampOf(new Date())}.jsonl`));
      db = new Database(dbFile);
      db.pragma("journal_mode = WAL");
      console.log("\nCull purge (hard delete after the soak)");
      const result = purgeCulled({
        db, rules, soakDays, confirm: dryRun ? null : confirm, journalPath, log: (line) => console.log(line),
      });
      const top = Object.entries(result.bySource).slice(0, 10);
      if (top.length) console.log(`  sources        ${top.map(([k, v]) => `${k} ${v.toLocaleString()}`).join(" | ")}`);
      if (result.journalPath) console.log(`  journal        ${result.journalPath}`);
      return;
    }

    console.error("cull: use `cull plan`, `cull apply`, `cull restore` or `cull purge`");
    process.exitCode = 2;
  } catch (err) {
    console.error(`cull: ${err.message}`);
    process.exitCode = 1;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

// ---- reverify (read-only liveness) --------------------------------------------------------------
/**
 * `reverify` - measure whether a URL set is alive, without changing anything.
 *
 * The selected rows come from `pipeline.offlineDb` opened read-only (or from `--from FILE`), and the
 * only file written is the one `--out` names. No storage client is constructed, so there is no path
 * from here to the production table.
 */
async function cmdReverify(a) {
  const c = getConfig();
  const {
    BROWSER_UA, DEFAULT_PACE, DEFAULT_RETRY, FLAG_CHOICES, clampInt, rowsFromFile, rowsHash, sampleRows,
    selectRows, summarize, runProbes, wilson,
  } = await import("../src/core/reverify.js");
  const { normalizeRules } = await import("../src/core/cull.js");

  const source = val(a, "--source", null);
  const flag = val(a, "--flag", null);
  const from = val(a, "--from", null);
  const tierA = has(a, "--tier-a");
  const chosen = [source, flag, from, tierA].filter((x) => x !== null && x !== false).length;
  if (chosen > 1) {
    console.error("reverify: choose one selection: --tier-a, --flag, --source or --from");
    process.exitCode = 2;
    return;
  }
  if (flag && !FLAG_CHOICES.includes(flag)) {
    console.error(`reverify: --flag may name ${FLAG_CHOICES.join(", ")} (got "${flag}")`);
    process.exitCode = 2;
    return;
  }
  const mode = from ? "from" : source ? "source" : flag ? "flag" : "tierA";
  const rules = normalizeRules({});

  const sampleArg = val(a, "--sample", null);
  const all = has(a, "--all");
  if (all && sampleArg != null) {
    console.error("reverify: --all and --sample are exclusive");
    process.exitCode = 2;
    return;
  }
  let sample = null;
  try {
    if (sampleArg != null) sample = clampInt(sampleArg, null, "--sample", 1, 1000000);
    else if (!all) sample = 100;
  } catch (err) {
    console.error(`reverify: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  const seed = clampInt(val(a, "--seed", "0"), 0, "--seed", 0, 2147483647);
  const timeoutMs = clampInt(val(a, "--timeout", "10000"), 10000, "--timeout", 500, 60000);
  const concurrency = clampInt(val(a, "--concurrency", "4"), 4, "--concurrency", 1, 16);
  const userAgent = val(a, "--user-agent", BROWSER_UA);
  const out = val(a, "--out", null);
  let perHost = DEFAULT_PACE.perHost;
  let gapMs = DEFAULT_PACE.gapMs;
  let retry = DEFAULT_RETRY;
  try {
    perHost = clampInt(val(a, "--per-host", null), DEFAULT_PACE.perHost, "--per-host", 1, 16);
    gapMs = clampInt(val(a, "--gap", null), DEFAULT_PACE.gapMs, "--gap", 0, 10000);
    retry = clampInt(val(a, "--retry", null), DEFAULT_RETRY, "--retry", 0, 3);
  } catch (err) {
    console.error(`reverify: ${err.message}`);
    process.exitCode = 2;
    return;
  }

  let candidates;
  let db = null;
  try {
    if (mode === "from") {
      candidates = rowsFromFile(resolve(from));
    } else {
      const dbFile = c.pipeline?.offlineDb;
      if (!dbFile) throw new Error("pipeline.offlineDb is not configured");
      const Database = (await import("better-sqlite3")).default;
      db = new Database(dbFile, { readonly: true });
      candidates = selectRows({ db, rules, mode, source, flag });
    }
  } catch (err) {
    try { db?.close(); } catch { /* already closed */ }
    console.error(`reverify: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const selected = sampleRows(candidates, { size: sample, seed });
  if (!selected.length) {
    try { db?.close(); } catch { /* already closed */ }
    console.error("reverify: the selection is empty");
    process.exitCode = 1;
    return;
  }

  const selectionLabel = mode === "from"
    ? `file ${from}`
    : mode === "source"
      ? `source ${source}`
      : mode === "flag"
        ? `tier A flag ${flag}`
        : "tier A (cull candidates)";
  const sampledLabel = sample == null || sample >= candidates.length
    ? `all ${candidates.length.toLocaleString()}`
    : `sampled ${selected.length.toLocaleString()} of ${candidates.length.toLocaleString()} (seed ${seed})`;

  const startedAt = new Date().toISOString();
  const started = Date.now();
  const results = await runProbes(selected, {
    concurrency,
    perHost,
    gapMs,
    retry,
    timeoutMs,
    userAgent,
    onEach: (row, done, total) => {
      if (done % 50 === 0 || done === total) process.stderr.write(`  probed ${done}/${total}\n`);
    },
  });
  try { db?.close(); } catch { /* already closed */ }
  const finishedAt = new Date().toISOString();
  const summary = summarize(results, { scoreAtMost: rules.tierA.scoreAtMost });
  const report = {
    kind: "skyhook-reverify",
    version: 1,
    startedAt,
    finishedAt,
    selection: {
      mode,
      source: source ?? null,
      flag: flag ?? null,
      file: from ? resolve(from) : null,
      candidates: candidates.length,
      sample: sample == null || sample >= candidates.length ? null : sample,
      seed,
      selected: selected.length,
      rowsHash: rowsHash(selected),
    },
    probe: { userAgent, timeoutMs, concurrency, perHost, gapMs, retry, maxBytes: 1024, method: "HEAD then ranged GET" },
    ...summary,
    rows: results.map((row) => ({
      id: row.id,
      url: row.url,
      title: row.title,
      source: row.source,
      score: row.score,
      flags: row.flags,
      verdict: row.verdict,
      finalStatus: row.finalStatus,
      finalMethod: row.finalMethod,
      headStatus: row.headStatus,
      headError: row.headError,
      getStatus: row.getStatus,
      getError: row.getError,
      attempts: row.attempts,
      at: row.at,
      elapsedMs: row.elapsedMs,
    })),
  };

  let wrote = null;
  if (out) {
    const path = resolve(out);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
    wrote = path;
  }

  if (has(a, "--json")) {
    console.log(JSON.stringify({ ...report, rows: undefined, wrote }, null, 2));
  } else {
    const pct = (k, n) => (n ? `${((100 * k) / n).toFixed(1)}%` : "n/a");
    const t = summary.totals;
    const decidable = t.alive + t.blocked + t.dead;
    const ci = wilson(t.alive, t.total);
    console.log("\nReverify (read-only)");
    console.log(`  selection      ${selectionLabel}, ${sampledLabel}`);
    console.log(`  probe          HEAD then GET range 0-1023, ${concurrency} at a time, ${perHost} per host${gapMs ? ` with a ${gapMs}ms gap` : " with no gap"}, ${retry === 1 ? "1 retry" : `${retry} retries`}, timeout ${timeoutMs}ms`);
    console.log(`  verdicts       alive ${t.alive.toLocaleString()} | blocked ${t.blocked.toLocaleString()} | dead ${t.dead.toLocaleString()} | unknown ${t.unknown.toLocaleString()} (of ${t.total.toLocaleString()})`);
    console.log(`  shares         alive ${pct(t.alive, t.total)} of all, ${pct(t.alive, decidable)} of decidable; alive 95% CI ${(100 * ci.low).toFixed(1)}-${(100 * ci.high).toFixed(1)}%`);
    const flagLine = Object.entries(summary.byFlag)
      .filter(([, v]) => v.total)
      .map(([k, v]) => `${k.replace(/^is_/, "")} ${v.total.toLocaleString()}: alive ${v.alive} | blocked ${v.blocked} | dead ${v.dead} | unknown ${v.unknown}`);
    console.log(`  per flag       ${flagLine.join("  ||  ") || "(none)"}`);
    const statusLine = Object.entries(summary.byStatus).sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, v]) => `${k} ${v.toLocaleString()}`);
    console.log(`  final status   ${statusLine.join(" | ") || "(none)"}`);
    const SHOWN_HOSTS = 8;
    const hostCell = (h) => `${h.host} ${h.total.toLocaleString()}: alive ${h.alive} | blocked ${h.blocked} | dead ${h.dead} | unknown ${h.unknown}`;
    summary.byHost.slice(0, SHOWN_HOSTS).forEach((h, i) => {
      console.log(`  ${(i === 0 ? "per host" : "").padEnd(15)}${hostCell(h)}`);
    });
    if (summary.byHost.length > SHOWN_HOSTS) {
      console.log(`  ${"".padEnd(15)}+ ${(summary.byHost.length - SHOWN_HOSTS).toLocaleString()} more host(s), all in the report`);
    }
    console.log(`  elapsed        ${((Date.now() - started) / 1000).toFixed(1)}s`);
    if (wrote) console.log(`  wrote          ${wrote}`);
  }
}

// ---- refetch (read the page again and re-tag, report only) ---------------------------------------
/**
 * `refetch` - download each selected page, turn it into text, and ask the tagger again.
 *
 * The offline DB is opened read-only and no tag, attribute or quality row is written. The two files
 * a run leaves are its checkpoint (append-only, one line per row) and its report (`--out`). A kill
 * is a pause: a restart with the same checkpoint skips every row it already holds.
 */
async function cmdRefetch(a) {
  const c = getConfig();
  const { DEFAULT_BACKOFF, DEFAULT_REFETCH, ONLY_STATUS_CHOICES, openCheckpoint, rowsFromReport, runRefetch, shouldTag, summarizeRefetch, writeRefetchReport } = await import("../src/core/refetch.js");
  const { BROWSER_UA, DEFAULT_PACE, DEFAULT_RETRY, FLAG_CHOICES, clampInt, rowsFromFile, rowsHash, sampleRows, selectRows } = await import("../src/core/reverify.js");
  const { createFetchGate } = await import("../src/core/policy.js");
  const { normalizeRules } = await import("../src/core/cull.js");

  const source = val(a, "--source", null);
  const flag = val(a, "--flag", null);
  const from = val(a, "--from", null);
  const onlyStatus = val(a, "--only-status", null);
  const tierA = has(a, "--tier-a");
  const chosen = [source, flag, from, tierA].filter((x) => x !== null && x !== false).length;
  if (chosen > 1) {
    console.error("refetch: choose one selection: --tier-a, --flag, --source or --from");
    process.exitCode = 2;
    return;
  }
  if (flag && !FLAG_CHOICES.includes(flag)) {
    console.error(`refetch: --flag may name ${FLAG_CHOICES.join(", ")} (got "${flag}")`);
    process.exitCode = 2;
    return;
  }
  if (onlyStatus && !ONLY_STATUS_CHOICES.includes(onlyStatus)) {
    console.error(`refetch: --only-status may name ${ONLY_STATUS_CHOICES.join(", ")} (got "${onlyStatus}")`);
    process.exitCode = 2;
    return;
  }
  if (onlyStatus && !from) {
    console.error("refetch: --only-status selects rows from a report, so it needs --from FILE");
    process.exitCode = 2;
    return;
  }
  const mode = from ? "from" : source ? "source" : flag ? "flag" : "tierA";
  const rules = normalizeRules({});

  const sampleArg = val(a, "--sample", null);
  const all = has(a, "--all");
  if (all && sampleArg != null) {
    console.error("refetch: --all and --sample are exclusive");
    process.exitCode = 2;
    return;
  }
  let sample = null;
  let seed = 0;
  let perHost; let gapMs; let retry; let backoffAfter; let timeoutMs; let maxBytes; let maxChars; let concurrency;
  try {
    if (sampleArg != null) sample = clampInt(sampleArg, null, "--sample", 1, 1000000);
    else if (!all) sample = 100;
    seed = clampInt(val(a, "--seed", "0"), 0, "--seed", 0, 2147483647);
    timeoutMs = clampInt(val(a, "--timeout", String(DEFAULT_REFETCH.timeoutMs)), DEFAULT_REFETCH.timeoutMs, "--timeout", 500, 120000);
    concurrency = clampInt(val(a, "--concurrency", "4"), 4, "--concurrency", 1, 16);
    maxBytes = clampInt(val(a, "--max-bytes", String(DEFAULT_REFETCH.maxBytes)), DEFAULT_REFETCH.maxBytes, "--max-bytes", 4096, 4 * 1024 * 1024);
    maxChars = clampInt(val(a, "--max-chars", String(DEFAULT_REFETCH.maxChars)), DEFAULT_REFETCH.maxChars, "--max-chars", 500, 50000);
    perHost = clampInt(val(a, "--per-host", null), DEFAULT_PACE.perHost, "--per-host", 1, 16);
    gapMs = clampInt(val(a, "--gap", null), DEFAULT_PACE.gapMs, "--gap", 0, 10000);
    retry = clampInt(val(a, "--retry", null), DEFAULT_RETRY, "--retry", 0, 3);
    backoffAfter = clampInt(val(a, "--backoff-after", null), DEFAULT_BACKOFF.after, "--backoff-after", 1, 1000);
  } catch (err) {
    console.error(`refetch: ${err.message}`);
    process.exitCode = 2;
    return;
  }

  let candidates;
  let db = null;
  try {
    if (mode === "from") {
      candidates = rowsFromReport(resolve(from), onlyStatus);
    } else {
      const dbFile = c.pipeline?.offlineDb;
      if (!dbFile) throw new Error("pipeline.offlineDb is not configured");
      const Database = (await import("better-sqlite3")).default;
      db = new Database(dbFile, { readonly: true });
      candidates = selectRows({ db, rules, mode, source, flag });
    }
  } catch (err) {
    try { db?.close(); } catch { /* already closed */ }
    console.error(`refetch: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const selected = sampleRows(candidates, { size: sample, seed });
  if (!selected.length) {
    try { db?.close(); } catch { /* already closed */ }
    console.error("refetch: the selection is empty");
    process.exitCode = 1;
    return;
  }
  // Read the stored tags for the selected rows only: a full scan of local_url_tags would be the
  // largest read of the run and would tell us nothing about rows that are not in the sample.
  try {
    if (db) {
      const hasTags = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_url_tags'").get();
      if (hasTags) {
        const tagsFor = db.prepare("SELECT tag_slug FROM local_url_tags WHERE url_id = ?");
        for (const row of selected) row.existingTags = tagsFor.all(row.id).map((r) => r.tag_slug);
      }
    }
  } catch { /* a DB without the table just has nothing to compare */ }
  try { db?.close(); } catch { /* already closed */ }

  const { tag, resolveRefetchProvider } = await import("../src/adapters/tagging/index.js");
  let resolved;
  try {
    resolved = await resolveRefetchProvider({
      providers: c.tagging?.providers || [],
      wanted: val(a, "--provider", null),
      model: val(a, "--model", c.tagging?.model),
      allowRemote: has(a, "--allow-remote"),
    });
  } catch (err) {
    console.error(`refetch: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  const provider = resolved.provider;
  const model = resolved.model;
  let remoteCalls = 0;
  console.log(`  provider       ${provider.baseUrl}${resolved.remote ? " (remote: --allow-remote)" : " (loopback)"} | model ${model}`);
  const promptFile = val(a, "--prompt", join(__dirname, "..", "config", "prompts", "refetch.md"));
  const prompt = readFileSync(resolve(promptFile), "utf8");
  const vocab = { categories: [], tags: [] };
  try { vocab.categories = JSON.parse(readFileSync(join(__dirname, "..", "config", "categories.json"), "utf8")).categories ?? []; } catch { /* the prompt still runs */ }
  try { const raw = JSON.parse(readFileSync(c.tagging?.vocabFile ?? join(__dirname, "..", "config", "tags.json"), "utf8")); vocab.tags = Array.isArray(raw) ? raw : (raw?.tags ?? []); } catch { /* the model gets no controlled list */ }
  const tagger = async (item) => {
    if (resolved.remote) remoteCalls++;
    const [out] = await tag([item], { provider, model, prompt, vocab });
    if (out?._tagError) throw new Error(out._tagError);
    return { category: out?.category ?? null, subcategory: out?.subcategory ?? null, tags: out?.tags ?? [] };
  };

  const dir = join(c.dataDir, "refetch");
  const checkpointFile = val(a, "--checkpoint", join(dir, `checkpoint-${mode}-seed${seed}.jsonl`));
  const out = val(a, "--out", null);
  const checkpoint = openCheckpoint(resolve(checkpointFile));
  const selectionLabel = mode === "from" ? `file ${from}${onlyStatus ? ` (${onlyStatus} only)` : ""}` : mode === "source" ? `source ${source}` : mode === "flag" ? `tier A flag ${flag}` : "tier A (cull candidates)";
  const sampledLabel = sample == null || sample >= candidates.length
    ? `all ${candidates.length.toLocaleString()}`
    : `sampled ${selected.length.toLocaleString()} of ${candidates.length.toLocaleString()} (seed ${seed})`;

  const startedAt = new Date().toISOString();
  const started = Date.now();
  // The fetch policy runs before every page: a restricted host or a robots-disallowed path is a
  // recorded skip, not a request. The gate reads robots.txt through the same per-host pacer the
  // page uses (runRefetch runs the gate inside the lane), and it is read for the user agent this
  // run sends with, so the rules match the client the host would see.
  const policy = c.fetchPolicy ?? {};
  const gate = createFetchGate({
    cfg: c,
    fetcher: (...args) => globalThis.fetch(...args),
    userAgent: BROWSER_UA,
    maxBytes: policy.robotsMaxBytes ?? 512000,
    timeoutMs,
  });
  const results = await runRefetch(selected, {
    concurrency, perHost, gapMs, retry, backoffAfter, retrySkipped: Boolean(onlyStatus), timeoutMs, maxBytes, maxChars, userAgent: BROWSER_UA, tagger, shouldTag, checkpoint, gate,
    onEach: (row, done, total) => { if (done % 25 === 0 || done === total) process.stderr.write(`  refetched ${done}/${total}\n`); },
  });
  checkpoint.close();
  const finishedAt = new Date().toISOString();
  const summary = summarizeRefetch(results);
  const total = candidates.length;
  const projectedRows = total;
  // Throughput, not a theoretical parallel speed-up: the tagger is one model on one machine, so the
  // honest unit is wall time per fresh row (or the stored per-row cost when this run resumed all of
  // them). Dividing by concurrency assumed the model server scales, which the elapsed time denies.
  const freshRows = selected.length - summary.totals.resumed;
  const perRowMs = freshRows > 0 ? (Date.now() - started) / freshRows : summary.timing.avgRowMs;
  const projectedMs = perRowMs > 0 ? perRowMs * projectedRows : null;
  const projectionBasis = freshRows > 0 ? `measured ${freshRows} fresh rows in this run` : "stored per-row cost from an earlier run";
  const report = {
    kind: "skyhook-refetch",
    version: 1,
    startedAt,
    finishedAt,
    selection: { mode, source: source ?? null, flag: flag ?? null, file: from ? resolve(from) : null, candidates: total, sample: sample == null || sample >= total ? null : sample, seed, selected: selected.length, rowsHash: rowsHash(selected) },
    fetch: { userAgent: BROWSER_UA, timeoutMs, maxBytes, maxChars, concurrency, perHost, gapMs, retry, backoffAfter, retryAfterCapMs: DEFAULT_BACKOFF.retryAfterCapMs },
    policy: {
      respectRobots: policy.respectRobots !== false,
      allowTosRestricted: policy.allowTosRestricted === true,
      restrictedHosts: policy.tosRestrictedHosts ?? [],
      robotsUserAgent: BROWSER_UA,
      robotsMaxBytes: policy.robotsMaxBytes ?? 512000,
    },
    tagger: { provider: provider?.id ?? null, baseUrl: provider?.baseUrl ?? null, model: model ?? null, remote: resolved.remote, remoteCalls, promptFile: resolve(promptFile), checkpoint: resolve(checkpointFile) },
    projection: { perRowMs, basis: projectionBasis, rows: projectedRows, concurrency, hours: projectedMs == null ? null : projectedMs / 3600000 },
    ...summary,
    rows: results.map((row) => ({ id: row.id, url: row.url, finalUrl: row.finalUrl, title: row.title, source: row.source, score: row.score, status: row.status, error: row.error, skipped: row.skipped ?? null, policyStatus: row.policyStatus ?? null, attempts: row.attempts, bytes: row.bytes, chars: row.chars, fetchMs: row.fetchMs, tagMs: row.tagMs, proposal: row.proposal, tagError: row.tagError, existingTags: row.existingTags ?? [], resumed: !!row.resumed, at: row.at })),
  };

  let wrote = null;
  if (out) {
    const path = resolve(out);
    writeRefetchReport(path, report);
    wrote = path;
  }

  if (has(a, "--json")) {
    console.log(JSON.stringify({ ...report, rows: undefined, wrote }, null, 2));
  } else {
    const t = summary.totals;
    const pct = (k, n) => (n ? `${((100 * k) / n).toFixed(1)}%` : "n/a");
    console.log("\nRefetch and re-tag (read-only)");
    console.log(`  selection      ${selectionLabel}, ${sampledLabel}`);
    console.log(`  fetch          full GET, ${concurrency} at a time, ${perHost} per host${gapMs ? ` with a ${gapMs}ms gap` : " with no gap"}, ${retry === 1 ? "1 retry" : `${retry} retries`}, timeout ${timeoutMs}ms, cap ${maxChars} chars`);
    console.log(`  pages          fetched ${t.fetched} | empty ${t.empty} | refused ${t.refused} | failed ${t.failed} (of ${t.total})`);
    console.log(`  policy         skipped by policy: ${t.policySkipped} (tos_restricted ${t.policyTosRestricted}, robots ${t.policyRobots})`);
    const reasons = Object.entries(summary.policyReasons).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    if (reasons.length) console.log(`  policy detail  ${reasons.map(([reason, n]) => `${reason} ${n}`).join(" | ")}${summary.policyReasons.robots_unreachable ? " (robots_unreachable is disallow for this run)" : ""}`);
    console.log(`  back-off       skipped by back-off: ${t.backoffSkipped}${summary.backoffHosts.length ? ` (${summary.backoffHosts.map((h) => `host ${h.host} ${h.skipped}`).join(", ")})` : ""}${backoffAfter ? `; breaker after ${backoffAfter} consecutive 403/429` : ""}`);
    console.log(`  proposals      tagged ${t.tagged} | changed ${t.changed} of ${t.compared} compared | unchanged ${t.unchanged} | no prior tags ${t.noPriorTags} | tag failed ${t.tagFailed} | skipped by rule ${t.tagSkipped}${t.resumed ? ` | resumed ${t.resumed}` : ""}`);
    console.log(`  shares         changed ${pct(t.changed, t.compared)} of rows that had stored tags; ${pct(t.noPriorTags, t.tagged)} of proposals tagged a row that had none`);
    console.log(`  cost           avg row ${summary.timing.avgRowMs.toFixed(0)}ms (fetch ${summary.timing.avgFetchMs.toFixed(0)}ms, tag ${summary.timing.avgTagMs.toFixed(0)}ms); projected ${(perRowMs / 1000).toFixed(2)}s/row (${projectionBasis}); ${projectedRows.toLocaleString()} rows -> ${projectedMs == null ? "n/a" : `${(projectedMs / 3600000).toFixed(1)}h`}`);
    const SHOWN = 8;
    summary.byHost.slice(0, SHOWN).forEach((h, i) => console.log(`  ${(i === 0 ? "per host" : "").padEnd(15)}${h.host} ${h.total.toLocaleString()}: fetched ${h.fetched} | tagged ${h.tagged}`));
    if (summary.byHost.length > SHOWN) console.log(`  ${"".padEnd(15)}+ ${summary.byHost.length - SHOWN} more host(s), all in the report`);
    console.log(`  elapsed        ${((Date.now() - started) / 1000).toFixed(1)}s`);
    console.log(`  remote calls   ${remoteCalls}`);
    if (wrote) console.log(`  wrote          ${wrote}`);
    console.log(`  checkpoint     ${resolve(checkpointFile)}`);
  }
  if (remoteCalls > 0) {
    console.error("refetch: a non-loopback model call was made; this run is local only");
    process.exitCode = 1;
  }
}

// Full-text search over the offline DB (FTS5 BM25; lexical first, no vector dependency).
async function cmdSearch(a) {
  const c = getConfig();
  const limit = parseInt(val(a, "--limit", "20"), 10) || 20;
  const rebuild = has(a, "--rebuild");
  const asJson = has(a, "--json");
  const words = [];
  let skipNext = false;
  for (const arg of a) {
    if (skipNext) { skipNext = false; continue; }
    if (arg === "--limit") { skipNext = true; continue; }
    if (arg.startsWith("--")) continue;
    words.push(arg);
  }
  const query = words.join(" ").trim();
  if (!query) {
    console.error("Usage: skyhook search <query> [--limit N] [--rebuild] [--json]");
    process.exitCode = 1;
    return;
  }
  let db;
  try {
    const { openSearchDb, searchUrls } = await import("../src/core/search.js");
    db = openSearchDb(c.pipeline?.offlineDb);
    const results = searchUrls(db, query, { limit, rebuild });
    if (asJson) {
      console.log(JSON.stringify(results, null, 2));
    } else if (!results.length) {
      console.log("No matches.");
    } else {
      for (const [i, row] of results.entries()) {
        console.log(`${i + 1}. ${row.title || "(no title)"}  [bm25 ${row.score.toFixed(4)}]`);
        console.log(`   ${row.url}`);
      }
    }
  } catch (err) {
    console.error(`Search error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    if (db) db.close();
  }
}

async function cmdServe(a) {
  const port = parseInt(val(a, "--port", "4173"), 10) || 4173;
  // Loopback unless asked otherwise; a non-loopback host needs the shared token
  // and the server refuses before it listens (`src/interfaces/api-server.js`).
  const host = val(a, "--host", "127.0.0.1");
  const { startServer } = await import("../src/interfaces/api-server.js");
  try {
    startServer(port, { host }); // blocks until Ctrl+C
  } catch (err) {
    // A refusal to bind (an open host with no token) is a message, not a stack.
    console.error(`✘ ${err.message}`);
    process.exitCode = 1; // nothing is listening, so the loop empties and exits 1
  }
}

// ── app ─────────────────────────────────────────────────────────────────────
/**
 * `skyhook app` — the GUI in a chromeless window, served by a session this
 * process owns. The port defaults to 0 (a free one) so two projects on one
 * machine never fight over 4173; Ctrl+C is the documented stop, and it closes the
 * session rather than leaving the lock file behind.
 */
async function cmdApp(a) {
  const requested = parseInt(val(a, "--port", "0"), 10);
  const port = Number.isInteger(requested) && requested > 0 ? requested : 0;
  // Both are imported here, not at module scope: `list` and `run` must not pay
  // for a listener or a browser lookup they never use.
  const { startAppSession } = await import("../src/interfaces/app-session.js");
  const { openAppWindow } = await import("../src/interfaces/app-launcher.js");
  try {
    const session = await startAppSession({ port });
    const opened = openAppWindow(session.baseUrl);
    const where = opened.mode === "app" ? "App window" : "Browser";
    console.log(`${where} → ${session.baseUrl}`);
    console.log("Ctrl+C stops the server and releases the session lock.");
    process.once("SIGINT", async () => {
      await session.close();
      process.exit(0);
    });
    // The listener holds the loop open; there is nothing to poll here.
  } catch (err) {
    console.error(`✘ ${err.message}`);
    process.exitCode = 1;
  }
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || has(argv, "--help") || has(argv, "-h")) { usage(); return; }
  const cmd = argv[0];
  const args = argv.slice(1);
  switch (cmd) {
    case "help": args[0] ? helpFor(args[0]) : usage(); break;
    case "list": case "status": cmdList(args); break;
    case "due": cmdDue(args); break;
    case "run": await cmdRun(args); break;
    case "run-due": await cmdRunDue(args); break;
    case "schedule": cmdSchedule(args); break;
    case "enable": cmdEnable(args); break;
    case "disable": cmdDisable(args); break;
    case "history": cmdHistory(args); break;
    case "validate": cmdValidate(args); break;
    case "emit-timer": cmdEmitTimer(args); break;
    case "stats": cmdStats(args); break;
    case "cache": cmdCache(args); break;
case "backup": await cmdBackup(args); break;
    case "sync": await cmdSync(args); break;
    case "push": await cmdPush(args); break;
    case "tag": await cmdTag(args); break;
    case "pull": await cmdPull(args); break;
    case "upload": await cmdUpload(args); break;
    case "promote": await cmdPromote(args); break;
    case "cull": await cmdCull(args); break;
    case "reverify": await cmdReverify(args); break;
    case "refetch": await cmdRefetch(args); break;
  case "import-staged": await cmdImportStaged(args); break;
    case "search": await cmdSearch(args); break;
    case "settings": cmdSettings(args); break;
    case "storage": await cmdStorage(args); break;
    case "init": await cmdInit(args); break;
    case "connect": await cmdConnect(args); break;
    case "tui": await cmdTui(); break;
    case "serve": await cmdServe(args); break;
    case "app": await cmdApp(args); break;
    default:
      console.error(`Unknown command: ${cmd}\n`);
      usage();
      process.exit(2);
  }
}

/**
 * A command that throws answers with its message and exit 1.
 *
 * Without this, `loadConfig`'s `Invalid config …` reaches the top as an unhandled rejection: Node
 * prints a stack, an `UnhandledPromiseRejection` banner and exit 1, and the one line the reader
 * needs is buried in it (#23). `SKYHOOK_DEBUG=1` puts the stack back.
 */
main().catch((err) => {
  console.error(err?.message ?? err);
  if (process.env.SKYHOOK_DEBUG === "1" && err?.stack) console.error(err.stack);
  process.exitCode = 1;
});

