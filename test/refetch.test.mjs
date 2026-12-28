import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  DEFAULT_REFETCH, decodeEntities, fetchPage, htmlToText, keyOf, openCheckpoint,
  runRefetch, shouldTag, summarizeRefetch, titleOf,
} from "../src/core/refetch.js";

test("refetch: htmlToText drops markup, scripts and styles and keeps block text", () => {
  const html = `<html><head><title> A  Page </title><style>body{color:red}</style></head>
    <body><!-- comment --><script>alert("x")</script ><script>alert("y")</script\t\n bar><h1>Head</h1><p>One &amp; two</p>
    <div>Line&#8212;break</div><noscript>ignored</noscript ></body></html>`;
  const text = htmlToText(html);
  assert.match(text, /^Head/m);
  assert.match(text, /One & two/);
  assert.match(text, /Line—break/);
  assert.doesNotMatch(text, /alert|color:red|ignored|<!--/);
});

test("refetch: decodeEntities decodes named, decimal and hex entities once", () => {
  assert.equal(decodeEntities("a &amp; b &lt;c&gt; &#39;d&#39; &#x41;"), "a & b <c> 'd' A");
  assert.equal(decodeEntities("&unknown; stays"), "&unknown; stays");
});

test("refetch: titleOf reads and decodes the document title", () => {
  assert.equal(titleOf("<title>Fish &amp; Chips</title>"), "Fish & Chips");
  assert.equal(titleOf("<p>no title</p>"), null);
});

function page(body, status = 200) {
  return new Response(body, { status, headers: { "content-type": "text/html" } });
}

test("refetch: fetchPage returns the page text, title and byte count", async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url, method: opts.method, range: opts.headers?.Range });
    return page("<html><title>T</title><body><p>Hello page</p></body></html>");
  };
  const out = await fetchPage("https://example.test/a", { fetchImpl });
  assert.equal(out.status, 200);
  assert.equal(out.title, "T");
  assert.match(out.text, /Hello page/);
  assert.equal(out.chars, out.text.length);
  assert.equal(out.attempts, 1);
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].range, undefined, "a content fetch asks for the whole page, not a range");
});

test("refetch: a refusal is recorded with no text and is not retried", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return page("no", 403); };
  const out = await fetchPage("https://example.test/blocked", { fetchImpl });
  assert.equal(out.status, 403);
  assert.equal(out.text, "");
  assert.equal(calls, 1);
});

test("refetch: a retryable transport failure is tried once more", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) {
      const err = new Error("reset");
      err.code = "ECONNRESET";
      throw err;
    }
    return page("<title>ok</title><p>body</p>");
  };
  const out = await fetchPage("https://example.test/flaky", { fetchImpl, retry: 1, retryDelayMs: 1 });
  assert.equal(out.status, 200);
  assert.equal(out.attempts, 2);
  assert.equal(calls, 2);
});

test("refetch: a name that does not resolve is not retried", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    const err = new Error("nope");
    err.code = "ENOTFOUND";
    throw err;
  };
  const out = await fetchPage("https://missing.test/", { fetchImpl, retry: 3, retryDelayMs: 1 });
  assert.equal(out.status, null);
  assert.equal(out.error, "ENOTFOUND");
  assert.equal(calls, 1);
});

test("refetch: the checkpoint ignores a torn line and resumes what it holds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skyhook-refetch-"));
  const file = join(dir, "checkpoint.jsonl");
  writeFileSync(file, `${JSON.stringify({ id: "1", url: "https://a.test/", status: 200, chars: 5 })}\n{"id":"2","url":`);
  const checkpoint = openCheckpoint(file);
  assert.equal(checkpoint.rows.size, 1);
  assert.ok(checkpoint.has({ id: "1" }));
  assert.ok(!checkpoint.has({ id: "2" }));
  checkpoint.append({ id: "2", url: "https://b.test/", status: 403, chars: 0 });
  checkpoint.close();
  const reopened = openCheckpoint(file);
  assert.equal(reopened.rows.size, 2);
  assert.equal(reopened.rows.get("2").status, 403);
  reopened.close();
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 3, "the torn fragment is terminated, not merged into the next record");
});

test("refetch: keyOf prefers the row id and falls back to the URL", () => {
  assert.equal(keyOf({ id: 7, url: "https://x/" }), "7");
  assert.equal(keyOf({ id: null, url: "https://x/" }), "https://x/");
});

test("refetch: a checkpointed row is not fetched again, and a new row is tagged from its page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skyhook-refetch-"));
  const file = join(dir, "checkpoint.jsonl");
  writeFileSync(file, `${JSON.stringify({ id: 1, url: "https://a.test/", status: 200, chars: 9, proposal: { tags: ["old"] } })}\n`);
  const checkpoint = openCheckpoint(file);
  const fetched = [];
  const tagged = [];
  const rows = [
    { id: 1, url: "https://a.test/", existingTags: ["old"] },
    { id: 2, url: "https://b.test/", existingTags: ["keep"] },
  ];
  const results = await runRefetch(rows, {
    checkpoint,
    concurrency: 1,
    perHost: 1,
    gapMs: 0,
    fetchImpl: async (url) => { fetched.push(url); return page("<title>B</title><p>Fresh words</p>"); },
    tagger: async (item) => { tagged.push(item); return { category: "TECHNOLOGY", subcategory: "software", tags: ["new"] }; },
  });
  assert.deepEqual(fetched, ["https://b.test/"]);
  assert.equal(tagged.length, 1);
  assert.match(tagged[0].content, /Fresh words/);
  assert.ok(results[0].resumed);
  assert.deepEqual(results[1].proposal.tags, ["new"]);
  const summary = summarizeRefetch(results);
  assert.equal(summary.totals.total, 2);
  assert.equal(summary.totals.resumed, 1);
  assert.equal(summary.totals.fetched, 2, "the resumed record carries its fetched status into the report");
  assert.equal(summary.totals.tagged, 2);
  assert.equal(summary.totals.compared, 2);
  assert.equal(summary.totals.changed, 1, "['keep'] vs ['new'] is a change");
  assert.equal(summary.totals.unchanged, 1, "['old'] vs ['old'] is unchanged");
  checkpoint.close();
});

test("refetch: a tagger that throws is recorded per row and does not end the run", async () => {
  const rows = [{ id: 3, url: "https://c.test/", existingTags: [] }];
  const results = await runRefetch(rows, {
    concurrency: 1, perHost: 1, gapMs: 0,
    fetchImpl: async () => page("<title>C</title><p>text</p>"),
    tagger: async () => { throw new Error("model refused"); },
  });
  assert.equal(results[0].proposal, null);
  assert.equal(results[0].tagError, "model refused");
  const summary = summarizeRefetch(results);
  assert.equal(summary.totals.tagFailed, 1);
});

test("refetch: a refused page is counted, not tagged", async () => {
  const results = await runRefetch([{ id: 4, url: "https://d.test/", existingTags: [] }], {
    concurrency: 1, perHost: 1, gapMs: 0,
    fetchImpl: async () => page("no", 429),
    tagger: async () => { throw new Error("should not run"); },
  });
  assert.equal(results[0].proposal, null);
  const summary = summarizeRefetch(results);
  assert.equal(summary.totals.refused, 1);
  assert.equal(summary.totals.tagged, 0);
});

test("refetch: a tos_restricted row is skipped before its page is fetched, and the skip is counted", async () => {
  const fetched = [];
  const results = await runRefetch([{ id: 5, url: "https://linkedin.com/in/someone", existingTags: [] }], {
    concurrency: 1, perHost: 1, gapMs: 0,
    gate: async () => ({ allowed: false, tos_restricted: true, reason: "tos_restricted" }),
    fetchImpl: async (url) => { fetched.push(url); return page("<p>should not load</p>"); },
    tagger: async () => { throw new Error("should not tag"); },
  });
  assert.deepEqual(fetched, [], "the page was never requested");
  assert.equal(results[0].skipped, "tos_restricted");
  assert.equal(results[0].status, null);
  const summary = summarizeRefetch(results);
  assert.equal(summary.totals.policySkipped, 1);
  assert.equal(summary.totals.policyTosRestricted, 1);
  assert.equal(summary.totals.policyRobots, 0);
  assert.equal(summary.totals.failed, 0, "a policy skip is not a failed fetch");
});

test("refetch: a robots-disallowed path is skipped and counted apart from tos_restricted", async () => {
  const fetched = [];
  const results = await runRefetch([{ id: 6, url: "https://site.test/private/x", existingTags: [] }], {
    concurrency: 1, perHost: 1, gapMs: 0,
    gate: async () => ({ allowed: false, tos_restricted: false, reason: "robots_disallow" }),
    fetchImpl: async (url) => { fetched.push(url); return page("<p>no</p>"); },
    tagger: async () => ({ tags: ["x"] }),
  });
  assert.deepEqual(fetched, []);
  assert.equal(results[0].skipped, "robots_disallow");
  const summary = summarizeRefetch(results);
  assert.equal(summary.totals.policySkipped, 1);
  assert.equal(summary.totals.policyTosRestricted, 0);
  assert.equal(summary.totals.policyRobots, 1);
  assert.equal(summary.policyReasons.robots_disallow, 1);
});

test("refetch: a robots.txt that answers 5xx is a policy skip, said as unreachable", async () => {
  const results = await runRefetch([{ id: 7, url: "https://down.test/a", existingTags: [] }], {
    concurrency: 1, perHost: 1, gapMs: 0,
    gate: async () => ({ allowed: false, tos_restricted: false, reason: "robots_unreachable", status: 503 }),
    fetchImpl: async () => { throw new Error("the page must not be requested"); },
    tagger: async () => ({ tags: [] }),
  });
  assert.equal(results[0].skipped, "robots_unreachable");
  const summary = summarizeRefetch(results);
  assert.equal(summary.totals.policyRobots, 1);
  assert.equal(summary.policyReasons.robots_unreachable, 1);
});

test("refetch: a checkpointed policy skip is resumed, not asked again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skyhook-refetch-"));
  const file = join(dir, "checkpoint.jsonl");
  writeFileSync(file, `${JSON.stringify({ id: 8, url: "https://linkedin.com/in/someone", skipped: "tos_restricted", status: null, chars: 0 })}\n`);
  const checkpoint = openCheckpoint(file);
  let asked = 0;
  const results = await runRefetch([{ id: 8, url: "https://linkedin.com/in/someone", existingTags: [] }], {
    checkpoint, concurrency: 1, perHost: 1, gapMs: 0,
    gate: async () => { asked++; return { allowed: false, reason: "tos_restricted" }; },
    fetchImpl: async () => { throw new Error("not fetched"); },
    tagger: async () => ({ tags: [] }),
  });
  assert.equal(asked, 0, "the gate is not consulted for a row the checkpoint holds");
  assert.ok(results[0].resumed);
  assert.equal(results[0].skipped, "tos_restricted");
  assert.equal(summarizeRefetch(results).totals.policySkipped, 1);
  checkpoint.close();
});

test("refetch: DEFAULT_REFETCH caps a page so a long run cannot hold a huge body", () => {
  assert.ok(DEFAULT_REFETCH.maxBytes > 0 && DEFAULT_REFETCH.maxBytes <= 4 * 1024 * 1024);
  assert.ok(DEFAULT_REFETCH.maxChars > 0 && DEFAULT_REFETCH.maxChars < DEFAULT_REFETCH.maxBytes);
});

test("refetch: shouldTag tags a row whose cheap verdict a fetched page contradicts", () => {
  const page = { status: 200, chars: 100 };
  assert.equal(shouldTag({ score: 1, flags: { is_broken: false, is_parked: false, is_spam: false } }, page), true);
  assert.equal(shouldTag({ score: 8, flags: { is_broken: true } }, page), true, "broken, but the page answered");
  assert.equal(shouldTag({ score: 8, flags: { is_parked: true } }, page), true, "parked, but the page has text");
  assert.equal(shouldTag({ score: 8, flags: { is_spam: true } }, page), false, "spam-only is left to the cheap rule");
  assert.equal(shouldTag({ score: 8, flags: {} }, page), true, "nothing settled this row (a --source sweep)");
  assert.equal(shouldTag({ score: 1, flags: { is_broken: true } }, { status: 403, chars: 0 }), false, "no page, no tag");
});
