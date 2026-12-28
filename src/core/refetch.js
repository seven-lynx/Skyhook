/**
 * refetch.js - read the page behind a row again, ask the tagger again, and write only a side report.
 *
 * `reverify` measures liveness from headers; this measures the page. A tier A row can be judged from
 * a title and a description that the fetch never confirmed, so `refetch` downloads the page, turns
 * it into text, and asks the configured model to tag that text. It is the heavier, slower sibling of
 * `reverify` and it is built for a run that lasts many hours: every finished row is appended to a
 * JSONL checkpoint before the next one starts, so a kill is a pause and a restart resumes where the
 * checkpoint ends.
 *
 * It opens `pipeline.offlineDb` read-only and writes only the checkpoint and the report. It never
 * updates a tag, an attribute or a quality row: a proposal is a report, not an apply.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "fs";
import { dirname } from "path";
import { BROWSER_UA, DEFAULT_PACE, DEFAULT_RETRY, RETRYABLE_ERRORS, createPacer, hostOf, rowsFromFile } from "./reverify.js";

/** The defaults a run uses unless a caller says otherwise. */
export const DEFAULT_REFETCH = { timeoutMs: 15000, maxBytes: 512 * 1024, maxChars: 6000 };

/**
 * One host that answers 403 or 429 this many times running is not asked again: five absorbs a
 * transient refusal without costing more than four extra requests, and the measured sweeps show a
 * refusing host answers the same status on nearly every row, so the fifth answer is as good as the
 * five hundredth. A Retry-After longer than the cap is obeyed only as far as the cap.
 */
export const DEFAULT_BACKOFF = { after: 5, retryAfterCapMs: 60000 };

/** The outcome classes `--only-status` may select from an earlier report. */
export const ONLY_STATUS_CHOICES = ["skipped", "refused", "failed"];

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", hellip: "...",
  rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', copy: "(c)", reg: "(r)", trade: "(tm)", middot: "-",
};

/** Named and numeric entities decoded once; an unknown entity is left as it was written. */
export function decodeEntities(text) {
  return String(text ?? "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[body.toLowerCase()] ?? match;
  });
}

/**
 * Page text without markup: scripts, styles and svg go first, a block boundary becomes a newline,
 * every remaining tag becomes a space, entities are decoded, and runs of whitespace collapse.
 */
export function htmlToText(html) {
  return decodeEntities(
    String(html ?? "")
      .replace(/<script\b[\s\S]*?<\/script[^>]*>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style[^>]*>/gi, " ")
      .replace(/<noscript\b[\s\S]*?<\/noscript[^>]*>/gi, " ")
      .replace(/<svg\b[\s\S]*?<\/svg[^>]*>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/[ \t\f\v]+/g, " ")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n"),
  ).trim();
}

/** The document title, decoded, or null when the page carries none. */
export function titleOf(html) {
  const match = String(html ?? "").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? decodeEntities(match[1]).replace(/\s+/g, " ").trim() || null : null;
}

function codeOf(err) {
  const code = err?.code ?? err?.cause?.code;
  if (code) return String(code);
  if (err?.name === "AbortError" || err?.name === "TimeoutError" || /abort|timeout/i.test(err?.message ?? "")) return "TIMEOUT";
  return String(err?.name ?? "ERROR");
}

/**
 * A Retry-After header is seconds or an HTTP date; either becomes milliseconds, and anything else
 * becomes null so the answer is treated as a plain refusal rather than a wait of no known length.
 */
export function retryAfterMsOf(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const seconds = Number(text);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.round(seconds * 1000) : null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/** Read at most `maxBytes` of a body, so a huge page cannot hold a long run's memory. */
async function readCapped(res, maxBytes) {
  const chunks = [];
  let bytes = 0;
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(Buffer.from(value));
      bytes += value.byteLength;
      if (bytes >= maxBytes) {
        try { await reader.cancel(); } catch { /* already closed */ }
        break;
      }
    }
  } else {
    const buffer = Buffer.from(await res.arrayBuffer());
    chunks.push(buffer.subarray(0, maxBytes));
    bytes = Math.min(buffer.length, maxBytes);
  }
  return { buffer: Buffer.concat(chunks), bytes };
}

/**
 * One page, full GET, with the same bounded retry as `reverify`: a transport failure that says
 * nothing about the page is tried once more, and a status answer is never retried.
 */
export async function fetchPage(url, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REFETCH.timeoutMs;
  const maxBytes = opts.maxBytes ?? DEFAULT_REFETCH.maxBytes;
  const maxChars = opts.maxChars ?? DEFAULT_REFETCH.maxChars;
  const retry = Number.isInteger(opts.retry) ? opts.retry : DEFAULT_RETRY;
  const retryDelayMs = opts.retryDelayMs ?? 500;
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const tries = Math.max(0, retry) + 1;
  let last = null;

  for (let attempt = 1; attempt <= tries; attempt++) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers: {
          "User-Agent": opts.userAgent ?? BROWSER_UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        redirect: "follow",
        signal: controller.signal,
        cache: "no-store",
      });
      const { buffer, bytes } = await readCapped(res, maxBytes);
      const html = buffer.toString("utf8");
      // A 4xx/5xx body is a refusal page, not the page behind the URL: keep no text to tag.
      const text = res.status >= 400 ? "" : htmlToText(html).slice(0, maxChars);
      return {
        at: new Date().toISOString(),
        status: res.status,
        finalUrl: res.url || url,
        error: null,
        attempts: attempt,
        elapsedMs: Date.now() - started,
        bytes,
        chars: text.length,
        title: titleOf(html),
        text,
        retryAfterMs: res.status === 429 ? retryAfterMsOf(res.headers?.get?.("retry-after")) : null,
      };
    } catch (err) {
      const error = codeOf(err);
      last = {
        at: new Date().toISOString(),
        status: null,
        finalUrl: null,
        error,
        attempts: attempt,
        elapsedMs: Date.now() - started,
        bytes: 0,
        chars: 0,
        title: null,
        text: "",
        retryAfterMs: null,
      };
      if (attempt === tries || !RETRYABLE_ERRORS.has(error)) return last;
      await sleep(retryDelayMs * attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  return last;
}

/** The key a checkpoint row is found by: the row id, or the URL when a `--from` list has no id. */
export function keyOf(row) {
  return row?.id != null ? String(row.id) : String(row?.url ?? "");
}

/**
 * An append-only checkpoint. A torn last line (a kill mid-write) is ignored on read, and every good
 * line is `fsync`ed before the next URL starts, so a restart never re-buys work it already paid for.
 */
export function openCheckpoint(file) {
  const rows = new Map();
  if (file && existsSync(file)) {
    const text = readFileSync(file, "utf8");
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record && (record.id != null || record.url)) rows.set(keyOf(record), record);
      } catch { /* a torn write is a row not yet done */ }
    }
  }
  if (file) mkdirSync(dirname(file), { recursive: true });
  const fd = file ? openSync(file, "a") : null;
  // A kill mid-write leaves a partial last line. Terminate it, or the next record would be appended
  // onto that fragment and the resumed line would be unreadable too.
  if (fd) {
    try {
      const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (existing && !existing.endsWith("\n")) writeSync(fd, "\n");
    } catch { /* an unreadable tail is treated as absent */ }
  }
  return {
    file: file ?? null,
    rows,
    has(row) { return rows.has(keyOf(row)); },
    append(record) {
      if (!fd) return;
      const buffer = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
      try {
        // Write, then fsync, on the same descriptor: a row is durable before the next URL starts.
        let offset = 0;
        while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset);
        fsyncSync(fd);
      } catch (err) {
        // A checkpoint that cannot be written ends the run: continuing would claim work that a
        // restart would have to buy again.
        throw new Error(`checkpoint write failed: ${err.message}`);
      }
      rows.set(keyOf(record), record);
    },
    close() { if (fd) { try { closeSync(fd); } catch { /* already closed */ } } },
  };
}

/**
 * One circuit per host. A refusal without a Retry-After counts toward opening it; a 429 that names
 * a wait is obeyed instead - the caller sleeps that long, capped - and the run of refusals restarts,
 * so a host asking to be left alone is slowed rather than written off. Any other answer closes the
 * run. `countSkip` counts the rows the open circuit left unrequested, per host, for the summary.
 */
export function createHostBreaker({ after = DEFAULT_BACKOFF.after, retryAfterCapMs = DEFAULT_BACKOFF.retryAfterCapMs, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const hosts = new Map();
  const stateOf = (host) => {
    let state = hosts.get(host);
    if (!state) {
      state = { consecutive: 0, open: false, skipped: 0 };
      hosts.set(host, state);
    }
    return state;
  };
  return {
    after,
    isOpen(host) { return stateOf(host).open; },
    /** Record one status answer; returns the wait actually taken, or null. */
    async record(host, status, retryAfterMs = null) {
      const state = stateOf(host);
      if (status !== 403 && status !== 429) {
        state.consecutive = 0;
        return null;
      }
      if (status === 429 && retryAfterMs != null) {
        state.consecutive = 0;
        const wait = Math.min(Math.max(0, retryAfterMs), retryAfterCapMs);
        await sleep(wait);
        return wait;
      }
      state.consecutive++;
      if (!state.open && state.consecutive >= after) state.open = true;
      return null;
    },
    countSkip(host) { stateOf(host).skipped++; },
    openHosts() {
      return [...hosts.entries()]
        .filter(([, state]) => state.skipped > 0)
        .map(([host, state]) => ({ host, skipped: state.skipped }))
        .sort((a, b) => b.skipped - a.skipped || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
    },
  };
}

/** What a recorded row's outcome is called by `--only-status`. */
export function outcomeOf(record) {
  if (record?.skipped) return "skipped";
  if (record?.status != null) return record.status >= 200 && record.status < 300 ? "fetched" : "refused";
  return "failed";
}

/**
 * Rows from a `refetch` report, optionally only those whose outcome names one class. The second
 * pass after a back-off is `--from report.json --only-status skipped`, so the filter reads the
 * report's recorded outcome; a plain URL list or array still goes through `rowsFromFile`, but a
 * status filter over a file with no outcomes is refused rather than guessed at.
 */
export function rowsFromReport(file, onlyStatus = null) {
  if (!onlyStatus) return rowsFromFile(file);
  const text = readFileSync(file, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`--only-status needs a refetch report (JSON with a rows array) that records each outcome, not ${file}`);
  }
  const list = Array.isArray(parsed?.rows) ? parsed.rows : null;
  if (!list) throw new Error(`--only-status needs a refetch report (JSON with a rows array) that records each outcome, not ${file}`);
  const seen = new Set();
  const rows = [];
  for (const item of list) {
    const record = typeof item === "string" ? { url: item } : item;
    const url = String(record?.url ?? "").trim();
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    if (outcomeOf(record) !== onlyStatus) continue;
    seen.add(url);
    rows.push({ id: record.id ?? null, url, title: record.title ?? null, source: "(file)", score: record.score ?? null, flags: {} });
  }
  return rows;
}

/**
 * Fetch and tag every selected row, preserving selection order. A row already in the checkpoint is
 * reused, not fetched again. `gate` is the fetch policy (`createFetchGate`): it runs inside the
 * same per-host lane as the page request, and a refusal is recorded as a policy skip instead of a
 * fetch, so a restricted row or a robots-disallowed path costs no request and a resume does not ask
 * again. A host that answers 403 or 429 `backoffAfter` times running opens a per-host circuit: its
 * remaining rows cost no request and are recorded as `skipped: "host-backoff"`, which a later
 * `--only-status skipped` pass re-runs (`retrySkipped`). `tagger` receives
 * `{ id, url, title, description, content }` and returns `{ category, subcategory, tags }`; a throw
 * is recorded per row and never ends the run.
 */
export async function runRefetch(rows, opts = {}) {
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, rows.length || 1));
  const pacer = createPacer({
    perHost: Math.max(1, Math.min(opts.perHost ?? DEFAULT_PACE.perHost, 16)),
    gapMs: Math.max(0, opts.gapMs ?? DEFAULT_PACE.gapMs),
    now: opts.now,
    sleep: opts.sleep,
  });
  const checkpoint = opts.checkpoint ?? null;
  const breaker = createHostBreaker({
    after: opts.backoffAfter ?? DEFAULT_BACKOFF.after,
    retryAfterCapMs: opts.retryAfterCapMs ?? DEFAULT_BACKOFF.retryAfterCapMs,
    sleep: opts.sleep,
  });
  const results = new Array(rows.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= rows.length) return;
      const row = rows[index];
      const prior = checkpoint?.rows.get(keyOf(row));
      // A second pass asks for the rows an open circuit left unrequested; a policy skip is a
      // decision, not a lost row, so it stays skipped on any pass.
      const retryable = opts.retrySkipped === true && prior?.skipped === "host-backoff";
      if (prior && !retryable) {
        results[index] = { ...row, ...prior, resumed: true };
        opts.onEach?.(results[index], index + 1, rows.length);
        continue;
      }
      const started = Date.now();
      const host = hostOf(row.url);
      if (opts.gate) {
        // The robots.txt read is a request to the same host, so it takes the same lane and gap.
        const verdict = await pacer.run(host, () => opts.gate(row.url));
        if (!verdict?.allowed) {
          const skipped = verdict?.reason ?? "policy";
          const record = {
            id: row.id ?? null,
            at: new Date().toISOString(),
            url: row.url,
            finalUrl: null,
            title: row.title ?? null,
            status: null,
            error: null,
            attempts: 0,
            bytes: 0,
            chars: 0,
            fetchMs: 0,
            tagMs: 0,
            proposal: null,
            tagError: null,
            totalMs: Date.now() - started,
            tagSkipped: false,
            skipped,
            policyStatus: verdict?.status ?? null,
          };
          results[index] = { ...row, ...record };
          checkpoint?.append(record);
          opts.onEach?.(results[index], index + 1, rows.length);
          continue;
        }
      }
      // The refusal count and the circuit are both read and written inside the host's lane, so a
      // worker that was already queued for this host sees the previous answer. With `--per-host`
      // above 1, up to that many rows are in flight when the circuit opens and are still requested.
      const attempt = await pacer.run(host, async () => {
        if (breaker.isOpen(host)) return { open: true, page: null };
        const got = await fetchPage(row.url, opts);
        await breaker.record(host, got.status, got.retryAfterMs);
        return { open: false, page: got };
      });
      if (attempt.open) {
        const record = {
          id: row.id ?? null,
          at: new Date().toISOString(),
          url: row.url,
          finalUrl: null,
          title: row.title ?? null,
          status: null,
          error: null,
          attempts: 0,
          bytes: 0,
          chars: 0,
          fetchMs: 0,
          tagMs: 0,
          proposal: null,
          tagError: null,
          totalMs: Date.now() - started,
          tagSkipped: false,
          skipped: "host-backoff",
          policyStatus: null,
        };
        results[index] = { ...row, ...record };
        breaker.countSkip(host);
        checkpoint?.append(record);
        opts.onEach?.(results[index], index + 1, rows.length);
        continue;
      }
      const page = attempt.page;
      let proposal = null;
      let tagError = null;
      let tagMs = 0;
      const usable = page.status != null && page.status >= 200 && page.status < 300 && page.text.length > 0;
      const tagThis = usable && Boolean(opts.tagger) && (opts.shouldTag ? opts.shouldTag(row, page) : true);
      if (tagThis) {
        const tagStarted = Date.now();
        try {
          proposal = await opts.tagger({
            id: row.id,
            url: page.finalUrl || row.url,
            title: page.title ?? row.title ?? null,
            description: null,
            content: page.text,
          });
        } catch (err) {
          tagError = err?.message ?? String(err);
        }
        tagMs = Date.now() - tagStarted;
      }
      const record = {
        id: row.id ?? null,
        at: page.at,
        url: row.url,
        finalUrl: page.finalUrl,
        title: page.title ?? row.title ?? null,
        status: page.status,
        error: page.error,
        attempts: page.attempts,
        bytes: page.bytes,
        chars: page.chars,
        fetchMs: page.elapsedMs,
        tagMs,
        proposal,
        tagError,
        totalMs: Date.now() - started,
        tagSkipped: usable && !tagThis,
      };
      results[index] = { ...row, ...record };
      checkpoint?.append(record);
      opts.onEach?.(results[index], index + 1, rows.length);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

function emptyHost() {
  return { total: 0, fetched: 0, tagged: 0 };
}

/**
 * The cheap rule already settled a row from its flags and score; page text can overturn a `broken`
 * or `parked` verdict or a low score, because those recorded a failed or missing fetch. It cannot
 * overturn `spam`, which is a judgment about the page's purpose, so a spam-only row is left alone.
 * A row with no cheap signal at all (a `--source` sweep) has nothing settled about it: tag it.
 */
export function shouldTag(row, page) {
  if (!(page.status != null && page.status >= 200 && page.status < 300 && page.chars > 0)) return false;
  const flags = row.flags ?? {};
  const judged = flags.is_broken === true || flags.is_parked === true || flags.is_spam === true || (row.score != null && row.score <= 2);
  if (!judged) return true;
  return flags.is_broken === true || flags.is_parked === true || (row.score != null && row.score <= 2);
}

/**
 * Counts a run in the terms a reader decides from: how many pages came back, how many proposals the
 * model made, and how many of those disagree with the tags the row already carries.
 */
export function summarizeRefetch(results) {
  const totals = { total: 0, fetched: 0, empty: 0, refused: 0, failed: 0, tagged: 0, compared: 0, changed: 0, unchanged: 0, noPriorTags: 0, tagFailed: 0, tagSkipped: 0, resumed: 0, policySkipped: 0, policyTosRestricted: 0, policyRobots: 0, backoffSkipped: 0 };
  const policyReasons = {};
  const backoffSkips = new Map();
  const fetchMs = { total: 0, rows: 0 };
  const tagMs = { total: 0, rows: 0 };
  const rowMs = { total: 0, rows: 0 };
  const hosts = new Map();
  const changes = [];
  for (const row of results) {
    totals.total++;
    const host = hostOf(row.url ?? "");
    if (!hosts.has(host)) hosts.set(host, emptyHost());
    const bucket = hosts.get(host);
    bucket.total++;
    if (row.resumed) totals.resumed++;
    // Timing comes from the record, not from whether this process fetched it: a resumed report
    // keeps the cost the first run measured instead of reporting zero.
    if ((row.totalMs ?? 0) > 0) {
      rowMs.total += row.totalMs;
      rowMs.rows++;
    }
    if (row.skipped) {
      if (row.skipped === "host-backoff") {
        // An open circuit wrote this row off for this run: it is neither a policy decision nor a
        // refusal, and a second pass can pick it up again.
        totals.backoffSkipped++;
        backoffSkips.set(host, (backoffSkips.get(host) ?? 0) + 1);
        continue;
      }
      // A policy skip is not a fetch outcome: it belongs in its own count, and it stays a skip in
      // the totals whether this process asked or a checkpoint from an earlier run answered.
      totals.policySkipped++;
      policyReasons[row.skipped] = (policyReasons[row.skipped] ?? 0) + 1;
      if (row.skipped === "tos_restricted") totals.policyTosRestricted++;
      else if (String(row.skipped).startsWith("robots_")) totals.policyRobots++;
      continue; // no status, proposal or tag outcome belongs to a page that was never requested
    }
    if (row.status != null && row.status >= 200 && row.status < 300 && row.chars > 0) bucket.fetched++;
    if (row.status != null && row.status >= 200 && row.status < 300) {
      if (row.chars > 0) {
        totals.fetched++;
        fetchMs.total += row.fetchMs ?? 0;
        fetchMs.rows++;
      } else {
        totals.empty++;
      }
    } else if (row.status != null) {
      totals.refused++;
    } else {
      totals.failed++;
    }
    if (row.proposal) {
      totals.tagged++;
      bucket.tagged++;
      tagMs.total += row.tagMs ?? 0;
      tagMs.rows++;
      const before = new Set((row.existingTags ?? []).map((t) => String(t).toLowerCase()));
      const after = new Set((row.proposal.tags ?? []).map((t) => String(t).toLowerCase()));
      if (before.size === 0) {
        // Nothing stored to disagree with: a proposal here is new information, not a change.
        totals.noPriorTags++;
        if (changes.length < 50) changes.push({ url: row.url, before: [], after: [...after], category: row.proposal.category ?? null });
      } else {
        totals.compared++;
        const same = before.size === after.size && [...after].every((t) => before.has(t));
        if (same) totals.unchanged++;
        else {
          totals.changed++;
          if (changes.length < 50) changes.push({ url: row.url, before: [...before], after: [...after], category: row.proposal.category ?? null });
        }
      }
    } else if (row.tagError) {
      totals.tagFailed++;
    } else if (row.tagSkipped) {
      totals.tagSkipped++;
    }
  }
  const byHost = [...hosts.entries()]
    .map(([host, bucket]) => ({ host, ...bucket }))
    .sort((a, b) => b.total - a.total || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  const avg = (sum, n) => (n ? sum / n : 0);
  return {
    totals,
    policyReasons,
    backoffHosts: [...backoffSkips.entries()]
      .map(([host, skipped]) => ({ host, skipped }))
      .sort((a, b) => b.skipped - a.skipped || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0)),
    timing: {
      fetchMs: fetchMs.total,
      fetchRows: fetchMs.rows,
      tagMs: tagMs.total,
      tagRows: tagMs.rows,
      avgFetchMs: avg(fetchMs.total, fetchMs.rows),
      avgTagMs: avg(tagMs.total, tagMs.rows),
      avgRowMs: avg(rowMs.total, rowMs.rows),
      wallMs: rowMs.total,
    },
    byHost,
    changes,
  };
}

/** Write the report where a later reader can find it, creating its directory. */
export function writeRefetchReport(file, report) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
}
