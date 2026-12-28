/**
 * reverify.js - re-check a set of URLs for liveness, and write nothing but a report.
 *
 * The quality pass judges a URL from its title and description, so `is_broken`, `is_parked` and
 * `is_spam` can record a failed or missing fetch rather than junk. `reverify` is the measurement
 * that tells those apart: for each URL it asks HEAD first, then asks GET for the first kilobyte
 * when HEAD fails or answers 403/405/406/407/429/451/503 (a server that refuses HEAD is not dead),
 * and records the status it saw and the time it saw it.
 *
 * It opens `pipeline.offlineDb` read-only, never touches the storage target, and writes only the
 * file named by `--out` (which may be absent: then it prints and exits). Verdicts are conservative:
 * `alive` is 2xx/3xx, `blocked` is a refusal that implies a live host, `dead` is 404/410 or a
 * hostname that does not resolve, and anything else - a timeout, a TLS failure, a 5xx - is
 * `unknown` rather than a guess.
 */
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { normalizeRules, resolveTables } from "./cull.js";

/** A current desktop Chrome string: some hosts answer a bot token with 403 and this with a page. */
export const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/** Statuses a live host uses to refuse an automated client. Not proof of death. */
export const BLOCKED_STATUSES = new Set([401, 402, 403, 405, 406, 407, 429, 451, 503, 999]);

/** The flags `--flag` may name, plus `score` for `quality_score <= tierA.scoreAtMost`. */
export const FLAG_CHOICES = ["broken", "parked", "spam", "score"];

export const MAX_BODY_BYTES = 1024;

/** The pace a probe runs at unless a caller says otherwise: one request per host, 250 ms apart. */
export const DEFAULT_PACE = { perHost: 1, gapMs: 250 };

/** How many extra tries a transport failure gets by default. */
export const DEFAULT_RETRY = 1;

/** The politeness key: a hostname, never a path, so two pages on one site share a lane. */
export function hostOf(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host || "(invalid)";
  } catch {
    return "(invalid)";
  }
}

/**
 * One lane per hostname: at most `perHost` requests in flight to it, and at least `gapMs` between the
 * starts of two. A sweep of 90 hosts still fills its concurrency across lanes; a sweep of three hosts
 * stops hitting each of them with four connections at once, which is where the 429s came from.
 */
export function createPacer({ perHost = DEFAULT_PACE.perHost, gapMs = DEFAULT_PACE.gapMs, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const lanes = new Map();
  function laneOf(host) {
    let lane = lanes.get(host);
    if (!lane) {
      lane = { free: Math.max(1, perHost), queue: [], lastStart: -Infinity };
      lanes.set(host, lane);
    }
    return lane;
  }
  async function run(host, task) {
    const lane = laneOf(host);
    if (lane.free > 0) lane.free--;
    else await new Promise((resolve) => lane.queue.push(resolve));
    try {
      const wait = lane.lastStart + gapMs - now();
      if (wait > 0) await sleep(wait);
      lane.lastStart = now();
      return await task();
    } finally {
      const next = lane.queue.shift();
      if (next) next();
      else lane.free++;
    }
  }
  return { run, laneOf };
}

export function clampInt(value, fallback, name, min, max) {
  const n = value == null || value === "" ? fallback : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number ${min}..${max} (got ${JSON.stringify(value)})`);
  }
  return n;
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

/** Every id that a person touched, over the tables the rules protect. */
export function protectedIds(db, rules) {
  const ids = new Set();
  for (const table of rules.protect.userTables) {
    for (const row of db.prepare(`SELECT url_id FROM ${table} WHERE url_id IS NOT NULL`).all()) ids.add(row.url_id);
  }
  return ids;
}

function normalizeRow(row) {
  return {
    id: row.id,
    url: row.url,
    title: row.title ?? null,
    source: row.source ?? null,
    score: row.quality_score ?? null,
    flags: {
      is_broken: row.is_broken === 1,
      is_parked: row.is_parked === 1,
      is_spam: row.is_spam === 1,
      is_thin: row.is_thin === 1,
    },
  };
}

/**
 * Choose the rows to re-check. Read-only.
 *
 * modes:
 *   tierA  - the cull plan's candidate set (in scope, a quality row, tier A, no user data)
 *   flag   - the tier A set narrowed to one flag (or to `score`: score <= scoreAtMost)
 *   source - every active, non-staged row from one source (LEFT JOIN: unassessed rows allowed)
 */
export function selectRows({ db, rules, mode = "tierA", source = null, flag = null }) {
  const tables = resolveTables(db, rules);
  const cols = columnsOf(db, tables.urls);
  const scope = cols.has("is_staged")
    ? "u.is_staged = 0 AND COALESCE(u.inactive, 0) = 0"
    : "COALESCE(u.inactive, 0) = 0";
  const select = `u.id, u.url, u.title, ${cols.has("source") ? "u.source" : "NULL"} AS source,
                  q.quality_score, q.is_parked, q.is_spam, q.is_broken, q.is_thin`;

  if (mode === "source") {
    const where = [scope];
    const params = [];
    if (source) { where.push("u.source = ?"); params.push(source); }
    const rows = db.prepare(
      `SELECT ${select} FROM ${tables.urls} u
         LEFT JOIN ${tables.quality} q ON q.url_id = u.id
        WHERE ${where.join(" AND ")}
        ORDER BY u.id`,
    ).all(...params);
    return rows.map(normalizeRow);
  }

  if (mode !== "tierA" && mode !== "flag") throw new Error(`reverify: unknown selection mode ${JSON.stringify(mode)}`);
  const flags = rules.tierA.flags.map((f) => `q.${f} = 1`);
  let predicate;
  let params = [];
  if (mode === "tierA") {
    predicate = `(q.quality_score <= ?${flags.length ? ` OR ${flags.join(" OR ")}` : ""})`;
    params = [rules.tierA.scoreAtMost];
  } else if (flag === "score") {
    predicate = "q.quality_score <= ?";
    params = [rules.tierA.scoreAtMost];
  } else {
    const column = `is_${flag}`;
    if (!FLAG_CHOICES.includes(flag) || !rules.tierA.flags.includes(column)) {
      throw new Error(`reverify: --flag may name ${FLAG_CHOICES.join(", ")} (got ${JSON.stringify(flag)})`);
    }
    predicate = `q.${column} = 1`;
  }
  const rows = db.prepare(
    `SELECT ${select} FROM ${tables.urls} u
       JOIN ${tables.quality} q ON q.url_id = u.id
      WHERE ${scope} AND ${predicate}
      ORDER BY u.id`,
  ).all(...params);
  const protect = protectedIds(db, rules);
  return rows.filter((r) => !protect.has(r.id)).map(normalizeRow);
}

/** Rows from a file: a reverify report (`rows[].url`), a JSON array, or one URL per line. */
export function rowsFromFile(file) {
  const text = readFileSync(file, "utf8");
  let values;
  try {
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.rows)) values = parsed.rows.map((r) => (typeof r === "string" ? r : r.url));
    else if (Array.isArray(parsed)) values = parsed.map((r) => (typeof r === "string" ? r : r.url));
    else if (typeof parsed === "string") values = [parsed];
    else throw new Error("the JSON is not a reverify report or an array of URLs");
  } catch (err) {
    if (err.message.startsWith("the JSON")) throw err;
    values = text.split(/\r?\n/);
  }
  const seen = new Set();
  const rows = [];
  for (const value of values) {
    const url = String(value ?? "").trim();
    if (!url || url.startsWith("#") || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    rows.push({ id: null, url, title: null, source: "(file)", score: null, flags: {} });
  }
  return rows;
}

function hashOf(seed, id) {
  return createHash("sha256").update(`${seed}:${id}`).digest("hex");
}

/**
 * A uniform sample of `size` rows, decided by `sha256(seed:id)` rather than by row order, so the
 * same seed picks the same rows from the same DB on any machine. A `size` at or above the row
 * count keeps every row.
 */
export function sampleRows(rows, { size = null, seed = 0 } = {}) {
  if (size == null || size >= rows.length) return [...rows];
  const ranked = rows
    .map((row) => ({ row, key: hashOf(seed, row.id ?? row.url) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return ranked.slice(0, size).map((x) => x.row);
}

/** A hash over the selected rows, so a report names exactly the set it measured. */
export function rowsHash(rows) {
  return createHash("sha256").update(rows.map((r) => r.url).join("\n")).digest("hex");
}

/** Map a final HTTP status to a verdict. Conservative on purpose: no 5xx is called dead. */
export function classifyStatus(status) {
  if (status == null) return "unknown";
  if (status >= 200 && status <= 399) return "alive";
  if (BLOCKED_STATUSES.has(status)) return "blocked";
  if (status === 404 || status === 410) return "dead";
  return "unknown";
}

function errorCode(err) {
  if (!err) return "ERROR";
  const code = err.code ?? err.cause?.code;
  if (code) return String(code);
  if (err.name === "AbortError" || err.name === "TimeoutError" || /abort|timeout/i.test(err.message ?? "")) {
    return "TIMEOUT";
  }
  return String(err.name ?? "ERROR");
}

async function once(fetchImpl, method, url, { userAgent, timeoutMs, maxBytes }) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  const headers = {
    "User-Agent": userAgent,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };
  if (method === "GET") headers.Range = `bytes=0-${Math.max(0, maxBytes - 1)}`;
  try {
    const res = await fetchImpl(url, { method, headers, redirect: "follow", signal: controller.signal, cache: "no-store" });
    let bytesRead = 0;
    if (method === "GET" && res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      try {
        const chunk = await reader.read();
        bytesRead = chunk?.value?.byteLength ?? 0;
      } catch { /* the headers already answered; a stalled body is not a dead page */ }
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    return { status: res.status, finalUrl: res.url || url, error: null, elapsedMs: Date.now() - started, bytesRead };
  } catch (err) {
    return { status: null, finalUrl: null, error: errorCode(err), elapsedMs: Date.now() - started, bytesRead: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/** Transport failures worth one more try: a reset, a refusal, a stall - not a name that is absent. */
export const RETRYABLE_ERRORS = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "TIMEOUT"]);

/**
 * One method, with a bounded retry for a transport failure. The 300-row sample recorded 15
 * `unknown` verdicts, 8 of them resets from one host, and a single retry separates a flaky socket
 * from a page nobody can reach. A status answer is never retried, and neither is `ENOTFOUND`.
 */
async function attempt(fetchImpl, method, url, { userAgent, timeoutMs, maxBytes, retry = DEFAULT_RETRY, retryDelayMs = 500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const tries = Math.max(0, Number.isInteger(retry) ? retry : DEFAULT_RETRY) + 1;
  let result = null;
  for (let n = 1; n <= tries; n++) {
    result = await once(fetchImpl, method, url, { userAgent, timeoutMs, maxBytes });
    const last = n === tries || result.status != null || !RETRYABLE_ERRORS.has(result.error);
    if (last) return { ...result, attempts: n };
    await sleep(retryDelayMs * n);
  }
  return { ...result, attempts: tries };
}

/** A hostname that does not resolve is dead; any other transport failure stays unknown. */
export function verdictFor(attempted) {
  if (attempted.status != null) return classifyStatus(attempted.status);
  if (attempted.error === "ENOTFOUND") return "dead";
  return "unknown";
}

/**
 * Probe one URL. HEAD first; GET of a few bytes when HEAD is not alive, because a 403/405/429 to
 * HEAD is a refusal, not a death. The GET verdict wins when it has one; the HEAD status is the
 * fallback; two transport failures leave `unknown`.
 */
export async function probeUrl(url, opts = {}) {
  const settings = {
    fetchImpl: opts.fetchImpl ?? fetch,
    userAgent: opts.userAgent ?? BROWSER_UA,
    timeoutMs: opts.timeoutMs ?? 10000,
    maxBytes: opts.maxBytes ?? MAX_BODY_BYTES,
    retry: opts.retry ?? DEFAULT_RETRY,
    retryDelayMs: opts.retryDelayMs ?? 500,
    sleep: opts.sleep,
  };
  const at = new Date().toISOString();
  const started = Date.now();
  const head = await attempt(settings.fetchImpl, "HEAD", url, settings);
  const headVerdict = verdictFor(head);
  let get = null;
  let getVerdict = null;
  let verdict = headVerdict;
  let method = "HEAD";
  let finalStatus = head.status;

  if (headVerdict !== "alive") {
    get = await attempt(settings.fetchImpl, "GET", url, settings);
    getVerdict = verdictFor(get);
    if (getVerdict !== "unknown") {
      verdict = getVerdict;
      method = "GET";
      finalStatus = get.status;
    } else if (head.status == null) {
      verdict = "unknown";
      method = "none";
      finalStatus = null;
    }
  }

  return {
    url,
    at,
    elapsedMs: Date.now() - started,
    verdict,
    finalStatus,
    finalMethod: method,
    headStatus: head.status,
    headError: head.error,
    getStatus: get?.status ?? null,
    getError: get?.error ?? null,
    attempts: head.attempts + (get?.attempts ?? 0),
    finalUrl: get?.finalUrl ?? head.finalUrl ?? null,
    bytesRead: get?.bytesRead ?? 0,
  };
}

/**
 * Probe every row at a small fixed concurrency, preserving the selected order in the result. Each
 * request is handed to its host's lane, so `perHost` and `gapMs` bound how hard one site is hit.
 */
export async function runProbes(rows, opts = {}) {
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, rows.length || 1));
  const pacer = createPacer({
    perHost: Math.max(1, Math.min(opts.perHost ?? DEFAULT_PACE.perHost, 16)),
    gapMs: Math.max(0, opts.gapMs ?? DEFAULT_PACE.gapMs),
    now: opts.now,
    sleep: opts.sleep,
  });
  const results = new Array(rows.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= rows.length) return;
      const row = rows[index];
      const probe = await pacer.run(hostOf(row.url), () => probeUrl(row.url, opts));
      results[index] = { ...row, ...probe };
      if (opts.onEach) opts.onEach(results[index], index + 1, rows.length);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

function emptyBucket() {
  return { total: 0, alive: 0, blocked: 0, dead: 0, unknown: 0 };
}

/** Counts overall and within each flag the quality row carries, plus the final-status histogram. */
export function summarize(results, { scoreAtMost = 2 } = {}) {
  const totals = emptyBucket();
  const byFlag = {
    is_broken: emptyBucket(),
    is_parked: emptyBucket(),
    is_spam: emptyBucket(),
    score_at_most: emptyBucket(),
  };
  const byStatus = {};
  const hosts = new Map();
  for (const row of results) {
    totals.total++;
    totals[row.verdict] = (totals[row.verdict] ?? 0) + 1;
    if (row.finalStatus != null) byStatus[row.finalStatus] = (byStatus[row.finalStatus] ?? 0) + 1;
    const host = hostOf(row.url ?? "");
    if (!hosts.has(host)) hosts.set(host, emptyBucket());
    const bucket = hosts.get(host);
    bucket.total++;
    bucket[row.verdict] = (bucket[row.verdict] ?? 0) + 1;
    const hits = [];
    for (const flag of ["is_broken", "is_parked", "is_spam"]) if (row.flags?.[flag]) hits.push(flag);
    if (row.score != null && row.score <= scoreAtMost) hits.push("score_at_most");
    for (const key of hits) {
      byFlag[key].total++;
      byFlag[key][row.verdict] = (byFlag[key][row.verdict] ?? 0) + 1;
    }
  }
  // Largest host first, then by name, so a table of the top few is stable between runs.
  const byHost = [...hosts.entries()]
    .map(([host, bucket]) => ({ host, ...bucket }))
    .sort((a, b) => b.total - a.total || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  return { totals, byFlag, byStatus, byHost };
}

/** Wilson score interval for a proportion, so a 300-row sample does not claim more than it knows. */
export function wilson(k, n, z = 1.96) {
  if (!n) return { low: 0, high: 0 };
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { low: Math.max(0, (centre - spread) / denom), high: Math.min(1, (centre + spread) / denom) };
}

/** The default rules, exported so the CLI and a test agree on the score cut. */
export function defaultRules() {
  return normalizeRules({});
}
