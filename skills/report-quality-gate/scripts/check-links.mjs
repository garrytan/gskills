#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetchPage } from "../../../lib/fetch-page.mjs";

const URL_RE = /https?:\/\/[^\s<>\[\]"'\x60]+/g;
const MD_DEST = /\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)/g;
const PRIVATE_HOST = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:)/i;

export function trimUrl(raw) {
  let url = raw.replace(/[.,;:!?]+$/, "");
  while (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) url = url.slice(0, -1).replace(/[.,;:!?]+$/, "");
  return url;
}

export function extractLinks(text) {
  const found = new Set();
  const markdownTargets = [];
  for (const m of text.matchAll(MD_DEST)) {
    if (/^https?:\/\//i.test(m[1])) found.add(m[1]);
    else if (!/^(?:#|\/|\.{1,2}\/|mailto:)/i.test(m[1]) || PLACEHOLDER_ONLY.test(m[1])) markdownTargets.push(m[1]);
  }
  for (const m of text.replace(MD_DEST, " ").matchAll(URL_RE)) found.add(trimUrl(m[0]));
  return { urls: [...found], markdownTargets };
}
const RESERVED_HOSTS = /^(?:(?:[a-z0-9-]+\.)*example\.(?:com|org|net)|localhost|127\.0\.0\.1|0\.0\.0\.0|[a-z0-9-]+\.(?:test|invalid|example|localhost))$/i;
const PLACEHOLDER_PATH = /\b(?:todo|tbd|xxx+|placeholder|insert[-_]?link|link[-_]?here)\b/i;
const SOCIAL = /^(?:x\.com|twitter\.com|instagram\.com|threads\.net|tiktok\.com|bsky\.app|linkedin\.com|facebook\.com|mastodon\.social)$/i;
const SHORTENERS = /^(?:bit\.ly|tinyurl\.com|t\.co|ow\.ly|buff\.ly|goo\.gl|is\.gd|lnkd\.in)$/i;
const PLACEHOLDER_ONLY = /^(?:todo|tbd|xxx+|placeholder|link|url|#)?$/i;
const MENTIONS = /\b(?:post|tweet|thread|article|story|clip|video|episode|filing|report|paper|study|announcement|press release)\b/i;

export function classify(raw, { allowProfiles = [] } = {}) {
  const url = raw.replace(/[.,;:!?]+$/, "");
  let u;
  try { u = new URL(url); } catch { return { url, status: "broken", why: "not a valid URL" }; }
  const host = u.hostname.toLowerCase().replace(/^www\.|^m\./, "");
  const segs = u.pathname.split("/").filter(Boolean);
  if (u.username || u.password) return { url: u.origin + "/…", status: "broken", why: "the link carries a login; never publish credentials" };
  if (RESERVED_HOSTS.test(host) || PRIVATE_HOST.test(u.hostname)) return { url, status: "broken", why: "a placeholder or local address, not a real page" };
  if (PLACEHOLDER_PATH.test(u.pathname + u.search)) return { url, status: "broken", why: "the address contains a placeholder word" };
  if (SHORTENERS.test(host)) return { url, status: "indirect", why: "a link shortener hides where it goes; use the final address" };
  if (/^(?:google\.[a-z.]+|bing\.com|duckduckgo\.com)$/.test(host) && (segs[0] === "search" || u.searchParams.has("q"))) return { url, status: "indirect", why: "a search results page, not the source; link the result itself" };
  if (host === "youtube.com" && (segs[0]?.startsWith("@") || ["channel", "c", "user"].includes(segs[0])) ) return { url, status: "indirect", why: "a channel, not the video; link youtube.com/watch?v=..." };
  if (SOCIAL.test(host)) {
    const handle = (segs[0] === "in" ? segs[1] : segs[0])?.replace(/^@/, "");
    const isProfile = segs.length === 1 || (segs[0] === "in" && segs.length === 2) || (segs.length === 2 && ["with_replies", "media", "likes", "posts"].includes(segs[1]));
    if (handle && isProfile && !allowProfiles.some((p) => p.toLowerCase() === handle.toLowerCase())) return { url, status: "indirect", why: "a profile, not the post; link the specific post" };
  }
  if (segs.length === 0 && !u.search) return { url, status: "indirect", why: "a homepage, not the page you mean; add the full path" };
  return { url, status: "ok" };
}

export function missingLinks(text) {
  return text.split("\n").map((line, i) => ({ line: i + 1, text: line.trim() }))
    .filter((l) => /^(?:[-*•]|\d+\.)\s/.test(l.text) && MENTIONS.test(l.text) && !/https?:\/\//.test(l.text) && !/\[[^\]]+\]\(\s*(?:\/|\.{1,2}\/)[^)]*\)/.test(l.text))
    .map((l) => ({ ...l, status: "missing", why: "mentions a source but has no link" }));
}

export async function gate(text, { allowProfiles = [], live = false, fetchImpl, lookup } = {}) {
  const { urls, markdownTargets } = extractLinks(text);
  const links = urls.map((u) => classify(u, { allowProfiles }));
  for (const target of markdownTargets) links.push({ url: target, status: "broken", why: "a link whose destination is not an address" });
  const unconfirmed = [];
  if (live) {
    for (const l of links.filter((x) => x.status === "ok")) {
      const r = await fetchPage(l.url, { fetchImpl, lookup });
      if (r.ok) {
        if (r.url && r.url !== l.url) { const again = classify(r.url, { allowProfiles }); if (again.status !== "ok") Object.assign(l, { status: again.status, why: "redirects to " + r.url + ": " + again.why }); }
      } else if (r.status === 404 || r.status === 410) Object.assign(l, { status: "dead", why: "the page answers HTTP " + r.status });
      else unconfirmed.push({ url: l.url, why: r.blocked ? r.detail : r.redirectTo ? "redirects to another site: " + r.redirectTo : r.error || "no answer" });
    }
  }
  const warnings = missingLinks(text);
  const blocking = links.filter((l) => l.status !== "ok");
  return { pass: blocking.length === 0, checked: links.length, blocking, unconfirmed, warnings };
}

async function main() {
  const args = process.argv.slice(2);
  const allowProfiles = [];
  for (let i = args.indexOf("--allow-profile"); i >= 0; i = args.indexOf("--allow-profile")) allowProfiles.push(args.splice(i, 2)[1]);
  const live = args.includes("--live");
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) { console.error("usage: check-links.mjs <file> [--live] [--allow-profile <handle>]"); process.exit(2); }
  const r = await gate(readFileSync(file, "utf8"), { allowProfiles, live });
  console.log(JSON.stringify(r, null, 2));
  if (!r.pass) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
