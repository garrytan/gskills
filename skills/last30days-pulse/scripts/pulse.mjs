#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnv } from "../../../lib/env.mjs";
import { checkTarget, fetchPage, pinnedFetch, pinnedLookup } from "../../../lib/fetch-page.mjs";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  SENSITIVE_URL_PARAM_RE,
  runCli,
  sanitizeUrlForReport as sharedSanitizeUrlForReport,
  schemaError as makeSchemaError,
  scrubObject,
  scrubSecrets,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";
import { searchRecent } from "../../../lib/x-read.mjs";

export const SKILL = "last30days-pulse";
export const PREFIX = "PULSE";

function schemaError(pointer, expected, received, opts = {}) {
  return makeSchemaError({ ...opts, pointer, expected, received });
}

export const DEFAULT_PUBLIC_SOURCES = Object.freeze(["hn", "github", "bluesky", "arxiv", "devto"]);
export const ALL_SUPPORTED_SOURCES = Object.freeze([
  "hn",
  "github",
  "bluesky",
  "arxiv",
  "devto",
  "reddit",
  "rss",
  "exa",
  "x",
  "youtube",
  "perplexity",
]);

export const DEFAULT_CONFIG = Object.freeze({
  days: 30,
  min_sources: 1,
  limit_per_source: 25,
  top: 25,
  cluster_threshold: 0.6,
  max_429_retries: 2,
  retry_backoff_ms: 400,
  timeout_ms: 15000,
  max_bytes: 2 * 1024 * 1024,
  weight_engagement: 0.45,
  weight_recency: 0.35,
  weight_corroboration: 0.2,
});

function scrubUserinfoAndSecrets(text, secretValues = []) {
  const noUserinfo = String(text ?? "").replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+@)/gi, "$1[REDACTED]@");
  return scrubSecrets(noUserinfo, secretValues, { redactShapes: true });
}

export function sanitizeUrlForReport(raw, secretValues = []) {
  if (!raw || typeof raw !== "string") return "";
  return sharedSanitizeUrlForReport(raw, { secretValues });
}

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "si",
  "ref",
  "ref_src",
  "ref_url",
  "source",
  "s",
]);

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "for", "of", "to", "in", "on", "with", "at", "by",
  "from", "as", "is", "are", "was", "were", "be", "been", "this", "that", "it",
  "how", "why", "what", "when", "where", "new", "using", "about", "into", "over",
]);

const USAGE =
  "usage: node skills/last30days-pulse/scripts/pulse.mjs <topic> [--days 30] [--now <ISO>] [--sources hn,github,bluesky,arxiv,devto,...] [--rss-url <url>] [--min-sources 1] [--top 25] [--fixtures <file.json>] [--json] [--markdown] [--config <json|file>] [--disable <rule-id>] [--out <path> [--force]] [--selftest]";

function round2(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function collectConfiguredSecrets(env = process.env) {
  const names = [
    "EXA_API_KEY",
    "X_BEARER_TOKEN",
    "GITHUB_TOKEN",
    "YOUTUBE_API_KEY",
    "PERPLEXITY_API_KEY",
    "REDDIT_CLIENT_ID",
    "REDDIT_CLIENT_SECRET",
  ];
  const secrets = [];
  for (const name of names) {
    const val = readEnv(name, { env });
    if (val) secrets.push(val);
  }
  return secrets;
}

function parseConfigOption(raw) {
  if (!raw) return { ...DEFAULT_CONFIG };
  let parsed;
  try {
    const trimmed = String(raw).trim();
    if (trimmed.startsWith("{")) parsed = JSON.parse(trimmed);
    else if (existsSync(trimmed)) {
      const realCfg = realpathSync(resolve(trimmed));
      const cst = lstatSync(realCfg);
      if (!cst.isFile() || cst.size > 1024 * 1024) throw new Error("config must be a regular JSON file <= 1 MiB");
      parsed = JSON.parse(readFileSync(realCfg, "utf8"));
    }
    else throw new Error("config must be a JSON object string or existing JSON file path");
  } catch (err) {
    throw new SkillError(
      makeErrorCode(PREFIX, "CONFIG_INVALID"),
      "Invalid --config value: " + (err?.message || "parse error"),
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass a valid JSON object string or path to a JSON config file.",
      },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new SkillError(
      makeErrorCode(PREFIX, "CONFIG_INVALID"),
      "--config must decode to a JSON object.",
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: 'Wrap overrides in a JSON object, e.g. {"cluster_threshold": 0.55}.',
      },
    );
  }
  const merged = { ...DEFAULT_CONFIG };
  for (const [k, v] of Object.entries(parsed)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, k)) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw schemaError("/config/" + k, "finite number", typeof v, { skill: SKILL, prefix: PREFIX });
    }
    merged[k] = v;
  }
  return merged;
}

export function canonicalizeUrl(raw) {
  if (!raw || typeof raw !== "string") return "";
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.username = "";
    u.password = "";
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lk = k.toLowerCase();
      if (lk.startsWith("utm_") || TRACKING_PARAMS.has(lk) || (SENSITIVE_URL_PARAM_RE.test(lk) && lk !== "code")) continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    u.search = "";
    for (const [k, v] of kept) u.searchParams.append(k, v);
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.slice(0, -1);
    return u.href;
  } catch {
    return "";
  }
}

export function tokenizeTitle(text) {
  const words = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  return new Set(words);
}

export function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d{9,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      return trimmed.length >= 12 ? n : n * 1000;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function decodeXmlEntities(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseFeedXml(xmlText, sourceName) {
  const raw = String(xmlText || "");
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(raw)) {
    throw new Error("refused XML feed with DOCTYPE/ENTITY declaration");
  }
  const items = [];
  // Atom <entry>
  const entries = [...raw.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)];
  for (const m of entries) {
    const block = m[1];
    const title = decodeXmlEntities((/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block) || [])[1] || "");
    const linkMatch =
      /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block) ||
      /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block) ||
      /<id\b[^>]*>([\s\S]*?)<\/id>/i.exec(block);
    const url = linkMatch ? linkMatch[1].trim() : "";
    const pub = (/<(?:published|updated)\b[^>]*>([\s\S]*?)<\/(?:published|updated)>/i.exec(block) || [])[1] || "";
    const author = decodeXmlEntities((/<author\b[^>]*>[\s\S]*?<name\b[^>]*>([\s\S]*?)<\/name>/i.exec(block) || [])[1] || "");
    const summary = decodeXmlEntities((/<(?:summary|content)\b[^>]*>([\s\S]*?)<\/(?:summary|content)>/i.exec(block) || [])[1] || "");
    if (title && url) {
      items.push({ source: sourceName, title, url, published_at: pub.trim(), author: author || null, engagement: null, summary: summary.slice(0, 240) });
    }
  }
  // RSS <item>
  const rssItems = [...raw.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  for (const m of rssItems) {
    const block = m[1];
    const title = decodeXmlEntities((/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block) || [])[1] || "");
    const url = decodeXmlEntities((/<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block) || [])[1] || "");
    const pub = decodeXmlEntities((/<(?:pubDate|dc:date|published)\b[^>]*>([\s\S]*?)<\/(?:pubDate|dc:date|published)>/i.exec(block) || [])[1] || "");
    const author = decodeXmlEntities((/<(?:author|dc:creator)\b[^>]*>([\s\S]*?)<\/(?:author|dc:creator)>/i.exec(block) || [])[1] || "");
    const desc = decodeXmlEntities((/<description\b[^>]*>([\s\S]*?)<\/description>/i.exec(block) || [])[1] || "");
    if (title && url) {
      items.push({ source: sourceName, title, url, published_at: pub, author: author || null, engagement: null, summary: desc.slice(0, 240) });
    }
  }
  return items;
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pinnedPost(url, bodyBytes, contentType, headers, { timeoutMs, maxBytes, lookup, requestImpl }) {
  let parsed;
  try { parsed = new URL(url); } catch { return { ok: false, status: 0, error: "invalid URL" }; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, status: 0, error: "only http/https supported" };
  }
  const signal = AbortSignal.timeout(timeoutMs);
  const target = await checkTarget(parsed, lookup, signal);
  if (target.error) return { ok: false, status: 0, error: target.error };
  if (!target.addresses) return { ok: false, blocked: true, status: 0, reason: "internal-address", error: "refused internal address" };

  const reqHeaders = {
    "content-type": contentType,
    accept: "application/json",
    "content-length": String(bodyBytes.length),
    "user-agent": "gskills-pulse/1.0 (official public API client)",
    ...headers,
  };

  const doRequest = requestImpl || (parsed.protocol === "https:" ? https.request : http.request);
  return new Promise((resolvePromise) => {
    let settled = false;
    const onAbort = () => {
      settle({ ok: false, status: 0, error: "request timed out" });
      try { req.destroy(); } catch {}
    };
    const settle = (result) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolvePromise(result);
    };
    const req = doRequest(
      parsed,
      { method: "POST", headers: reqHeaders, signal, lookup: pinnedLookup(target.addresses), agent: false },
      (res) => {
        const chunks = [];
        let size = 0;
        let overflow = false;
        const status = res.statusCode || 0;
        res.on("data", (chunk) => {
          if (overflow) return;
          size += chunk.byteLength;
          if (size <= maxBytes) chunks.push(chunk);
          else {
            overflow = true;
            settle({ ok: false, status, error: "response exceeded maxBytes" });
            res.destroy();
          }
        });
        res.on("end", () => {
          if (overflow) return settle({ ok: false, status, error: "response exceeded maxBytes" });
          const text = Buffer.concat(chunks).toString("utf8");
          const retryAfter = res.headers["retry-after"] || null;
          settle({ ok: status >= 200 && status < 300, status, retryAfter, body: text });
        });
        res.on("close", () => {
          if (overflow) return settle({ ok: false, status, error: "response exceeded maxBytes" });
          settle({ ok: false, status, error: "response stream closed before end" });
        });
        res.on("error", (err) => settle({ ok: false, status: 0, error: err?.message || "response stream error" }));
      },
    );
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => settle({ ok: false, status: 0, error: err?.message || "request failed" }));
    req.write(bodyBytes);
    req.end();
  });
}

async function pinnedJsonPost(url, payload, headers, { timeoutMs, maxBytes, lookup, postImpl, requestImpl }) {
  if (postImpl) {
    return postImpl(url, payload, headers, { timeoutMs, maxBytes });
  }
  const bodyBytes = Buffer.from(JSON.stringify(payload), "utf8");
  return pinnedPost(url, bodyBytes, "application/json", headers, { timeoutMs, maxBytes, lookup, requestImpl });
}

export async function pinnedFormPost(url, payload, headers, { timeoutMs, maxBytes, lookup, postImpl, requestImpl }) {
  if (postImpl) {
    return postImpl(url, payload, headers, { timeoutMs, maxBytes, contentType: "application/x-www-form-urlencoded" });
  }
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(payload || {})) {
    if (v !== undefined && v !== null) params.append(k, String(v));
  }
  const bodyBytes = Buffer.from(params.toString(), "utf8");
  return pinnedPost(url, bodyBytes, "application/x-www-form-urlencoded", headers, { timeoutMs, maxBytes, lookup, requestImpl });
}

async function fetchWith429Retry(fn, { maxRetries, backoffMs, sleep }) {
  let attempt = 0;
  for (;;) {
    const res = await fn();
    if (res.status !== 429 || attempt >= maxRetries) return res;
    attempt++;
    const retryAfterSec = Number(res.retryAfter);
    const delay = Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(2000, retryAfterSec * 1000)
      : Math.min(2000, backoffMs * attempt);
    await sleep(delay);
  }
}

async function safeGet(url, { headers = {}, accept = "application/json", allowCrossSite = true, cfg, lookup, fetchImpl, sleep }) {
  return fetchWith429Retry(async () => {
    const res = await fetchPage(url, {
      allowCrossSite,
      maxBytes: cfg.max_bytes,
      timeoutMs: cfg.timeout_ms,
      accept,
      headers,
      minTextChars: 0,
      lookup,
      fetchImpl,
    });
    return res;
  }, { maxRetries: cfg.max_429_retries, backoffMs: cfg.retry_backoff_ms, sleep });
}

async function fetchHn(topic, ctx) {
  const sinceSec = Math.floor(ctx.windowStartMs / 1000);
  const url =
    "https://hn.algolia.com/api/v1/search_by_date?query=" +
    encodeURIComponent(topic) +
    "&tags=(story,show_hn,ask_hn)&hitsPerPage=" +
    ctx.cfg.limit_per_source +
    "&numericFilters=created_at_i>" +
    sinceSec;
  const res = await safeGet(url, ctx);
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.detail || res.error || "HN fetch failed", items: [] };
  const data = JSON.parse(res.body);
  const items = (data.hits || []).map((h) => ({
    source: "hn",
    title: h.title || h.story_title || "",
    url: h.url || ("https://news.ycombinator.com/item?id=" + h.objectID),
    published_at: h.created_at || h.created_at_i,
    author: h.author || null,
    engagement: (Number(h.points) || 0) + (Number(h.num_comments) || 0) * 1.5,
    metrics: { points: Number(h.points) || 0, comments: Number(h.num_comments) || 0 },
  })).filter((i) => i.title && i.url);
  return { ok: true, items };
}

async function fetchGithub(topic, ctx) {
  const sinceDate = new Date(ctx.windowStartMs).toISOString().slice(0, 10);
  const q = topic + " is:public pushed:>=" + sinceDate;
  const url =
    "https://api.github.com/search/repositories?q=" +
    encodeURIComponent(q) +
    "&sort=updated&order=desc&per_page=" +
    Math.min(30, ctx.cfg.limit_per_source);
  const headers = { accept: "application/vnd.github+json" };
  const token = readEnv("GITHUB_TOKEN", { env: ctx.env });
  if (token) headers.authorization = "Bearer " + token;
  const res = await safeGet(url, { ...ctx, headers, accept: "application/vnd.github+json" });
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.detail || res.error || "GitHub fetch failed", items: [] };
  const data = JSON.parse(res.body);
  const items = (data.items || [])
    .filter((repo) => repo && repo.private !== true && repo.visibility !== "private" && repo.visibility !== "internal")
    .map((repo) => ({
      source: "github",
      title: repo.full_name + (repo.description ? " — " + repo.description : ""),
      url: repo.html_url,
      published_at: repo.pushed_at || repo.created_at,
      author: repo.owner?.login || null,
      engagement: (Number(repo.stargazers_count) || 0) + (Number(repo.forks_count) || 0) * 2,
      metrics: { stars: Number(repo.stargazers_count) || 0, forks: Number(repo.forks_count) || 0 },
    }))
    .filter((i) => i.title && i.url);
  return { ok: true, items };
}

async function fetchBluesky(topic, ctx) {
  const sinceIso = new Date(ctx.windowStartMs).toISOString();
  const untilIso = new Date(ctx.nowMs).toISOString();
  const url =
    "https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=" +
    encodeURIComponent(topic) +
    "&since=" + encodeURIComponent(sinceIso) +
    "&until=" + encodeURIComponent(untilIso) +
    "&limit=" + Math.min(25, ctx.cfg.limit_per_source);
  const res = await safeGet(url, ctx);
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.detail || res.error || "Bluesky fetch failed", items: [] };
  const data = JSON.parse(res.body);
  const items = (data.posts || []).map((p) => {
    const handle = p.author?.handle || "bsky.social";
    const rkey = String(p.uri || "").split("/").pop() || "";
    const webUrl = rkey ? "https://bsky.app/profile/" + handle + "/post/" + rkey : "";
    const text = String(p.record?.text || "").replace(/\s+/g, " ").trim();
    return {
      source: "bluesky",
      title: text.slice(0, 140),
      url: webUrl,
      published_at: p.record?.createdAt || p.indexedAt,
      author: handle,
      engagement: (Number(p.likeCount) || 0) + (Number(p.repostCount) || 0) * 2 + (Number(p.replyCount) || 0),
      metrics: { likes: Number(p.likeCount) || 0, reposts: Number(p.repostCount) || 0, replies: Number(p.replyCount) || 0 },
    };
  }).filter((i) => i.title && i.url);
  return { ok: true, items };
}

async function fetchArxiv(topic, ctx) {
  const url =
    "https://export.arxiv.org/api/query?search_query=" +
    encodeURIComponent("all:" + topic) +
    "&sortBy=submittedDate&sortOrder=descending&max_results=" +
    Math.min(25, ctx.cfg.limit_per_source);
  const res = await safeGet(url, { ...ctx, accept: "application/atom+xml,application/xml,text/xml" });
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.detail || res.error || "arXiv fetch failed", items: [] };
  const items = parseFeedXml(res.body, "arxiv");
  return { ok: true, items };
}

async function fetchDevto(topic, ctx) {
  const tag = topic.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 30);
  const url =
    "https://dev.to/api/articles?tag=" +
    encodeURIComponent(tag) +
    "&top=" + Math.min(30, ctx.days) +
    "&per_page=" + Math.min(25, ctx.cfg.limit_per_source);
  const res = await safeGet(url, ctx);
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.detail || res.error || "Dev.to fetch failed", items: [] };
  const data = JSON.parse(res.body);
  const items = (Array.isArray(data) ? data : []).map((a) => ({
    source: "devto",
    title: a.title || "",
    url: a.canonical_url || a.url || "",
    published_at: a.published_timestamp || a.published_at,
    author: a.user?.username || null,
    engagement: (Number(a.public_reactions_count) || 0) + (Number(a.comments_count) || 0) * 2,
    metrics: { reactions: Number(a.public_reactions_count) || 0, comments: Number(a.comments_count) || 0 },
  })).filter((i) => i.title && i.url);
  return { ok: true, items };
}

async function fetchReddit(topic, ctx) {
  // Uses official public Reddit JSON feed (or OAuth bearer if credentials configured); zero cookie/session scraping.
  const clientId = readEnv("REDDIT_CLIENT_ID", { env: ctx.env });
  const clientSecret = readEnv("REDDIT_CLIENT_SECRET", { env: ctx.env });
  const headers = { "user-agent": "gskills-pulse/1.0 (official public feed reader)" };
  let baseUrl = "https://www.reddit.com/search.json";
  let bearer = ctx.redditToken || null;
  if (!bearer && clientId && clientSecret) {
    const authRes = await pinnedFormPost(
      "https://www.reddit.com/api/v1/access_token",
      { grant_type: "client_credentials" },
      {
        authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
        "user-agent": headers["user-agent"],
      },
      { timeoutMs: ctx.cfg.timeout_ms, maxBytes: 65536, lookup: ctx.lookup, postImpl: ctx.postImpl, requestImpl: ctx.requestImpl },
    );
    if (authRes?.ok) {
      try { bearer = JSON.parse(authRes.body)?.access_token || null; } catch {}
    }
  }
  if (clientId && clientSecret && bearer) {
    baseUrl = "https://oauth.reddit.com/search";
    headers.authorization = "Bearer " + bearer;
  }
  const url =
    baseUrl +
    "?q=" + encodeURIComponent(topic) +
    "&sort=top&t=month&limit=" + Math.min(25, ctx.cfg.limit_per_source) +
    "&raw_json=1";
  const res = await safeGet(url, { ...ctx, headers });
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.detail || res.error || "Reddit feed failed", items: [] };
  const data = JSON.parse(res.body);
  const children = data?.data?.children || [];
  const items = children.map((c) => c?.data).filter(Boolean).map((p) => ({
    source: "reddit",
    title: p.title || "",
    url: p.url && /^https?:\/\//i.test(p.url) && !p.is_self ? p.url : ("https://www.reddit.com" + (p.permalink || "")),
    published_at: p.created_utc,
    author: p.author || null,
    engagement: (Number(p.score) || 0) + (Number(p.num_comments) || 0) * 1.5,
    metrics: { score: Number(p.score) || 0, comments: Number(p.num_comments) || 0, subreddit: p.subreddit || null },
  })).filter((i) => i.title && i.url);
  return { ok: true, items };
}

async function fetchRssFeeds(rssUrls, ctx) {
  const allItems = [];
  const errors = [];
  let okFeeds = 0;
  for (const rssUrl of rssUrls) {
    const safeRss = sanitizeUrlForReport(rssUrl);
    try {
      const parsedUrl = new URL(String(rssUrl || "").trim());
      if (parsedUrl.username || parsedUrl.password) {
        errors.push(safeRss + ": refused RSS URL with embedded credentials");
        continue;
      }
    } catch {}
    const res = await safeGet(rssUrl, {
      ...ctx,
      accept: "application/rss+xml,application/atom+xml,application/xml,text/xml,*/*;q=0.1",
      allowCrossSite: true,
    });
    if (!res.ok) {
      errors.push(safeRss + ": " + scrubUserinfoAndSecrets(res.detail || res.error || "fetch failed"));
      continue;
    }
    try {
      const parsed = parseFeedXml(res.body, "rss");
      allItems.push(...parsed);
      okFeeds++;
    } catch (err) {
      errors.push(safeRss + ": " + scrubUserinfoAndSecrets(err?.message || "invalid feed XML"));
    }
  }
  if (okFeeds === 0 && errors.length > 0) {
    return { ok: false, status: 0, error: errors.join("; "), items: [], ok_feeds: 0, failed_feeds: errors.length };
  }
  return {
    ok: true,
    partial: errors.length > 0,
    items: allItems,
    warnings: errors,
    ok_feeds: okFeeds,
    failed_feeds: errors.length,
  };
}

async function fetchExa(topic, ctx) {
  const apiKey = readEnv("EXA_API_KEY", { env: ctx.env });
  if (!apiKey) return { skipped: true, reason: "EXA_API_KEY not set", items: [] };
  const res = await fetchWith429Retry(
    () =>
      pinnedJsonPost(
        "https://api.exa.ai/search",
        {
          query: topic,
          numResults: Math.min(20, ctx.cfg.limit_per_source),
          startPublishedDate: new Date(ctx.windowStartMs).toISOString(),
          endPublishedDate: new Date(ctx.nowMs).toISOString(),
        },
        { "x-api-key": apiKey },
        { timeoutMs: ctx.cfg.timeout_ms, maxBytes: ctx.cfg.max_bytes, lookup: ctx.lookup, postImpl: ctx.postImpl },
      ),
    { maxRetries: ctx.cfg.max_429_retries, backoffMs: ctx.cfg.retry_backoff_ms, sleep: ctx.sleep },
  );
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.error || "Exa HTTP " + res.status, items: [] };
  const data = JSON.parse(res.body);
  const items = (data.results || []).map((r) => ({
    source: "exa",
    title: r.title || "",
    url: r.url || "",
    published_at: r.publishedDate || null,
    author: r.author || null,
    engagement: null,
  })).filter((i) => i.title && i.url);
  return { ok: true, items };
}

async function fetchX(topic, ctx) {
  const token = readEnv("X_BEARER_TOKEN", { env: ctx.env });
  if (!token) return { skipped: true, reason: "X_BEARER_TOKEN not set", items: [] };

  const pinnedXFetch = ctx.fetchImpl || (async (href, init) => {
    const parsed = new URL(href);
    const target = await checkTarget(parsed, ctx.lookup, init?.signal);
    if (target.error || !target.addresses) throw new Error(target.error || "refused internal address");
    return pinnedFetch(target.addresses, { maxBytes: ctx.cfg.max_bytes, accept: "application/json" })(href, init);
  });

  const res = await fetchWith429Retry(
    () =>
      searchRecent(topic + " -is:retweet", {
        maxResults: Math.min(25, Math.max(10, ctx.cfg.limit_per_source)),
        env: ctx.env,
        fetchImpl: pinnedXFetch,
        timeoutMs: ctx.cfg.timeout_ms,
      }),
    { maxRetries: ctx.cfg.max_429_retries, backoffMs: ctx.cfg.retry_backoff_ms, sleep: ctx.sleep },
  );
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.error || "X API error", items: [] };
  const usersById = new Map((res.includes?.users || []).map((u) => [u.id, u.username]));
  const tweets = Array.isArray(res.data) ? res.data : [];
  const items = tweets.map((t) => {
    const handle = usersById.get(t.author_id) || "i";
    const m = t.public_metrics || {};
    return {
      source: "x",
      title: String(t.text || "").replace(/\s+/g, " ").trim().slice(0, 140),
      url: "https://x.com/" + handle + "/status/" + t.id,
      published_at: t.created_at,
      author: handle,
      engagement: (Number(m.like_count) || 0) + (Number(m.retweet_count) || 0) * 2 + (Number(m.reply_count) || 0) + (Number(m.quote_count) || 0) * 2,
      metrics: m,
    };
  }).filter((i) => i.title && i.url);
  return { ok: true, items };
}

async function fetchYoutube(topic, ctx) {
  const apiKey = readEnv("YOUTUBE_API_KEY", { env: ctx.env });
  if (!apiKey) return { skipped: true, reason: "YOUTUBE_API_KEY not set", items: [] };
  const url =
    "https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=date&maxResults=" +
    Math.min(20, ctx.cfg.limit_per_source) +
    "&q=" + encodeURIComponent(topic) +
    "&publishedAfter=" + encodeURIComponent(new Date(ctx.windowStartMs).toISOString()) +
    "&publishedBefore=" + encodeURIComponent(new Date(ctx.nowMs).toISOString()) +
    "&key=" + encodeURIComponent(apiKey);
  const res = await safeGet(url, ctx);
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.detail || res.error || "YouTube API failed", items: [] };
  const data = JSON.parse(res.body);
  const items = (data.items || []).map((v) => ({
    source: "youtube",
    title: v.snippet?.title || "",
    url: v.id?.videoId ? "https://www.youtube.com/watch?v=" + v.id.videoId : "",
    published_at: v.snippet?.publishedAt || null,
    author: v.snippet?.channelTitle || null,
    engagement: null,
  })).filter((i) => i.title && i.url);
  return { ok: true, items };
}

async function fetchPerplexity(topic, ctx) {
  const apiKey = readEnv("PERPLEXITY_API_KEY", { env: ctx.env });
  if (!apiKey) return { skipped: true, reason: "PERPLEXITY_API_KEY not set", items: [] };
  const res = await fetchWith429Retry(
    () =>
      pinnedJsonPost(
        "https://api.perplexity.ai/chat/completions",
        {
          model: "sonar",
          search_recency_filter: ctx.days <= 7 ? "week" : "month",
          messages: [{ role: "user", content: "List recent verified public developments on: " + topic }],
        },
        { authorization: "Bearer " + apiKey },
        { timeoutMs: ctx.cfg.timeout_ms, maxBytes: ctx.cfg.max_bytes, lookup: ctx.lookup, postImpl: ctx.postImpl },
      ),
    { maxRetries: ctx.cfg.max_429_retries, backoffMs: ctx.cfg.retry_backoff_ms, sleep: ctx.sleep },
  );
  if (!res.ok) return { ok: false, status: res.status ?? 0, error: res.error || "Perplexity HTTP " + res.status, items: [] };
  const data = JSON.parse(res.body);
  const results = Array.isArray(data.search_results) ? data.search_results : [];
  const items = results.map((r) => ({
    source: "perplexity",
    title: r.title || r.url || "",
    url: r.url || "",
    published_at: r.date || r.published_at || null,
    author: null,
    engagement: null,
  })).filter((i) => i.title && i.url);
  return { ok: true, items };
}

export function processPulseItems(rawItems, { nowMs, days, config = DEFAULT_CONFIG } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const windowStartMs = nowMs - days * 86_400_000;
  const excluded = { undated: 0, stale: 0, future: 0, invalid_url: 0 };
  const accepted = [];

  for (const item of rawItems || []) {
    const canonical = canonicalizeUrl(item.url);
    if (!canonical) { excluded.invalid_url++; continue; }
    const displayUrl = sanitizeUrlForReport(canonical);
    const ts = parseTimestampMs(item.published_at);
    if (ts === null) { excluded.undated++; continue; }
    if (ts < windowStartMs) { excluded.stale++; continue; }
    if (ts > nowMs) { excluded.future++; continue; }
    accepted.push({
      source: String(item.source || "unknown"),
      title: String(item.title || "").trim(),
      dedup_key: canonical,
      url: displayUrl,
      published_at: new Date(ts).toISOString(),
      published_ms: ts,
      author: item.author || null,
      engagement: typeof item.engagement === "number" && Number.isFinite(item.engagement) && item.engagement >= 0 ? item.engagement : null,
      metrics: item.metrics || null,
    });
  }

  // Per-source log1p engagement max for cross-platform normalization
  const sourceMaxLog = new Map();
  for (const it of accepted) {
    if (it.engagement === null) continue;
    const lg = Math.log1p(it.engagement);
    if (lg > (sourceMaxLog.get(it.source) ?? 0)) sourceMaxLog.set(it.source, lg);
  }

  // Exact canonical URL deduplication across sources
  const byUrl = new Map();
  for (const it of accepted) {
    const maxLg = sourceMaxLog.get(it.source);
    const normEng = it.engagement === null ? 0.5 : (maxLg > 0 ? Math.log1p(it.engagement) / maxLg : 0.5);
    const existing = byUrl.get(it.dedup_key);
    if (!existing) {
      byUrl.set(it.dedup_key, {
        title: it.title,
        url: it.url,
        published_at: it.published_at,
        published_ms: it.published_ms,
        sources: [it.source],
        primary_source: it.source,
        authors: it.author ? [it.author] : [],
        raw_engagements: { [it.source]: it.engagement },
        norm_engagement: normEng,
        tokens: tokenizeTitle(it.title),
      });
    } else {
      if (!existing.sources.includes(it.source)) existing.sources.push(it.source);
      if (it.author && !existing.authors.includes(it.author)) existing.authors.push(it.author);
      if (it.published_ms < existing.published_ms) {
        existing.published_ms = it.published_ms;
        existing.published_at = it.published_at;
      }
      if (existing.raw_engagements[it.source] == null || (it.engagement ?? -1) > existing.raw_engagements[it.source]) {
        existing.raw_engagements[it.source] = it.engagement;
      }
      if (normEng > existing.norm_engagement) existing.norm_engagement = normEng;
    }
  }

  const deduped = [...byUrl.values()];
  const exactDuplicatesMerged = accepted.length - deduped.length;

  // Compute engagement + recency + corroboration normalized score (0-100)
  const halfLifeDays = Math.max(1, days / 2);
  for (const item of deduped) {
    const ageDays = Math.max(0, (nowMs - item.published_ms) / 86_400_000);
    const recency = Math.exp(-ageDays / halfLifeDays);
    const corroboration = Math.min(1, (item.sources.length - 1) / 2);
    const rawScore =
      cfg.weight_engagement * item.norm_engagement +
      cfg.weight_recency * recency +
      cfg.weight_corroboration * (0.25 + 0.75 * corroboration);
    item.age_days = round2(ageDays);
    item.recency_score = round2(recency);
    item.engagement_norm = round2(item.norm_engagement);
    item.score = round2(Math.min(100, Math.max(0, rawScore * 100)));
  }

  deduped.sort((a, b) => b.score - a.score || b.published_ms - a.published_ms || a.url.localeCompare(b.url));

  // Token-Jaccard clustering of near-duplicate stories across sources
  const clusters = [];
  for (const item of deduped) {
    let matched = null;
    for (const cluster of clusters) {
      if (jaccardSimilarity(item.tokens, cluster.tokens) >= cfg.cluster_threshold) {
        matched = cluster;
        break;
      }
    }
    if (!matched) {
      clusters.push({
        lead_title: item.title,
        lead_url: item.url,
        published_at: item.published_at,
        sources: [...item.sources],
        score: item.score,
        tokens: new Set(item.tokens),
        items: [item],
      });
    } else {
      matched.items.push(item);
      for (const s of item.sources) if (!matched.sources.includes(s)) matched.sources.push(s);
      for (const t of item.tokens) matched.tokens.add(t);
      const boost = Math.min(10, (matched.sources.length - 1) * 4);
      matched.score = round2(Math.min(100, Math.max(matched.score, item.score) + boost));
    }
  }
  clusters.sort((a, b) => b.score - a.score || b.sources.length - a.sources.length || a.lead_url.localeCompare(b.lead_url));

  const cleanItem = (it) => ({
    title: it.title,
    url: it.url,
    published_at: it.published_at,
    age_days: it.age_days,
    sources: it.sources,
    primary_source: it.primary_source,
    authors: it.authors,
    raw_engagements: it.raw_engagements,
    engagement_norm: it.engagement_norm,
    recency_score: it.recency_score,
    score: it.score,
  });

  return {
    window: {
      start: new Date(windowStartMs).toISOString(),
      end: new Date(nowMs).toISOString(),
      days,
    },
    stats: {
      raw_items: (rawItems || []).length,
      in_window_items: accepted.length,
      deduped_items: deduped.length,
      exact_duplicates_merged: exactDuplicatesMerged,
      clusters_count: clusters.length,
      excluded,
    },
    items: deduped.slice(0, cfg.top).map(cleanItem),
    clusters: clusters.slice(0, cfg.top).map((c) => ({
      lead_title: c.lead_title,
      lead_url: c.lead_url,
      published_at: c.published_at,
      sources: c.sources,
      cross_source_count: c.sources.length,
      item_count: c.items.length,
      score: c.score,
      urls: c.items.map((i) => i.url),
    })),
  };
}

export async function runPulse({
  topic,
  days = DEFAULT_CONFIG.days,
  now,
  sources,
  rssUrls = [],
  minSources,
  top,
  fixtures = null,
  config = DEFAULT_CONFIG,
  env = process.env,
  lookup,
  fetchImpl,
  postImpl,
  requestImpl,
  sleep = defaultSleep,
} = {}) {
  if (typeof topic !== "string" || !topic.trim()) {
    throw schemaError("/topic", "non-empty topic string", String(topic), {
      skill: SKILL,
      prefix: PREFIX,
      example: '"postgres vector search"',
    });
  }
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw schemaError("/days", "integer in [1, 365]", String(days), { skill: SKILL, prefix: PREFIX });
  }
  const nowMs = now !== undefined ? parseTimestampMs(now) : Date.now();
  if (nowMs === null) {
    throw schemaError("/now", "valid ISO-8601 timestamp", String(now), { skill: SKILL, prefix: PREFIX, example: '"2026-12-07T00:00:00Z"' });
  }
  const cfg = {
    ...DEFAULT_CONFIG,
    ...config,
    days,
    min_sources: minSources ?? config.min_sources ?? DEFAULT_CONFIG.min_sources,
    top: top ?? config.top ?? DEFAULT_CONFIG.top,
  };
  if (!Number.isInteger(cfg.min_sources) || cfg.min_sources < 1) {
    throw schemaError("/min_sources", "integer >= 1", String(cfg.min_sources), { skill: SKILL, prefix: PREFIX });
  }
  if (!Number.isInteger(cfg.top) || cfg.top < 1 || cfg.top > 500) {
    throw schemaError("/top", "integer in [1, 500]", String(cfg.top), { skill: SKILL, prefix: PREFIX });
  }
  if (!Number.isInteger(cfg.limit_per_source) || cfg.limit_per_source < 1 || cfg.limit_per_source > 100) {
    throw schemaError("/config/limit_per_source", "integer in [1, 100]", String(cfg.limit_per_source), { skill: SKILL, prefix: PREFIX });
  }
  if (!Number.isFinite(cfg.timeout_ms) || cfg.timeout_ms < 100 || cfg.timeout_ms > 120000) {
    throw schemaError("/config/timeout_ms", "number in [100, 120000]", String(cfg.timeout_ms), { skill: SKILL, prefix: PREFIX });
  }
  if (!Number.isInteger(cfg.max_bytes) || cfg.max_bytes < 1024 || cfg.max_bytes > 20 * 1024 * 1024) {
    throw schemaError("/config/max_bytes", "integer in [1024, 20971520]", String(cfg.max_bytes), { skill: SKILL, prefix: PREFIX });
  }
  if (!Number.isInteger(cfg.max_429_retries) || cfg.max_429_retries < 0 || cfg.max_429_retries > 5) {
    throw schemaError("/config/max_429_retries", "integer in [0, 5]", String(cfg.max_429_retries), { skill: SKILL, prefix: PREFIX });
  }
  if (!Number.isFinite(cfg.cluster_threshold) || cfg.cluster_threshold < 0 || cfg.cluster_threshold > 1) {
    throw schemaError("/config/cluster_threshold", "number in [0, 1]", String(cfg.cluster_threshold), { skill: SKILL, prefix: PREFIX });
  }

  const secretValues = collectConfiguredSecrets(env);
  const windowStartMs = nowMs - days * 86_400_000;

  // Determine active source list
  let activeSources;
  if (sources && sources.length > 0) {
    activeSources = [...new Set(sources.map((s) => String(s).trim().toLowerCase()).filter(Boolean))];
    for (const s of activeSources) {
      if (!ALL_SUPPORTED_SOURCES.includes(s)) {
        throw new SkillError(
          makeErrorCode(PREFIX, "USAGE"),
          "Unknown source adapter: " + s,
          {
            skill: SKILL,
            exitCode: EXIT_CODES.USAGE,
            side_effects: "none",
            retries_safe: 0,
            fix: "Supported sources: " + ALL_SUPPORTED_SOURCES.join(", "),
          },
        );
      }
    }
  } else if (fixtures) {
    activeSources = Object.keys(fixtures);
  } else {
    activeSources = [...DEFAULT_PUBLIC_SOURCES];
    if (rssUrls.length > 0) activeSources.push("rss");
    if (readEnv("EXA_API_KEY", { env })) activeSources.push("exa");
    if (readEnv("X_BEARER_TOKEN", { env })) activeSources.push("x");
    if (readEnv("YOUTUBE_API_KEY", { env })) activeSources.push("youtube");
    if (readEnv("PERPLEXITY_API_KEY", { env })) activeSources.push("perplexity");
    if (readEnv("REDDIT_CLIENT_ID", { env }) && readEnv("REDDIT_CLIENT_SECRET", { env })) activeSources.push("reddit");
  }

  const bySource = {};
  const rawItems = [];
  let okCount = 0;
  let failedCount = 0;
  let partialCount = 0;
  let skippedCount = 0;

  if (fixtures) {
    for (const src of activeSources) {
      const entry = fixtures[src];
      if (!entry || entry.skipped) {
        skippedCount++;
        bySource[src] = { status: "skipped", reason: entry?.reason || "not in fixtures", count: 0 };
        continue;
      }
      if (entry.error || entry.ok === false) {
        failedCount++;
        bySource[src] = { status: "failed", error: scrubSecrets(entry.error || "fixture error", secretValues), count: 0 };
        continue;
      }
      const list = Array.isArray(entry) ? entry : (Array.isArray(entry.items) ? entry.items : []);
      okCount++;
      bySource[src] = { status: "ok", count: list.length };
      for (const it of list) rawItems.push({ ...it, source: it.source || src });
    }
  } else {
    const ctx = { cfg, days, nowMs, windowStartMs, env, lookup, fetchImpl, postImpl, requestImpl, sleep };
    const adapters = {
      hn: () => fetchHn(topic, ctx),
      github: () => fetchGithub(topic, ctx),
      bluesky: () => fetchBluesky(topic, ctx),
      arxiv: () => fetchArxiv(topic, ctx),
      devto: () => fetchDevto(topic, ctx),
      reddit: () => fetchReddit(topic, ctx),
      rss: () => (rssUrls.length ? fetchRssFeeds(rssUrls, ctx) : Promise.resolve({ skipped: true, reason: "no --rss-url supplied", items: [] })),
      exa: () => fetchExa(topic, ctx),
      x: () => fetchX(topic, ctx),
      youtube: () => fetchYoutube(topic, ctx),
      perplexity: () => fetchPerplexity(topic, ctx),
    };

    const settled = await Promise.all(
      activeSources.map(async (src) => {
        try {
          const r = await adapters[src]();
          return { src, r };
        } catch (err) {
          return { src, r: { ok: false, error: err?.message || "adapter exception", items: [] } };
        }
      }),
    );

    for (const { src, r } of settled) {
      if (r.skipped) {
        skippedCount++;
        bySource[src] = { status: "skipped", reason: r.reason, count: 0 };
      } else if (!r.ok) {
        failedCount++;
        bySource[src] = { status: "failed", status_code: r.status ?? null, error: scrubUserinfoAndSecrets(r.error || "adapter failed", secretValues), count: 0 };
      } else if (r.partial || (Array.isArray(r.warnings) && r.warnings.length > 0)) {
        okCount++;
        partialCount++;
        const cleanedWarnings = (r.warnings || []).map((w) => scrubUserinfoAndSecrets(String(w), secretValues));
        bySource[src] = {
          status: "partial",
          count: r.items.length,
          ...(Number.isInteger(r.ok_feeds) ? { ok_feeds: r.ok_feeds } : {}),
          ...(Number.isInteger(r.failed_feeds) ? { failed_feeds: r.failed_feeds } : {}),
          warnings: cleanedWarnings,
        };
        rawItems.push(...r.items);
      } else {
        okCount++;
        bySource[src] = { status: "ok", count: r.items.length };
        rawItems.push(...r.items);
      }
    }
  }

  const attemptedTotal = okCount + failedCount;
  const coverage = {
    ok: okCount,
    total: attemptedTotal,
    failed: failedCount,
    partial: partialCount,
    skipped: skippedCount,
    min_sources: cfg.min_sources,
    status: okCount < cfg.min_sources ? "insufficient" : ((failedCount > 0 || partialCount > 0) ? "partial" : "full"),
    by_source: bySource,
  };

  if (okCount < cfg.min_sources) {
    throw new SkillError(
      makeErrorCode(PREFIX, "NO_COVERAGE"),
      "Only " + okCount + " of " + attemptedTotal + " source(s) succeeded (required --min-sources " + cfg.min_sources + ").",
      {
        skill: SKILL,
        exitCode: EXIT_CODES.UNAVAILABLE,
        side_effects: "none",
        retries_safe: 1,
        fix: "Check network/API availability, lower --min-sources, or run offline with --fixtures <file.json>.",
        context: scrubObject({ coverage }, secretValues),
      },
    );
  }

  const processed = processPulseItems(rawItems, { nowMs, days, config: cfg });
  const report = scrubObject(
    {
      ok: true,
      topic: topic.trim(),
      coverage,
      ...processed,
      effective_config: cfg,
    },
    secretValues,
    { redactShapes: true },
  );

  return report;
}

function formatHuman(report, { markdown = false } = {}) {
  const lines = [];
  if (markdown) {
    lines.push("# Last " + report.window.days + " Days Pulse: " + report.topic);
    lines.push("");
    lines.push(
      "- **Window:** `" + report.window.start + "` to `" + report.window.end + "`" +
      " | **Coverage:** " + report.coverage.ok + "/" + report.coverage.total + " (" + report.coverage.status + ")" +
      " | **Items:** " + report.stats.deduped_items + " deduped (" + report.stats.exact_duplicates_merged + " exact merges, " + report.stats.clusters_count + " clusters)",
    );
    lines.push(
      "- **Excluded:** undated=" + report.stats.excluded.undated +
      ", stale=" + report.stats.excluded.stale +
      ", future=" + report.stats.excluded.future,
    );
    lines.push("");
    for (let i = 0; i < report.items.length; i++) {
      const it = report.items[i];
      lines.push((i + 1) + ". **[" + it.title + "](" + it.url + ")** — score " + it.score + " | " + it.sources.join("+") + " | " + it.published_at.slice(0, 10));
    }
  } else {
    lines.push("Last " + report.window.days + " Days Pulse: " + report.topic);
    lines.push(
      "  Window: " + report.window.start.slice(0, 10) + " .. " + report.window.end.slice(0, 10) +
      " | Coverage: " + report.coverage.ok + "/" + report.coverage.total + " (" + report.coverage.status + ")",
    );
    lines.push(
      "  Items: " + report.stats.deduped_items + " unique (" + report.stats.exact_duplicates_merged + " URL merges, " +
      report.stats.clusters_count + " clusters) | Excluded: stale=" + report.stats.excluded.stale +
      ", future=" + report.stats.excluded.future + ", undated=" + report.stats.excluded.undated,
    );
    lines.push("");
    for (let i = 0; i < report.items.length; i++) {
      const it = report.items[i];
      lines.push("  " + (i + 1) + ". [" + it.score + "] (" + it.sources.join("+") + ", " + it.published_at.slice(0, 10) + ") " + it.title);
      lines.push("     " + it.url);
    }
  }
  return lines.join("\n") + "\n";
}

const SELFTEST_CASES = [
  {
    name: "strict-30d-window-dedup-and-clustering",
    run: async () => {
      const report = await runPulse({
        topic: "local sql analytics",
        days: 30,
        now: "2026-12-07T00:00:00Z",
        fixtures: {
          hn: [
            { title: "Fast local SQL engine 2.0 release", url: "https://example.com/release?utm_source=hn", published_at: "2026-12-05T12:00:00Z", engagement: 420 },
            { title: "Stale item from 45 days ago", url: "https://example.com/old", published_at: "2026-10-20T00:00:00Z", engagement: 900 },
            { title: "Future timestamp item", url: "https://example.com/future", published_at: "2026-12-09T00:00:00Z", engagement: 500 },
            { title: "Undated item", url: "https://example.com/nodate", published_at: "", engagement: 300 },
          ],
          github: [
            { title: "Fast local SQL engine 2.0 release notes", url: "https://www.example.com/release/?ref=gh", published_at: "2026-12-05T10:00:00Z", engagement: 1800 },
          ],
        },
      });
      if (report.stats.deduped_items !== 1) throw new Error("expected 1 deduped item, got " + report.stats.deduped_items);
      if (report.stats.exact_duplicates_merged !== 1) throw new Error("expected 1 exact URL merge");
      if (report.stats.excluded.stale !== 1 || report.stats.excluded.future !== 1 || report.stats.excluded.undated !== 1) {
        throw new Error("expected 1 stale + 1 future + 1 undated excluded");
      }
      if (report.items[0].sources.length !== 2) throw new Error("expected 2 merged sources");
      return { ok: true, detail: "window bounds + URL dedup + cross-source merge verified" };
    },
  },
  {
    name: "coverage-gate-exits-4-when-below-min-sources",
    run: async () => {
      let caught = false;
      try {
        await runPulse({
          topic: "test",
          now: "2026-12-07T00:00:00Z",
          minSources: 2,
          fixtures: {
            hn: [{ title: "Only one ok", url: "https://example.com/1", published_at: "2026-12-06T00:00:00Z", engagement: 10 }],
            github: { ok: false, error: "rate limited" },
          },
        });
      } catch (err) {
        if (err instanceof SkillError && err.code === "GSKILLS_PULSE_NO_COVERAGE" && err.exitCode === EXIT_CODES.UNAVAILABLE) {
          caught = true;
        } else {
          throw err;
        }
      }
      if (!caught) throw new Error("expected GSKILLS_PULSE_NO_COVERAGE exit 4");
      return { ok: true, detail: "exit 4 coverage gate verified" };
    },
  },
  {
    name: "ssrf-refuses-internal-rss-url",
    run: async () => {
      let caught = false;
      try {
        await runPulse({
          topic: "test",
          now: "2026-12-07T00:00:00Z",
          sources: ["rss"],
          rssUrls: ["http://" + [127, 0, 0, 1].join(".") + "/private.xml"],
          minSources: 1,
        });
      } catch (err) {
        if (err instanceof SkillError && err.code === "GSKILLS_PULSE_NO_COVERAGE") caught = true;
        else throw err;
      }
      if (!caught) throw new Error("expected internal RSS URL to be refused");
      return { ok: true, detail: "internal RSS URL refused via lib/fetch-page.mjs" };
    },
  },
];

export async function runPulseCli(argv = process.argv.slice(2), io = {}) {
  const env = io.env || process.env;
  const secretValues = collectConfiguredSecrets(env);
  return runCli({
    skill: SKILL,
    prefix: PREFIX,
    argv,
    usage: USAGE,
    secretValues,
    spec: {
      days: { type: "number", default: undefined },
      now: { type: "string", default: undefined },
      sources: { type: "string", default: undefined },
      "rss-url": { type: "multi", default: [] },
      "min-sources": { type: "number", default: undefined },
      top: { type: "number", default: undefined },
      fixtures: { type: "string", default: undefined },
      markdown: { type: "boolean", default: false },
      out: { type: "string", default: undefined },
    },
    selftest: SELFTEST_CASES,
    stdout: io.stdout,
    stderr: io.stderr,
    main: async ({ flags, positionals }) => {
      const topic = positionals.join(" ").trim();
      if (!topic) {
        throw new SkillError(
          makeErrorCode(PREFIX, "USAGE"),
          "Provide a search topic argument.",
          {
            skill: SKILL,
            exitCode: EXIT_CODES.USAGE,
            side_effects: "none",
            retries_safe: 0,
            fix: "Run: " + USAGE,
          },
        );
      }
      const cfg = parseConfigOption(flags.config);
      let fixtureData = null;
      if (flags.fixtures) {
        try {
          const realFix = realpathSync(resolve(flags.fixtures));
          const fst = lstatSync(realFix);
          if (!fst.isFile() || fst.size > 16 * 1024 * 1024) {
            throw new Error("fixtures must be a regular JSON file <= 16 MiB");
          }
          fixtureData = JSON.parse(readFileSync(realFix, "utf8"));
        } catch (err) {
          throw new SkillError(
            makeErrorCode(PREFIX, "READ_FAILED"),
            "Could not load --fixtures JSON file: " + flags.fixtures,
            {
              skill: SKILL,
              exitCode: EXIT_CODES.RUNTIME,
              side_effects: "none",
              retries_safe: 0,
              fix: "Verify the fixture JSON file exists and is valid JSON.",
              cause: err,
            },
          );
        }
      }
      const sourceList = flags.sources
        ? String(flags.sources).split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

      const report = await runPulse({
        topic,
        days: flags.days ?? cfg.days,
        now: flags.now,
        sources: sourceList,
        rssUrls: flags["rss-url"] || [],
        minSources: flags["min-sources"],
        top: flags.top,
        fixtures: fixtureData,
        config: cfg,
        env,
        lookup: io.lookup,
        fetchImpl: io.fetchImpl,
        postImpl: io.postImpl,
        sleep: io.sleep,
      });

      const exitCode = report.coverage.status === "partial" ? EXIT_CODES.WARNINGS : EXIT_CODES.OK;
      report.exit_code = exitCode;
      const rendered = formatHuman(report, { markdown: Boolean(flags.markdown) });
      if (flags.out) {
        if (flags.json || flags.out.endsWith(".json")) {
          writeJsonAtomic(flags.out, report, { force: flags.force, skill: SKILL, prefix: PREFIX });
        } else {
          writeFileAtomic(flags.out, scrubSecrets(rendered, secretValues), { force: flags.force, skill: SKILL, prefix: PREFIX });
        }
      }
      return { data: report, text: rendered, exitCode };
    },
  });
}

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runPulseCli(process.argv.slice(2));
  process.exit(code);
}
