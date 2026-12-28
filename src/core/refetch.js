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
import { BROWSER_UA, DEFAULT_PACE, DEFAULT_RETRY, RETRYABLE_ERRORS, createPacer, hostOf } from "./reverify.js";

/** The defaults a run uses unless a caller says otherwise. */
export const DEFAULT_REFETCH = { timeoutMs: 15000, maxBytes: 512 * 1024, maxChars: 6000 };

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
 * Fetch and tag every selected row, preserving selection order. A row already in the checkpoint is
 * reused, not fetched again. `gate` is the fetch policy (`createFetchGate`): it runs inside the
 * same per-host lane as the page request, and a refusal is recorded as a policy skip instead of a
 * fetch, so a restricted row or a robots-disallowed path costs no request and a resume does not ask
 * again. `tagger` receives `{ id, url, title, description, content }` and returns
 * `{ category, subcategory, tags }`; a throw is recorded per row and never ends the run.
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
  const results = new Array(rows.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= rows.length) return;
      const row = rows[index];
      const prior = checkpoint?.rows.get(keyOf(row));
      if (prior) {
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
      const page = await pacer.run(host, () => fetchPage(row.url, opts));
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
  const totals = { total: 0, fetched: 0, empty: 0, refused: 0, failed: 0, tagged: 0, compared: 0, changed: 0, unchanged: 0, noPriorTags: 0, tagFailed: 0, tagSkipped: 0, resumed: 0, policySkipped: 0, policyTosRestricted: 0, policyRobots: 0 };
  const policyReasons = {};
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
