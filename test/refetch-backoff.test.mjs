import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  DEFAULT_BACKOFF, openCheckpoint, outcomeOf, rowsFromReport, runRefetch, summarizeRefetch,
} from "../src/core/refetch.js";

/** A loopback server that answers by the Host header, so one process serves two "hosts". */
async function startServer(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, host: String(req.headers.host ?? "").split(":")[0] });
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  return {
    port: server.address().port,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function html(res, status = 200, headers = {}) {
  res.writeHead(status, { "content-type": "text/html", ...headers });
  res.end(status >= 400 ? "busy" : "<html><title>ok</title><body><p>page text here</p></body></html>");
}

function dir(name) {
  return mkdtempSync(join(tmpdir(), `skyhook-${name}-`));
}

function rowsFor(port, refused, answered) {
  const rows = [];
  for (let i = 0; i < refused; i++) rows.push({ id: `r${i}`, url: `http://127.0.0.1:${port}/r${i}`, title: null, existingTags: [] });
  for (let i = 0; i < answered; i++) rows.push({ id: `a${i}`, url: `http://localhost:${port}/a${i}`, title: null, existingTags: [] });
  return rows;
}

test("refetch: one refused host opens the breaker after N answers, its rows are checkpointed as host-backoff", async () => {
  const server = await startServer((req, res) => {
    if (String(req.headers.host).startsWith("127.0.0.1")) html(res, 429);
    else html(res, 200);
  });
  try {
    const file = join(dir("backoff"), "checkpoint.jsonl");
    const checkpoint = openCheckpoint(file);
    const rows = rowsFor(server.port, 6, 2);
    const results = await runRefetch(rows, {
      checkpoint, concurrency: 2, perHost: 1, gapMs: 0, backoffAfter: 3,
      tagger: async () => ({ category: "TECHNOLOGY", subcategory: "software", tags: ["new"] }),
    });
    const toRefused = server.requests.filter((r) => r.host === "127.0.0.1");
    const toAnswered = server.requests.filter((r) => r.host === "localhost");
    assert.equal(toRefused.length, 3, "exactly the threshold was requested, the rest cost nothing");
    assert.equal(toAnswered.length, 2, "another host keeps being fetched while one is open");
    assert.equal(results.filter((r) => r.skipped === "host-backoff").length, 3);
    for (const row of results.filter((r) => r.skipped === "host-backoff")) {
      assert.equal(row.status, null);
      assert.equal(row.attempts, 0);
      assert.equal(row.proposal, null);
    }
    const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.filter((r) => r.skipped === "host-backoff").length, 3, "the skip is durable in the checkpoint");
    const summary = summarizeRefetch(results);
    assert.equal(summary.totals.backoffSkipped, 3);
    assert.equal(summary.totals.refused, 3);
    assert.equal(summary.totals.policySkipped, 0, "a back-off skip is not a policy skip");
    assert.deepEqual(summary.backoffHosts, [{ host: "127.0.0.1", skipped: 3 }]);
    checkpoint.close();
  } finally {
    await server.close();
  }
});

test("refetch: a 429 with Retry-After waits and resets the run instead of opening the breaker", async () => {
  const server = await startServer((req, res) => html(res, 429, { "retry-after": "2" }));
  try {
    const sleeps = [];
    const rows = rowsFor(server.port, 3, 0);
    const results = await runRefetch(rows, {
      concurrency: 1, perHost: 1, gapMs: 0, backoffAfter: 1,
      sleep: async (ms) => { sleeps.push(ms); },
      tagger: async () => ({ tags: [] }),
    });
    assert.equal(server.requests.length, 3, "every row was requested: a wait is not an abandonment");
    assert.deepEqual(sleeps.filter((ms) => ms === 2000), [2000, 2000, 2000]);
    assert.equal(results.filter((r) => r.skipped).length, 0);
    assert.equal(summarizeRefetch(results).totals.backoffSkipped, 0);
  } finally {
    await server.close();
  }
});

test("refetch: Retry-After is capped so a hostile header cannot hang the run", async () => {
  const server = await startServer((req, res) => html(res, 429, { "retry-after": "999999" }));
  try {
    const sleeps = [];
    await runRefetch(rowsFor(server.port, 1, 0), {
      concurrency: 1, perHost: 1, gapMs: 0, backoffAfter: 1,
      sleep: async (ms) => { sleeps.push(ms); },
      tagger: async () => ({ tags: [] }),
    });
    assert.deepEqual(sleeps.filter((ms) => ms === DEFAULT_BACKOFF.retryAfterCapMs), [DEFAULT_BACKOFF.retryAfterCapMs]);
  } finally {
    await server.close();
  }
});

test("refetch: the default threshold refuses after five consecutive 403 answers, not before", async () => {
  let calls = 0;
  const results = await runRefetch(rowsFor(0, 8, 0).map((row, i) => ({ ...row, url: `https://one.test/${i}` })), {
    concurrency: 1, perHost: 1, gapMs: 0,
    fetchImpl: async () => {
      calls++;
      return calls <= DEFAULT_BACKOFF.after
        ? new Response("no", { status: 403 })
        : new Response("<title>late</title><p>text</p>", { status: 200 });
    },
    tagger: async () => ({ tags: ["x"] }),
  });
  assert.equal(DEFAULT_BACKOFF.after, 5);
  assert.equal(calls, 5);
  assert.equal(summarizeRefetch(results).totals.backoffSkipped, 3);
});

test("refetch: a 200 between refusals resets the run, so a flaky host is not opened", async () => {
  const statuses = [429, 429, 200, 429, 429, 200, 429, 429];
  let calls = 0;
  const results = await runRefetch(rowsFor(0, 8, 0).map((row, i) => ({ ...row, url: `https://two.test/${i}` })), {
    concurrency: 1, perHost: 1, gapMs: 0, backoffAfter: 3,
    fetchImpl: async () => {
      const status = statuses[calls++];
      return new Response(status >= 400 ? "no" : "<title>t</title><p>text</p>", { status });
    },
    tagger: async () => ({ tags: [] }),
  });
  assert.equal(calls, 8, "no three refusals ran together");
  assert.equal(summarizeRefetch(results).totals.backoffSkipped, 0);
});

test("refetch: --only-status selects checkpointed skips, and the second pass re-runs them", async () => {
  const first = await startServer((req, res) => {
    if (String(req.headers.host).startsWith("127.0.0.1")) html(res, 403);
    else html(res, 200);
  });
  const file = join(dir("backoff-pass"), "checkpoint.jsonl");
  let report;
  try {
    const checkpoint = openCheckpoint(file);
    const results = await runRefetch(rowsFor(first.port, 5, 1), {
      checkpoint, concurrency: 1, perHost: 1, gapMs: 0, backoffAfter: 2,
      tagger: async () => ({ tags: ["x"] }),
    });
    assert.equal(results.filter((r) => r.skipped === "host-backoff").length, 3);
    report = join(dir("backoff-report"), "report.json");
    writeFileSync(report, `${JSON.stringify({
      kind: "skyhook-refetch",
      rows: results.map((r) => ({ id: r.id, url: r.url, title: r.title, status: r.status, error: r.error, skipped: r.skipped ?? null })),
    })}\n`);
    checkpoint.close();
  } finally {
    await first.close();
  }

  const selected = rowsFromReport(report, "skipped");
  assert.equal(selected.length, 3);
  assert.deepEqual(selected.map((r) => r.id).sort(), ["r2", "r3", "r4"]);
  assert.equal(outcomeOf({ status: 429 }), "refused");
  assert.equal(outcomeOf({ status: null, error: "ECONNRESET" }), "failed");
  assert.equal(outcomeOf({ status: 200 }), "fetched");

  const second = await startServer((req, res) => html(res, 200));
  try {
    const checkpoint = openCheckpoint(file);
    // The first server is gone; the replay points at the same paths on the new one, and its rows
    // are found by id, so the checkpoint still recognises them.
    const replay = selected.map((row) => ({ ...row, url: `http://127.0.0.1:${second.port}${new URL(row.url).pathname}` }));
    const results = await runRefetch(replay, {
      checkpoint, retrySkipped: true, concurrency: 1, perHost: 1, gapMs: 0, backoffAfter: 3,
      tagger: async () => ({ tags: ["second"] }),
    });
    assert.equal(second.requests.length, 3, "the second pass bought exactly the skipped rows");
    assert.equal(results.filter((r) => r.skipped).length, 0);
    assert.equal(results.filter((r) => r.proposal).length, 3);
    const summary = summarizeRefetch(results);
    assert.equal(summary.totals.fetched, 3);
    assert.equal(summary.totals.backoffSkipped, 0);
    checkpoint.close();
  } finally {
    await second.close();
  }
});

test("refetch: a second pass re-attempts host-backoff but leaves a policy skip alone", async () => {
  const file = join(dir("backoff-policy"), "checkpoint.jsonl");
  const checkpoint = openCheckpoint(file);
  checkpoint.append({ id: "s1", url: "https://three.test/s1", status: null, skipped: "host-backoff", chars: 0 });
  checkpoint.append({ id: "s2", url: "https://three.test/s2", status: null, skipped: "tos_restricted", chars: 0 });
  const fetched = [];
  const results = await runRefetch([
    { id: "s1", url: "https://three.test/s1", existingTags: [] },
    { id: "s2", url: "https://three.test/s2", existingTags: [] },
  ], {
    checkpoint, retrySkipped: true, concurrency: 1, perHost: 1, gapMs: 0,
    fetchImpl: async (url) => { fetched.push(url); return new Response("<title>t</title><p>text</p>", { status: 200 }); },
    tagger: async () => ({ tags: [] }),
  });
  assert.deepEqual(fetched, ["https://three.test/s1"]);
  assert.equal(results[1].resumed, true);
  assert.equal(results[1].skipped, "tos_restricted");
  checkpoint.close();
});

test("refetch: a resumed back-off skip stays skipped and counted when no second pass is asked for", async () => {
  const file = join(dir("backoff-resume"), "checkpoint.jsonl");
  const first = openCheckpoint(file);
  first.append({ id: "z1", url: "https://four.test/z1", status: null, skipped: "host-backoff", chars: 0 });
  first.close();
  const checkpoint = openCheckpoint(file);
  let asked = 0;
  const results = await runRefetch([{ id: "z1", url: "https://four.test/z1", existingTags: [] }], {
    checkpoint, concurrency: 1, perHost: 1, gapMs: 0,
    fetchImpl: async () => { asked++; return new Response("<p>x</p>", { status: 200 }); },
    tagger: async () => ({ tags: [] }),
  });
  assert.equal(asked, 0);
  assert.ok(results[0].resumed);
  assert.equal(summarizeRefetch(results).totals.backoffSkipped, 1);
  checkpoint.close();
});

test("refetch: rowsFromReport refuses a file that is not a report when a status is asked for", () => {
  const file = join(dir("backoff-rows"), "urls.txt");
  writeFileSync(file, "https://five.test/a\n");
  assert.throws(() => rowsFromReport(file, "skipped"), /report/);
});
