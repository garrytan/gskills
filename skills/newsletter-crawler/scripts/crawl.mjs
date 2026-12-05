#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetchPage, htmlToText } from "../../../lib/fetch-page.mjs";

const SKIP_TEXT = /\b(?:unsubscribe|manage (?:your )?(?:preferences|subscription)|update (?:your )?preferences|view (?:this email )?in (?:your )?browser|view online|forward to a friend|privacy policy|terms of (?:service|use)|advertise|download (?:on|the app)|get it on)\b/i;
const SKIP_HOST = /(?:^|\.)(?:twitter\.com|x\.com|facebook\.com|instagram\.com|linkedin\.com|tiktok\.com|apps\.apple\.com|play\.google\.com)$/i;
const SKIP_URL = /(?:unsubscribe|optout|opt-out|preferences|list-manage\.com\/profile|\/pixel|\/open\?|\.(?:png|jpe?g|gif|webp|svg)(?:\?|$))/i;
const TRACK_PARAM = /^(?:utm_[a-z]+|mc_cid|mc_eid|ref|ref_src|_hsenc|_hsmi|mkt_tok|oly_enc_id|oly_anon_id|vero_id|ck_subscriber_id)$/i;
const TRACKER_HOST = /^(?:click|clicks|link|links|lnk|trk|track|tracking|email|e|em|go|r|l|t|url\d*|ablink|mandrillapp|sendgrid|ct)\.|(?:^|\.)(?:list-manage\.com|mailchi\.mp|ct\.sendgrid\.net|mandrillapp\.com|hubspotlinks\.com|mlsend\.com|convertkit-mail\d*\.com|beehiiv\.com\/ss|substack\.com\/redirect|rs6\.net|cmail\d+\.com|createsend\d*\.com|klclick\d*\.com|awstrack\.me)$/i;
const PERSONAL_PARAM = /^(?:e|email|subscriber|subscriber_id|sid|uid|user|user_id|token|t|sig|signature|key|hash|r|recipient)$/i;

function decodeQP(s) {
  return s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function splitPart(raw) {
  const at = raw.search(/\r?\n\r?\n/);
  if (at < 0) return { headers: raw, body: "" };
  return { headers: raw.slice(0, at).replace(/\r?\n[ \t]+/g, " "), body: raw.slice(at).replace(/^\r?\n\r?\n/, "") };
}

const header = (headers, name) => (headers.match(new RegExp("^" + name + ":\\s*(.*)$", "im")) || [])[1] || "";

function decodeBody(headers, body) {
  const cte = header(headers, "content-transfer-encoding").toLowerCase();
  const charset = (header(headers, "content-type").match(/charset="?([^";\s]+)/i) || [])[1] || "utf-8";
  const bytes = cte.includes("base64") ? Buffer.from(body.replace(/\s+/g, ""), "base64") : cte.includes("quoted-printable") ? Buffer.from(decodeQP(body), "latin1") : Buffer.from(body, "latin1");
  try { return new TextDecoder(charset).decode(bytes); } catch { return new TextDecoder("utf-8").decode(bytes); }
}

function bodyPart(headers, body) {
  const type = header(headers, "content-type").toLowerCase() || "text/plain";
  if (type.startsWith("multipart/")) {
    const boundary = (header(headers, "content-type").match(/boundary="?([^";]+)"?/i) || [])[1];
    if (!boundary) return null;
    const parts = body.split("--" + boundary).slice(1).filter((p) => !p.startsWith("--")).map((p) => splitPart(p.replace(/^\r?\n/, "")));
    const found = parts.filter((p) => !/attachment/i.test(header(p.headers, "content-disposition"))).map((p) => bodyPart(p.headers, p.body)).filter(Boolean);
    return found.find((f) => f.type === "html") || found.find((f) => f.type === "text") || null;
  }
  if (type.startsWith("text/html")) return { type: "html", text: decodeBody(headers, body) };
  if (type.startsWith("text/plain")) return { type: "text", text: decodeBody(headers, body) };
  return null;
}

export function readEmail(input) {
  const raw = Buffer.isBuffer(input) ? input.toString("latin1") : Buffer.from(String(input), "utf8").toString("latin1");
  if (/^\s*<(?:!doctype|html|body|div|table|p)\b/i.test(raw) || !/^[A-Za-z-]+:[^\n]*\r?\n/.test(raw)) {
    const text = Buffer.from(raw, "latin1").toString("utf8");
    return { type: /<a\b/i.test(text) ? "html" : "text", text };
  }
  const { headers, body } = splitPart(raw);
  return bodyPart(headers, body) || { type: "text", text: "" };
}

export function cleanUrl(href) {
  let u;
  try { u = new URL(href.replace(/&amp;/g, "&").trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  for (const k of [...u.searchParams.keys()]) {
    if (PERSONAL_PARAM.test(k)) return null;
    if (TRACK_PARAM.test(k)) u.searchParams.delete(k);
  }
  return u;
}

function keep(out, seen, href, text) {
  const u = cleanUrl(href);
  if (!u || !text || SKIP_TEXT.test(text) || SKIP_URL.test(u.href) || SKIP_HOST.test(u.hostname) || seen.has(u.href)) return;
  seen.add(u.href);
  out.push({ url: u.href, text });
}

export function extractLinks(html) {
  const seen = new Set(), out = [];
  for (const m of html.matchAll(/<a\b[^>]*\shref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) keep(out, seen, m[1], htmlToText(m[2]).replace(/\s+/g, " ").trim());
  return out;
}

export function extractPlainLinks(text) {
  const seen = new Set(), out = [];
  for (const line of text.split(/\r?\n/)) for (const m of line.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) keep(out, seen, m[0].replace(/[.,;:!?]+$/, ""), line.replace(m[0], "").replace(/[\s:\-–—|()[\]<>]+/g, " ").trim() || m[0]);
  return out;
}

export function linksFromEmail(raw) {
  const part = readEmail(raw);
  return part.type === "html" ? extractLinks(part.text) : extractPlainLinks(part.text);
}

export function looksLikeTracker(link) {
  let u;
  try { u = new URL(link.url); } catch { return true; }
  if (TRACKER_HOST.test(u.hostname) || TRACKER_HOST.test(u.hostname + u.pathname.replace(/^(\/[^/]*).*$/, "$1"))) return true;
  const shown = String(link.text || "").match(/^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/?#]|$)/i);
  const bare = (h) => h.toLowerCase().replace(/^www\./, "");
  return Boolean(shown) && bare(shown[1]) !== bare(u.hostname);
}

export async function readArticle(link, { fetchImpl, lookup, excerptChars = 1500, allowTrackers = false } = {}) {
  if (!allowTrackers && looksLikeTracker(link)) return { text: link.text, url: link.url, ok: false, wrapper: true, requested: false, detail: "the link looks like a click tracker, which records who clicked; not requested. Use the newsletter's web version or the publisher's own link, or ask the user before opening it." };
  const page = await fetchPage(link.url, { fetchImpl, lookup });
  if (!page.ok && page.redirectTo) return { text: link.text, url: link.url, ok: false, wrapper: true, detail: "the link goes through another site (often the newsletter's click tracker, which can identify the reader); not followed. Use the newsletter's web version or the publisher's own link." };
  if (!page.ok) return { ...link, ok: false, blocked: Boolean(page.blocked), reason: page.reason || null, detail: page.detail || page.error };
  const title = (page.body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  const finalUrl = cleanUrl(page.url)?.href || link.url;
  return { text: link.text, url: finalUrl, ok: true, title: title ? htmlToText(title).trim() : "", excerpt: page.text.slice(0, excerptChars), excerpt_only: page.text.length > excerptChars || Boolean(page.truncated) };
}

export function parseMax(v) {
  if (v === undefined) return 25;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error("--max takes a whole number from 1 to 100");
  return n;
}

async function main() {
  const [command, file, ...rest] = process.argv.slice(2);
  if (command === "links") {
    console.log(JSON.stringify(linksFromEmail(readFileSync(file)), null, 2));
  } else if (command === "read") {
    const i = rest.indexOf("--max");
    const max = parseMax(i >= 0 ? rest[i + 1] : undefined);
    const links = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(links) || links.some((l) => typeof l?.url !== "string")) throw new Error("links.json must be the array the links command prints");
    const out = [];
    const allowTrackers = rest.includes("--allow-trackers");
    for (const l of links.slice(0, max)) out.push(await readArticle(l, { allowTrackers }));
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.error("usage: crawl.mjs links <newsletter.eml|.html|.txt> | read <links.json> [--max 25] [--allow-trackers]");
    process.exit(2);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
