#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const FEED = "https://www.techmeme.com/feed.xml";
const ALLOWED_FEED_HOSTS = new Set(["www.techmeme.com", "techmeme.com"]);
const MAX_FEED_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20000;
const USER_AGENT = "gskills-fetch/1.0 (personal agent; one request per page)";
const USAGE = "usage: techmeme.mjs headlines [--n 10] [--meta] | since <30m|6h|2d> [--meta] | search [--meta] [--] <word...>";

const decodeEntities = (s) =>
  String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (m, n) => {
      const c = n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n);
      return Number.isInteger(c) && c >= 0 && c <= 0x10ffff ? String.fromCodePoint(c) : m;
    })
    .replace(/&amp;/g, "&")
    .trim();

export function safeHttpUrl(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = decodeEntities(raw).trim();
  if (!cleaned || /\s/.test(cleaned)) return null;
  try {
    const u = new URL(cleaned);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname || u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

function maskCdataAndComments(xml) {
  const saved = [];
  const masked = String(xml || "").replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, (m) => {
    const idx = saved.length;
    saved.push(m);
    return "\u0000XMLBLK" + idx + "\u0000";
  });
  const restore = (s) => String(s || "").replace(/\u0000XMLBLK(\d+)\u0000/g, (_, i) => saved[Number(i)]);
  return { masked, restore };
}

const rawTag = (maskedXml, restore, name) => {
  const m = maskedXml.match(new RegExp("<" + name + "(?=[\\s>/])[^>]*>([\\s\\S]*?)</" + name + "\\s*>", "i"));
  return m ? restore(m[1]) : "";
};

function validateItemNesting(masked) {
  const tokens = [...masked.matchAll(/<(\/?)item(?=[\s>/])[^>]*>/gi)];
  let depth = 0;
  for (const t of tokens) {
    if (t[1] === "/") {
      depth--;
      if (depth < 0) return false;
    } else {
      depth++;
      if (depth > 1) return false;
    }
  }
  return depth === 0;
}

export function parseFeed(xml) {
  const { masked, restore } = maskCdataAndComments(xml);
  if (
    !/<rss(?=[\s>/])/i.test(masked) ||
    !/<\/rss\s*>/i.test(masked) ||
    !/<channel(?=[\s>/])/i.test(masked) ||
    !/<\/channel\s*>/i.test(masked) ||
    !validateItemNesting(masked)
  ) {
    throw new Error("the response is not a complete RSS feed");
  }

  return [...masked.matchAll(/<item(?=[\s>/])[^>]*>([\s\S]*?)<\/item\s*>/gi)].map((m) => {
    const itemMasked = m[1];
    const rawTitle = decodeEntities(rawTag(itemMasked, restore, "title"));
    const descRaw = rawTag(itemMasked, restore, "description");
    const cdata = /<!\[CDATA\[([\s\S]*?)\]\]>/i.exec(descRaw);
    const descHtml = cdata ? cdata[1] : decodeEntities(descRaw);

    // Prefer Techmeme's structured <description> publication link before title parenthetical fallback.
    const descPubMatch = descHtml.match(/<P>\s*<A\s+HREF="https?:\/\/[^"]+"[^>]*>([^<]+)<\/A>\s*:/i);
    const descPub = descPubMatch ? decodeEntities(descPubMatch[1]) : null;
    const titleParen = rawTitle.match(/\(([^()]+)\)\s*$/);
    let source = null;
    let title = rawTitle;
    if (descPub) {
      source = descPub;
      if (titleParen && titleParen[1].trim().toLowerCase() === descPub.toLowerCase()) {
        title = rawTitle.slice(0, titleParen.index).trim();
      }
    } else if (titleParen) {
      source = titleParen[1].trim();
      title = rawTitle.slice(0, titleParen.index).trim();
    }

    const original =
      descHtml.match(/<A\s+HREF="(https?:\/\/[^"]+)"[^>]*>(?:(?!<IMG)[^<])+<\/A><\/B>/i)?.[1] ||
      descHtml.match(/<B><A\s+HREF="(https?:\/\/[^"]+)"/i)?.[1] ||
      null;
    const pubDateStr = decodeEntities(rawTag(itemMasked, restore, "pubDate"));
    const date = pubDateStr ? new Date(pubDateStr) : new Date(NaN);
    return {
      title,
      source,
      url: safeHttpUrl(original),
      discussion: safeHttpUrl(decodeEntities(rawTag(itemMasked, restore, "link"))),
      published: Number.isNaN(date.getTime()) ? null : date.toISOString(),
    };
  });
}

export function parseSince(s, now = Date.now()) {
  const m = String(s ?? "").trim().match(/^(\d+)\s*([mhd])$/);
  if (!m) throw new Error("since takes a duration like 30m, 6h or 2d");
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("since takes a positive duration like 30m, 6h or 2d");
  return now - n * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2]];
}

export function validateArgs(command, args) {
  let meta = false;
  if (command === "headlines") {
    let n = 10;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--meta") meta = true;
      else if (args[i] === "--n") {
        n = Number(args[++i]);
        if (!Number.isInteger(n) || n < 1) throw new Error("--n takes a whole number");
      } else {
        throw new Error("unknown option for headlines: " + args[i] + " (use: headlines [--n 10] [--meta])");
      }
    }
    return { command, n, meta };
  }
  if (command === "since") {
    const pos = [];
    for (const a of args) {
      if (a === "--meta") meta = true;
      else if (String(a).startsWith("-")) throw new Error("unknown option for since: " + a);
      else pos.push(a);
    }
    if (pos.length !== 1) throw new Error("since takes exactly one duration like 30m, 6h or 2d");
    parseSince(pos[0]);
    return { command, duration: pos[0], meta };
  }
  if (command === "search") {
    const terms = [];
    let literalOnly = false;
    for (const raw of args) {
      const a = String(raw ?? "");
      if (!literalOnly && a === "--") { literalOnly = true; continue; }
      if (!literalOnly && a === "--meta") { meta = true; continue; }
      if (!literalOnly && a.startsWith("-")) throw new Error("unknown option for search: " + a + " (pass -- before terms starting with -)");
      const trimmed = a.trim().toLowerCase();
      if (trimmed) terms.push(trimmed);
    }
    if (!terms.length) throw new Error("search needs at least one non-empty word or phrase");
    return { command, terms, meta };
  }
  throw new Error(USAGE);
}

const escapeRe = (s) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
function termMatches(haystack, term) {
  if (/^[a-z0-9]{1,3}$/i.test(term)) {
    return new RegExp("(?:^|[^a-z0-9])" + escapeRe(term) + "(?=$|[^a-z0-9])", "i").test(haystack);
  }
  return haystack.includes(term);
}

export function select(items, command, args, { now = Date.now() } = {}) {
  const parsed = validateArgs(command, args);
  if (parsed.command === "headlines") return items.slice(0, parsed.n);
  if (parsed.command === "since") {
    const cut = parseSince(parsed.duration, now);
    return items.filter((x) => {
      if (!x.published) return false;
      const t = Date.parse(x.published);
      return Number.isFinite(t) && t >= cut && t <= now;
    });
  }
  return items.filter((x) => {
    const hay = (x.title + " " + (x.source || "")).toLowerCase();
    return parsed.terms.some((t) => termMatches(hay, t));
  });
}

export function feedMeta(items, selected, parsed, now = Date.now()) {
  const times = items.map((x) => (x.published ? Date.parse(x.published) : NaN)).filter(Number.isFinite);
  const oldestMs = times.length ? Math.min(...times) : null;
  const newestMs = times.length ? Math.max(...times) : null;
  let window_truncated = false;
  if (parsed.command === "since" && oldestMs !== null) {
    const cut = parseSince(parsed.duration, now);
    if (cut < oldestMs) window_truncated = true;
  }
  return {
    feed_item_count: items.length,
    returned_count: selected.length,
    oldest_published: oldestMs !== null ? new Date(oldestMs).toISOString() : null,
    newest_published: newestMs !== null ? new Date(newestMs).toISOString() : null,
    window_truncated,
    items: selected,
  };
}

async function loadFetchHelpers() {
  try {
    const mod = await import("../../../lib/fetch-page.mjs");
    return {
      checkTarget: typeof mod.checkTarget === "function" ? mod.checkTarget : null,
      pinnedFetch: typeof mod.pinnedFetch === "function" ? mod.pinnedFetch : null,
    };
  } catch {
    return { checkTarget: null, pinnedFetch: null };
  }
}

export async function fetchFeed(url = FEED, { fetchImpl, checkTargetImpl, pinnedFetchImpl } = {}) {
  let u;
  try { u = new URL(url); } catch { return { ok: false, error: "invalid feed URL" }; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, error: "only http/https feed URLs are allowed" };
  const loaded = checkTargetImpl === undefined && pinnedFetchImpl === undefined ? await loadFetchHelpers() : { checkTarget: null, pinnedFetch: null };
  const checker = checkTargetImpl !== undefined ? checkTargetImpl : loaded.checkTarget;
  const pinner = pinnedFetchImpl !== undefined ? pinnedFetchImpl : loaded.pinnedFetch;
  let transport = fetchImpl ?? globalThis.fetch;
  if (checker) {
    const target = await checker(u);
    if (target?.kind || target?.error) {
      return { ok: false, error: target.error || ("refused target address (" + target.kind + ")") };
    }
    if (!fetchImpl && pinner && Array.isArray(target?.addresses) && target.addresses.length) {
      transport = pinner(target.addresses);
    }
  } else if (!fetchImpl && !ALLOWED_FEED_HOSTS.has(u.hostname.toLowerCase())) {
    return { ok: false, error: "standalone mode only allows official Techmeme feed hosts" };
  }
  let res;
  try {
    res = await transport(u.href, {
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      headers: { "user-agent": USER_AGENT, accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.1" },
    });
  } catch (e) {
    return { ok: false, error: "feed request failed: " + (e?.message || String(e)) };
  }
  if (!res.ok) {
    return { ok: false, blocked: [401, 402, 403, 429, 451, 503].includes(res.status), status: res.status, error: "feed returned HTTP " + res.status };
  }
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_FEED_BYTES) {
          truncated = true;
          try { await reader.cancel(); } catch {}
          break;
        }
        chunks.push(Buffer.from(value));
      }
    } else {
      const text = await res.text();
      const buf = Buffer.from(text, "utf8");
      if (buf.byteLength > MAX_FEED_BYTES) truncated = true;
      else chunks.push(buf);
    }
  } catch (e) {
    return { ok: false, error: "feed stream read failed: " + (e?.message || String(e)) };
  }
  if (truncated) return { ok: false, truncated: true, error: "the feed exceeded the size limit and was cut off" };
  return { ok: true, body: Buffer.concat(chunks).toString("utf8") };
}

function hasHelpFlag(argv) {
  for (const a of argv) {
    if (a === "--") return false;
    if (a === "-h" || a === "--help") return true;
  }
  return false;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  if (hasHelpFlag(argv)) {
    console.log(USAGE);
    return 0;
  }
  const [command, ...args] = argv;
  let parsed;
  try {
    parsed = validateArgs(command, args);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const page = await fetchFeed(FEED, deps);
  if (!page.ok) { console.error(JSON.stringify(page)); return 1; }
  let items;
  try {
    items = parseFeed(page.body);
  } catch (e) {
    console.error(JSON.stringify({ ok: false, error: e.message }));
    return 1;
  }
  const now = deps.now ?? Date.now();
  const selected = select(items, command, args, { now });
  const out = parsed.meta ? feedMeta(items, selected, parsed, now) : selected;
  console.log(JSON.stringify(out, null, 2));
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
