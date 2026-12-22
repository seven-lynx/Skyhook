/**
 * dedupe.js - a compare key apart from the fetch URL, plus tiered duplicate flags.
 *
 * `urlKey()` applies conservative RFC 3986 syntax normalization and sorts query
 * arguments so two spellings compare equal; it never changes the URL a seeder
 * fetched. Site policy (forcing HTTPS, stripping `www`, removing tracking
 * parameters) stays a separate local transform (`normaliseUrl` in seed.js).
 *
 * Duplicate detection is tiered and advisory:
 *   1. `url_key`  - canonical compare key
 *   2. `content_hash` - SHA-256 of normalized title + description
 *   3. `simhash`  - 64-bit SimHash candidate generator (Hamming <= 3), recorded
 *      as `duplicate_of` for curation rather than silently merging rows
 *
 * The fields live in a `url_dedupe` sidecar table beside `known_urls` in the
 * local known-URLs database, so the user's `urls` column map never changes.
 */
import { createHash } from "crypto";

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

function normalisePercent(text) {
  return String(text ?? "").replace(/%([0-9a-fA-F]{2})/g, (match, hex) => {
    const code = parseInt(hex, 16);
    if (code < 0x80) {
      const ch = String.fromCharCode(code);
      if (UNRESERVED.test(ch)) return ch;
    }
    return `%${hex.toUpperCase()}`;
  });
}

/**
 * RFC 3986 syntax normalization for comparison only.
 *
 * Lowercases scheme/host (already done by URL), removes default ports, resolves
 * dot-segments, decodes unreserved percent-encodings, uppercases the rest, drops
 * the fragment, and sorts query arguments by name then value. It does not force
 * a scheme, strip `www`, drop tracking parameters, or remove a trailing slash.
 */
export function urlKey(raw) {
  const input = String(raw ?? "").trim();
  if (!input) return null;
  let u;
  try {
    u = new URL(input);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;

  const path = normalisePercent(u.pathname);
  const pairs = [];
  const query = u.search.startsWith("?") ? u.search.slice(1) : u.search;
  if (query) {
    for (const part of query.split("&")) {
      if (part === "") continue;
      const eq = part.indexOf("=");
      if (eq === -1) pairs.push([normalisePercent(part), "", false]);
      else pairs.push([normalisePercent(part.slice(0, eq)), normalisePercent(part.slice(eq + 1)), true]);
    }
    pairs.sort((a, b) => {
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
      if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
      return Number(a[2]) - Number(b[2]);
    });
  }
  const search = pairs.length
    ? "?" + pairs.map(([k, v, hasEq]) => (hasEq ? `${k}=${v}` : k)).join("&")
    : "";
  const userinfo = u.username || u.password
    ? `${u.username}${u.password ? `:${u.password}` : ""}@`
    : "";

  // The URL parser already lowercases the host, removes default ports and
  // resolves dot-segments; keep its authority spelling.
  return `${u.protocol}//${userinfo}${u.host}${path}${search}`;
}

export function normaliseText(value) {
  return String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
}

/** SHA-256 of normalized title + newline + description. Null when both are empty. */
export function contentHash(row) {
  const source = typeof row === "string" ? row : row ?? {};
  const title = typeof row === "string" ? "" : normaliseText(source.title);
  const description = typeof row === "string" ? normaliseText(row) : normaliseText(source.description);
  if (!title && !description) return null;
  return createHash("sha256").update(`${title}\n${description}`).digest("hex");
}

function tokensOf(text) {
  return normaliseText(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * 64-bit SimHash over k-shingles (default k=5) as a candidate generator only.
 * Returns 16 hex characters, or null for text with no tokens.
 */
export function simhash64(text, { shingles = 5 } = {}) {
  const tokens = tokensOf(text);
  if (tokens.length === 0) return null;
  const features = [];
  if (tokens.length < shingles) {
    features.push(...tokens);
  } else {
    for (let i = 0; i + shingles <= tokens.length; i++) {
      features.push(tokens.slice(i, i + shingles).join(" "));
    }
  }
  const weights = new Array(64).fill(0);
  for (const feature of features) {
    const digest = createHash("sha256").update(feature).digest();
    const hash = digest.readBigUInt64BE(0);
    for (let i = 0; i < 64; i++) {
      weights[i] += ((hash >> BigInt(i)) & 1n) === 1n ? 1 : -1;
    }
  }
  let out = 0n;
  for (let i = 0; i < 64; i++) {
    if (weights[i] > 0) out |= 1n << BigInt(i);
  }
  return out.toString(16).padStart(16, "0");
}

export function hamming64(a, b) {
  if (!a || !b) return 64;
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let count = 0;
  while (x !== 0n) {
    x &= x - 1n;
    count++;
  }
  return count;
}

function simhashBlocks(hex) {
  return [0, 1, 2, 3].map((i) => hex.slice(i * 4, (i + 1) * 4));
}

/** The three dedupe fields for one row; `url_key` is null for unparseable URLs. */
export function dedupeFields(row) {
  const url_key = urlKey(row?.url);
  const content_hash = contentHash(row);
  const simhash = simhash64(`${normaliseText(row?.title)}\n${normaliseText(row?.description)}`);
  return { url_key, content_hash, simhash };
}

/**
 * Annotate rows with their keys and duplicate flags without merging near-dups.
 *
 * Exact duplicates (same `url_key` or same `content_hash`) get `duplicate_of`
 * and `duplicate_tier`; a near-duplicate found through a SimHash block gets the
 * same fields with tier `simhash` and stays in the returned list for curation.
 */
export function annotateDuplicates(rows, { nearDupHamming = 3 } = {}) {
  const byKey = new Map();
  const byContent = new Map();
  const byBlock = new Map();
  const out = [];
  for (const input of rows) {
    const row = { ...input, ...dedupeFields(input) };
    let winner = null;
    let tier = null;
    if (row.url_key && byKey.has(row.url_key)) {
      winner = byKey.get(row.url_key);
      tier = "url_key";
    } else if (row.content_hash && byContent.has(row.content_hash)) {
      winner = byContent.get(row.content_hash);
      tier = "content_hash";
    } else if (row.simhash) {
      const candidates = new Set();
      for (const block of simhashBlocks(row.simhash)) {
        for (const candidate of byBlock.get(block) ?? []) candidates.add(candidate);
      }
      for (const candidate of candidates) {
        if (hamming64(row.simhash, candidate.simhash) <= nearDupHamming) {
          winner = candidate;
          tier = "simhash";
          break;
        }
      }
    }
    if (winner) {
      row.duplicate_of = winner.url;
      row.duplicate_tier = tier;
    } else {
      if (row.url_key) byKey.set(row.url_key, row);
      if (row.content_hash) byContent.set(row.content_hash, row);
      if (row.simhash) {
        for (const block of simhashBlocks(row.simhash)) {
          if (!byBlock.has(block)) byBlock.set(block, []);
          byBlock.get(block).push(row);
        }
      }
    }
    out.push(row);
  }
  return out;
}

/** True when the row is an exact duplicate of an earlier row (not a near-dup). */
export function isExactDuplicate(row) {
  return row?.duplicate_tier === "url_key" || row?.duplicate_tier === "content_hash";
}

/** Create the `url_dedupe` sidecar beside `known_urls`; additive and idempotent. */
export function ensureDedupeSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS url_dedupe (
    url TEXT PRIMARY KEY,
    url_key TEXT NOT NULL,
    content_hash TEXT,
    simhash TEXT,
    duplicate_of TEXT,
    duplicate_tier TEXT,
    updated_at TEXT
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_url_dedupe_key ON url_dedupe(url_key)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_url_dedupe_content ON url_dedupe(content_hash)");
}

export function prepareDedupeUpsert(db) {
  return db.prepare(`INSERT INTO url_dedupe
    (url, url_key, content_hash, simhash, duplicate_of, duplicate_tier, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(url) DO UPDATE SET
      url_key = excluded.url_key,
      content_hash = COALESCE(excluded.content_hash, url_dedupe.content_hash),
      simhash = COALESCE(excluded.simhash, url_dedupe.simhash),
      duplicate_of = COALESCE(excluded.duplicate_of, url_dedupe.duplicate_of),
      duplicate_tier = COALESCE(excluded.duplicate_tier, url_dedupe.duplicate_tier),
      updated_at = excluded.updated_at`);
}

export function runDedupeUpsert(stmt, row, fields = dedupeFields(row), now = new Date().toISOString()) {
  if (!fields.url_key) return;
  stmt.run(
    row.url,
    fields.url_key,
    fields.content_hash ?? null,
    fields.simhash ?? null,
    row.duplicate_of ?? null,
    row.duplicate_tier ?? null,
    now,
  );
}

/** Convenience for one row (tests, low-volume callers). */
export function upsertDedupeRow(db, row) {
  ensureDedupeSchema(db);
  runDedupeUpsert(prepareDedupeUpsert(db), row);
}
