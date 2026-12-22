#!/usr/bin/env node
/**
 * eval-search.mjs - local ~100-query BM25 evaluation before any embedding column.
 *
 * Each sampled row becomes a one-term query from its title/description, and the
 * FTS5 BM25 ranking is scored on whether the source row is in the top k. This is
 * the lexical baseline the research brief asks for before adding a vector column;
 * no network or model is used.
 *
 *   node scripts/eval-search.mjs [--db PATH] [--queries 100] [--k 10] [--json]
 */
import { loadConfig } from "../src/config.js";
import { evaluateSearch, openSearchDb } from "../src/core/search.js";

function val(args, flag, fallback) {
  const i = args.indexOf(flag);
  if (i === -1) return fallback;
  const next = args[i + 1];
  return next && !next.startsWith("--") ? next : fallback;
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: node scripts/eval-search.mjs [--db PATH] [--queries 100] [--k 10] [--json]");
  process.exit(0);
}
const queries = parseInt(val(args, "--queries", "100"), 10) || 100;
const k = parseInt(val(args, "--k", "10"), 10) || 10;
const dbPath = val(args, "--db", null) || loadConfig().pipeline?.offlineDb;
let db;
try {
  db = openSearchDb(dbPath);
  const report = evaluateSearch(db, { queries, k });
  if (args.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`BM25 lexical evaluation (FTS5, no embeddings): ${report.queries} queries, k=${report.k}`);
    console.log(`  hit@${report.k}: ${(report.hitRate * 100).toFixed(1)}%  MRR: ${report.mrr.toFixed(3)}`);
    console.log("No embedding column is added until this baseline is measured against one on the same queries.");
  }
} catch (err) {
  console.error(`eval-search: ${err.message}`);
  process.exitCode = 1;
} finally {
  if (db) db.close();
}
