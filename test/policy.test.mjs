/**
 * policy.test.mjs - robots.txt gates fetching, restricted hosts are flagged and
 * enriched only on opt-in, and the policy page states the store limits.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { getConfig, loadConfig } from "../src/config.js";
import { fetchOgMeta, upsertUrls } from "../src/core/seed.js";
import { createFetchGate, isTosRestricted, parseRobotsTxt, rulesForAgent, robotsAllowsPath } from "../src/core/policy.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, `.tmp-policy-${process.pid}`);
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

function cfgWith(fetchPolicy) {
  const base = getConfig();
  return { ...base, fetchPolicy: { ...base.fetchPolicy, ...fetchPolicy } };
}

function fakeFetch({ robots = { status: 404, body: "" }, html = "<title>Page</title>" } = {}) {
  const calls = [];
  const fetcher = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/robots.txt")) {
      return new Response(robots.body, { status: robots.status });
    }
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
  };
  return { fetcher, calls };
}

test("a 500 on robots.txt blocks the fetch and never requests the page", async () => {
  const cfg = cfgWith({ respectRobots: true });
  const { fetcher, calls } = fakeFetch({ robots: { status: 500, body: "" } });
  const gate = createFetchGate({ cfg, fetcher });
  const verdict = await gate("https://blocked.example/story");
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, "robots_unreachable");
  assert.deepEqual(calls, ["https://blocked.example/robots.txt"], "only robots.txt was requested");

  const meta = await fetchOgMeta("https://blocked.example/story", { cfg, fetcher });
  assert.equal(meta.blocked, "robots_unreachable");
  assert.equal(meta.image, null);
  assert.equal(calls.some((url) => url.includes("/story")), false, "the blocked page was not fetched");
});

test("a 4xx on robots.txt may proceed; Disallow blocks only matching paths", async () => {
  const cfg = cfgWith({ respectRobots: true });
  const missing = fakeFetch({ robots: { status: 404, body: "" } });
  const allowed = await createFetchGate({ cfg, fetcher: missing.fetcher })("https://open.example/page");
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reason, "robots_unavailable");

  const rules = rulesForAgent(parseRobotsTxt("User-agent: *\nDisallow: /private\nAllow: /private/open\n"), "*");
  assert.equal(robotsAllowsPath(rules, "/private/x"), false);
  assert.equal(robotsAllowsPath(rules, "/private/open/x"), true, "longest matching rule wins");
  assert.equal(robotsAllowsPath(rules, "/public"), true);

  const listed = fakeFetch({ robots: { status: 200, body: "User-agent: *\nDisallow: /private\n" } });
  const blocked = await createFetchGate({ cfg, fetcher: listed.fetcher })("https://listed.example/private/x");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "robots_disallow");
});

test("a restricted host is flagged and enriched only with explicit opt-in", async () => {
  const restricted = cfgWith({ tosRestrictedHosts: ["linkedin.com"], allowTosRestricted: false, respectRobots: true });
  assert.equal(isTosRestricted("https://www.linkedin.com/in/someone", restricted), true);
  assert.equal(isTosRestricted("https://linkedin.com.evil.example/", restricted), false);

  const off = fakeFetch({ robots: { status: 404, body: "" }, html: '<meta property="og:description" content="LinkedIn bio">' });
  const offMeta = await fetchOgMeta("https://www.linkedin.com/in/someone", { cfg: restricted, fetcher: off.fetcher });
  assert.equal(offMeta.blocked, "tos_restricted");
  assert.equal(offMeta.tos_restricted, true);
  assert.deepEqual(off.calls, [], "a restricted host is not requested at all without opt-in");

  const optedIn = cfgWith({ tosRestrictedHosts: ["linkedin.com"], allowTosRestricted: true, respectRobots: true });
  const on = fakeFetch({
    robots: { status: 404, body: "" },
    html: `<meta property="og:description" content="${"x".repeat(400)}">`,
  });
  const onMeta = await fetchOgMeta("https://www.linkedin.com/in/someone", { cfg: optedIn, fetcher: on.fetcher });
  assert.equal(onMeta.blocked, undefined, "opt-in allows enrichment");
  assert.equal(onMeta.description.length, 300, "the stored excerpt is capped by excerptMaxChars");
  assert.equal(on.calls[0], "https://www.linkedin.com/robots.txt");
  assert.equal(on.calls[1], "https://www.linkedin.com/in/someone");
});

test("one robots.txt request per origin even when fetches start together", async () => {
  const cfg = cfgWith({ respectRobots: true });
  let robotsCalls = 0;
  const fetcher = async (url) => {
    if (String(url).endsWith("/robots.txt")) {
      robotsCalls++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response("User-agent: *\nAllow: /\n", { status: 200 });
    }
    return new Response("ok", { status: 200 });
  };
  const gate = createFetchGate({ cfg, fetcher });
  const verdicts = await Promise.all([
    gate("https://same.example/a"),
    gate("https://same.example/b"),
    gate("https://same.example/c"),
  ]);
  assert.equal(robotsCalls, 1, "concurrent rows share one in-flight robots.txt request");
  assert.deepEqual(verdicts.map((v) => v.allowed), [true, true, true]);

  const separate = createFetchGate({ cfg, fetcher });
  await separate("https://other.example/a");
  await separate("https://other.example/b");
  assert.equal(robotsCalls, 2, "the cache is per gate, so a second run asks once more");
});

test("the seed pipeline flags a restricted host on the staged row", async () => {
  const dir = join(tmp, "seed");
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const file = join(dir, "skyhook.config.json");
  writeFileSync(file, JSON.stringify({
    dataDir,
    stagedDir: join(dir, "staged"),
    logDir: join(dir, "logs"),
    stateDb: join(dataDir, "seeder-state.db"),
    storage: { provider: "stage" },
    fetchPolicy: { tosRestrictedHosts: ["linkedin.com"], allowTosRestricted: false },
  }) + "\n");
  loadConfig({ file, reload: true });
  try {
    await upsertUrls(
      [{ url: "https://www.linkedin.com/in/someone", title: "Profile", source: "policy" }],
      { fetchOg: false, checkLive: false, requireTitle: false, stageOnly: false },
    );
    const line = readFileSync(join(dir, "staged", "policy.jsonl"), "utf8").trim().split("\n")[0];
    const row = JSON.parse(line);
    assert.equal(row.tos_restricted, true);
  } finally {
    loadConfig({ reload: true });
  }
});

test("the policy page states the store limits and the docs index reaches it", () => {
  const page = readFileSync(join(root, "docs", "policy.md"), "utf8");
  for (const phrase of [
    "5xx", "network error", "4xx", "tos_restricted", "allowTosRestricted",
    "excerptMaxChars", "300", "og_image_url", "image URL only", "full article body",
  ]) {
    assert.ok(page.includes(phrase), `docs/policy.md should state ${phrase}`);
  }
  const index = readFileSync(join(root, "docs", "README.md"), "utf8");
  assert.ok(index.includes("policy.md"), "docs/README.md lists the policy page");
  const cfg = getConfig();
  assert.equal(cfg.fetchPolicy.excerptMaxChars, 300);
  assert.equal(cfg.fetchPolicy.allowTosRestricted, false);
  assert.equal(cfg.fetchPolicy.respectRobots, true);
});
