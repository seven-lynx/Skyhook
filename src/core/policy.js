/**
 * policy.js - fetch-time guards and the terms-of-service host flag.
 *
 * robots.txt gates fetching, not storage: a 5xx or network error means complete
 * disallow, a 4xx means the paths may be fetched, and an Allow is never read as
 * permission to cache or republish. Hosts whose terms restrict automation are
 * flagged `tos_restricted`; their pages are enriched only when the owner opts in
 * with `fetchPolicy.allowTosRestricted`.
 */
import { getConfig } from "../config.js";

export const DEFAULT_TOS_RESTRICTED_HOSTS = [
  "linkedin.com", "facebook.com", "instagram.com", "x.com", "twitter.com",
  "tiktok.com", "threads.net",
];

/** True when `url`'s host is, or is a subdomain of, a restricted host entry. */
export function isTosRestricted(url, cfg = getConfig()) {
  const entries = cfg.fetchPolicy?.tosRestrictedHosts ?? [];
  if (!entries.length) return false;
  let host;
  try {
    host = new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return false;
  }
  return entries.some((entry) => {
    const wanted = String(entry ?? "").trim().toLowerCase().replace(/^www\./, "");
    return wanted !== "" && (host === wanted || host.endsWith(`.${wanted}`));
  });
}

function productToken(userAgent) {
  const first = String(userAgent ?? "").trim().split(/[\s/(]/, 1)[0];
  return (first || "*").toLowerCase();
}

/** Parse robots.txt into groups of `{ agents: Set, rules: [{ allow, pattern }] }`. */
export function parseRobotsTxt(text) {
  const groups = [];
  let current = null;
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const at = line.indexOf(":");
    if (at === -1) continue;
    const field = line.slice(0, at).trim().toLowerCase();
    const value = line.slice(at + 1).trim();
    if (field === "user-agent") {
      if (!current || current.rules.length > 0) {
        current = { agents: new Set(), rules: [] };
        groups.push(current);
      }
      current.agents.add(value.toLowerCase());
    } else if (field === "allow" || field === "disallow") {
      if (!current) {
        current = { agents: new Set(["*"]), rules: [] };
        groups.push(current);
      }
      // An empty Disallow allows every path; the rule is not needed.
      if (value === "") continue;
      current.rules.push({ allow: field === "allow", pattern: value });
    }
  }
  return groups;
}

/** Pick the rules for this crawler's product token, falling back to `*`. */
export function rulesForAgent(groups, userAgent) {
  const token = productToken(userAgent);
  const matching = groups.filter((group) =>
    [...group.agents].some((agent) => agent !== "*" && (agent === token || token.includes(agent) || agent.includes(token))),
  );
  const chosen = matching.length ? matching : groups.filter((group) => group.agents.has("*"));
  return chosen.flatMap((group) => group.rules);
}

function patternMatches(pattern, path) {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = body.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}${anchored ? "$" : ""}`).test(path);
}

/** Longest matching rule wins; on a tie Allow wins. Default is allow. */
export function robotsAllowsPath(rules, path) {
  let best = null;
  for (const rule of rules) {
    if (!patternMatches(rule.pattern, path)) continue;
    if (!best || rule.pattern.length > best.pattern.length
      || (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

/**
 * Fetch and classify an origin's robots.txt.
 * Returns `{ kind: "rules" | "allow_all" | "disallow_all", rules, reason, status }`.
 */
export async function fetchRobotsPolicy(origin, {
  fetcher = (...args) => globalThis.fetch(...args),
  userAgent = getConfig().userAgent,
  maxBytes = 512000,
  timeoutMs = 8000,
} = {}) {
  const robotsUrl = `${origin}/robots.txt`;
  let res;
  let timer = null;
  try {
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), timeoutMs);
    res = await fetcher(robotsUrl, {
      headers: { "User-Agent": userAgent },
      redirect: "follow",
      signal: controller.signal,
    });
  } catch {
    return { kind: "disallow_all", rules: [], reason: "robots_unreachable", status: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (res.status >= 500) {
    return { kind: "disallow_all", rules: [], reason: "robots_unreachable", status: res.status };
  }
  if (res.status >= 400) {
    return { kind: "allow_all", rules: [], reason: "robots_unavailable", status: res.status };
  }
  if (!res.ok) {
    return { kind: "disallow_all", rules: [], reason: "robots_unreachable", status: res.status };
  }
  let text = "";
  try {
    text = await res.text();
  } catch {
    return { kind: "disallow_all", rules: [], reason: "robots_unreachable", status: res.status };
  }
  const groups = parseRobotsTxt(String(text).slice(0, maxBytes));
  return { kind: "rules", rules: rulesForAgent(groups, userAgent), reason: "robots", status: res.status };
}

/** The robots verdict for one URL (no cache). */
export async function robotsDecision(url, deps = {}) {
  const u = new URL(url);
  const origin = `${u.protocol}//${u.host}`;
  const policy = await fetchRobotsPolicy(origin, deps);
  if (policy.kind === "allow_all") return { allowed: true, reason: policy.reason, status: policy.status };
  if (policy.kind === "disallow_all") return { allowed: false, reason: policy.reason, status: policy.status };
  const path = `${u.pathname || "/"}${u.search || ""}`;
  return robotsAllowsPath(policy.rules, path)
    ? { allowed: true, reason: "robots_allowed", status: policy.status }
    : { allowed: false, reason: "robots_disallow", status: policy.status };
}

/**
 * A per-run fetch gate: terms-restricted hosts first, then robots.txt cached per
 * origin. Returns `{ allowed, reason, tos_restricted, status? }`.
 */
export function createFetchGate({
  cfg = getConfig(),
  fetcher = (...args) => globalThis.fetch(...args),
  userAgent = cfg.userAgent,
  robotsCache = new Map(),
  maxBytes = null,
  timeoutMs = 8000,
} = {}) {
  const policy = cfg.fetchPolicy ?? {};
  return async function gate(url) {
    const tos_restricted = isTosRestricted(url, cfg);
    if (tos_restricted && !policy.allowTosRestricted) {
      return { allowed: false, tos_restricted, reason: "tos_restricted" };
    }
    if (policy.respectRobots === false) {
      return { allowed: true, tos_restricted, reason: "robots_disabled" };
    }
    let u;
    try {
      u = new URL(url);
    } catch {
      return { allowed: false, tos_restricted, reason: "invalid_url" };
    }
    const origin = `${u.protocol}//${u.host}`;
    // The map holds the in-flight promise, not the finished verdict, so four workers that reach
    // one host together still fetch its robots.txt once instead of racing four requests.
    let pending = robotsCache.get(origin);
    if (!pending) {
      pending = fetchRobotsPolicy(origin, {
        fetcher,
        userAgent,
        maxBytes: maxBytes ?? policy.robotsMaxBytes ?? 512000,
        timeoutMs,
      });
      robotsCache.set(origin, pending);
    }
    let robots;
    try {
      robots = await pending;
    } catch {
      robotsCache.delete(origin);
      return { allowed: false, tos_restricted, reason: "robots_unreachable" };
    }
    if (robots.kind === "allow_all") return { allowed: true, tos_restricted, reason: robots.reason, status: robots.status };
    if (robots.kind === "disallow_all") {
      return { allowed: false, tos_restricted, reason: robots.reason, status: robots.status };
    }
    const path = `${u.pathname || "/"}${u.search || ""}`;
    return robotsAllowsPath(robots.rules, path)
      ? { allowed: true, tos_restricted, reason: "robots_allowed", status: robots.status }
      : { allowed: false, tos_restricted, reason: "robots_disallow", status: robots.status };
  };
}
