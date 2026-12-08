#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchPage, htmlToText } from "../../../lib/fetch-page.mjs";

const SKIP_TEXT_ALWAYS = /\b(?:unsubscribe|manage (?:your )?(?:preferences|subscription)|update (?:your )?preferences|view (?:this email )?in (?:your )?browser|view online|forward to a friend|download (?:on|the app)|get it on)\b/i;
const SKIP_TEXT_SHORT = /\b(?:privacy policy|terms of (?:service|use)|advertise|sponsored|sponsor|presented by|paid partner)\b/i;
const SKIP_HOST = /(?:^|\.)(?:twitter\.com|x\.com|facebook\.com|instagram\.com|linkedin\.com|tiktok\.com|apps\.apple\.com|play\.google\.com)$/i;
const SKIP_URL = /(?:unsubscribe|optout|opt-out|preferences|list-manage\.com\/profile|\/pixel|\/open\?|\.(?:png|jpe?g|gif|webp|svg)(?:\?|$))/i;
const TRACK_PARAM = /^(?:utm_[a-z]+|mc_cid|mc_eid|ref|ref_src|_hsenc|_hsmi|mkt_tok|oly_enc_id|oly_anon_id|vero_id|ck_subscriber_id)$/i;
const TRACKER_EXACT_PREFIX = /^(?:click|clicks|links|lnk|trk|track|tracking|em|url\d*|ablink|mandrillapp|sendgrid|ct)\./i;
const TRACKER_GENERIC_PREFIX = /^(?:go|link|email|e|r|l|t)\./i;
const TRACKER_DOMAINS = /(?:^|\.)(?:list-manage\.com|mailchi\.mp|ct\.sendgrid\.net|mandrillapp\.com|hubspotlinks\.com|mlsend\.com|convertkit-mail\d*\.com|beehiiv\.com\/ss|substack\.com\/redirect|rs6\.net|cmail\d+\.com|createsend\d*\.com|klclick\d*\.com|awstrack\.me)$/i;
const PERSONAL_PARAM = /^(?:email|subscriber|subscriber_id|sid|uid|user_id|token|access[_-]?token|id[_-]?token|refresh[_-]?token|auth(?:[_-]?token)?|sig|signature|api[_-]?key|apikey|secret|recipient|jwt|code|credential|password|passwd|session(?:[_-]?id)?|x-amz-[a-z-]+|x-goog-[a-z-]+)$|[_-](?:token|secret|key|apikey|signature|credential|password)$/i;
const RFC822_HEADER = /^(?:from|to|cc|bcc|subject|date|reply-to|return-path|message-id|mime-version|content-type|content-transfer-encoding|received|list-id|list-unsubscribe|delivered-to|sender|dkim-signature|authentication-results|arc-[a-z-]+|x-[a-z0-9-]+):/i;

function decodeQP(s) {
  return s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function splitPart(raw) {
  const at = raw.search(/\r?\n\r?\n/);
  if (at < 0) return { headers: raw, body: "" };
  return { headers: raw.slice(0, at).replace(/\r?\n[ \t]+/g, " "), body: raw.slice(at).replace(/^\r?\n\r?\n/, "") };
}

function header(headers, name) {
  const m = headers.match(new RegExp("^" + name + ":\\s*(.+)$", "im"));
  return m ? m[1].trim() : "";
}

function decodeBody(headers, body) {
  const enc = header(headers, "content-transfer-encoding").toLowerCase();
  const charset = (header(headers, "content-type").match(/charset=["']?([^;"'\s]+)/i) || [])[1] || "utf-8";
  const bytes = enc === "base64" ? Buffer.from(body.replace(/\s+/g, ""), "base64")
    : enc === "quoted-printable" ? Buffer.from(decodeQP(body), "latin1")
    : Buffer.from(body, "latin1");
  try { return new TextDecoder(charset).decode(bytes); } catch { return bytes.toString("utf8"); }
}

function bodyPart(headers, body) {
  const type = header(headers, "content-type").toLowerCase() || "text/plain";
  const boundary = (header(headers, "content-type").match(/boundary=(?:"([^"]+)"|([^;\s]+))/i) || []).slice(1).find(Boolean);
  if (type.startsWith("multipart/") && boundary) {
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
  const blankAt = raw.search(/\r?\n\r?\n/);
  const headCandidate = (blankAt >= 0 ? raw.slice(0, Math.min(blankAt, 32768)) : raw.slice(0, Math.min(raw.length, 4096))).replace(/\r?\n[ \t]+/g, " ");
  const headLines = headCandidate.split(/\r?\n/).filter(Boolean);
  const looksLikeEmail = headLines.length > 0 && headLines.some((l) => RFC822_HEADER.test(l));
  if (/^\s*<(?:!doctype|html|body|div|table|p)\b/i.test(raw) || !looksLikeEmail) {
    const text = Buffer.from(raw, "latin1").toString("utf8");
    return { type: /<a\b/i.test(text) ? "html" : "text", text };
  }
  const { headers, body } = splitPart(raw);
  return bodyPart(headers, body) || { type: "text", text: "" };
}

export function cleanUrl(href, baseUrl) {
  let u;
  try { u = baseUrl ? new URL(href.replace(/&amp;/g, "&").trim(), baseUrl) : new URL(href.replace(/&amp;/g, "&").trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  for (const k of [...u.searchParams.keys()]) {
    if (PERSONAL_PARAM.test(k)) return null;
    if (TRACK_PARAM.test(k)) u.searchParams.delete(k);
  }
  if (u.hash) {
    const h = u.hash.slice(1);
    const params = h.includes("?") ? h.slice(h.indexOf("?") + 1) : h;
    if (params.includes("=")) {
      for (const k of new URLSearchParams(params).keys()) if (PERSONAL_PARAM.test(k)) return null;
    }
    u.hash = "";
  }
  return u;
}

function shouldSkipText(text) {
  if (SKIP_TEXT_ALWAYS.test(text)) return true;
  if (text.length <= 24 && SKIP_TEXT_SHORT.test(text)) return true;
  if (/^(?:sponsored|sponsor|presented by|paid partner)\b[:\s-]/i.test(text)) return true;
  return false;
}

function sanitizeLabel(text, cleanHref) {
  const t = String(text || "").trim();
  if (!t) return cleanHref;
  if (/^https?:\/\//i.test(t)) return cleanUrl(t)?.href || cleanHref;
  return t.replace(/https?:\/\/[^\s<>'")\]]+/gi, (m) => cleanUrl(m)?.href || "[removed-url]");
}

function keep(out, seen, href, text, baseUrl, dropped = null) {
  const u = cleanUrl(href, baseUrl);
  if (!u) { if (dropped) dropped.personal_or_invalid++; return; }
  const safeText = sanitizeLabel(text, u.href);
  if (!safeText || shouldSkipText(safeText) || SKIP_URL.test(u.href) || SKIP_HOST.test(u.hostname)) { if (dropped) dropped.boilerplate++; return; }
  if (seen.has(u.href)) { if (dropped) dropped.duplicate++; return; }
  seen.add(u.href);
  out.push({ url: u.href, text: safeText });
}

export function extractLinks(html, baseUrl, { dropped = null } = {}) {
  const seen = new Set(), out = [];
  for (const m of html.matchAll(/<a\b[^>]*\shref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>\x60]+))[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1] ?? m[2] ?? m[3] ?? "";
    keep(out, seen, href, htmlToText(m[4]).replace(/\s+/g, " ").trim(), baseUrl, dropped);
  }
  return out;
}

export function extractPlainLinks(text, baseUrl, { dropped = null } = {}) {
  const seen = new Set(), out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const segments = rawLine.split(/\s*[|•·]\s*/);
    for (const seg of segments) {
      for (const m of seg.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
        const rawUrl = m[0].replace(/[.,;:!?]+$/, "");
        const label = seg.replace(m[0], "").replace(/[\s:\-–—()[\]<>]+/g, " ").trim();
        keep(out, seen, rawUrl, label || rawUrl, baseUrl, dropped);
      }
    }
  }
  return out;
}

export function linksFromEmail(raw, baseUrl, opts = {}) {
  const part = readEmail(raw);
  return part.type === "html" ? extractLinks(part.text, baseUrl, opts) : extractPlainLinks(part.text, baseUrl, opts);
}

export function looksLikeTracker(link) {
  let u;
  try { u = new URL(link.url); } catch { return true; }
  const hostPath = u.hostname + u.pathname.replace(/^(\/[^/]*).*$/, "$1");
  if (TRACKER_EXACT_PREFIX.test(u.hostname) || TRACKER_DOMAINS.test(u.hostname) || TRACKER_DOMAINS.test(hostPath)) return true;
  if (TRACKER_GENERIC_PREFIX.test(u.hostname)) {
    const parts = u.hostname.split(".");
    const looksRedirect = /^\/(?:c|cl|click|r|redir|redirect|t|l|track|ls\/click|ss\/c|e\d*)\b/i.test(u.pathname) || /[A-Za-z0-9_-]{24,}/.test(u.pathname) || u.search.length > 20;
    if (parts.length >= 3 && looksRedirect) return true;
  }
  const shown = String(link.text || "").match(/^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/?#]|$)/i);
  const bare = (h) => h.toLowerCase().replace(/^www\./, "");
  if (shown && bare(shown[1]) !== bare(u.hostname) && !bare(u.hostname).endsWith("." + bare(shown[1]))) return true;
  return false;
}

export async function fetchGuardedUrl(startUrl, { fetchImpl, lookup, allowTrackers = false } = {}) {
  const startClean = cleanUrl(startUrl);
  if (!startClean) return { ok: false, wrapper: true, detail: "refused personal-token, credential, or invalid URL" };
  let currentUrl = startClean.href;
  let page = await fetchPage(currentUrl, { fetchImpl, lookup });
  let hops = 0;
  if (allowTrackers) {
    while (hops < 5 && !page.ok && page.redirectTo) {
      const prev = new URL(currentUrl);
      const next = cleanUrl(page.redirectTo, currentUrl);
      if (!next) return { ok: false, wrapper: true, detail: "tracker redirected to a refused or personal-token URL" };
      if (prev.protocol === "https:" && next.protocol === "http:") return { ok: false, wrapper: true, detail: "refused https-to-http protocol downgrade redirect" };
      currentUrl = next.href;
      hops++;
      page = await fetchPage(currentUrl, { fetchImpl, lookup });
    }
    if (!page.ok && page.redirectTo && hops >= 5) {
      return { ok: false, wrapper: true, detail: "stopped after 5 cross-site redirect hops" };
    }
  }
  return { ...page, currentUrl };
}

export async function readArticle(link, { fetchImpl, lookup, allowTrackers = false, excerptChars = 8000 } = {}) {
  const cleaned = cleanUrl(link.url);
  if (!cleaned) {
    return { text: sanitizeLabel(link.text, "[removed-url]"), url: "[removed-url]", ok: false, wrapper: true, requested: false, detail: "refused personal-token, credential, or invalid URL" };
  }
  const safeLink = { ...link, url: cleaned.href, text: sanitizeLabel(link.text, cleaned.href) };
  if (!allowTrackers && looksLikeTracker(safeLink)) {
    return { text: safeLink.text, url: safeLink.url, ok: false, wrapper: true, requested: false, detail: "this looks like a click-tracking wrapper, so it was not requested; open the newsletter's web version, use the publisher's own link, or rerun with --allow-trackers after user approval" };
  }
  const page = await fetchGuardedUrl(safeLink.url, { fetchImpl, lookup, allowTrackers });
  if (!page.ok && page.wrapper) return { text: safeLink.text, url: safeLink.url, ok: false, wrapper: true, detail: page.detail };
  if (!page.ok && page.redirectTo) return { text: safeLink.text, url: safeLink.url, ok: false, wrapper: true, detail: "the link redirected across sites (often a click tracker); one request was made and the redirect was not followed. Use the newsletter's web version, the publisher's own link, or rerun with --allow-trackers after user approval." };
  if (!page.ok) return { text: safeLink.text, url: safeLink.url, ok: false, blocked: Boolean(page.blocked), reason: page.reason || null, detail: page.detail || page.error };
  const cleanedFinal = page.url ? cleanUrl(page.url) : cleanUrl(page.currentUrl);
  if (!cleanedFinal) return { text: safeLink.text, url: safeLink.url, ok: false, wrapper: true, detail: "redirected to a personal-token, credential, or invalid URL" };
  const title = (page.body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  const finalUrl = cleanedFinal.href;
  return { text: safeLink.text, url: finalUrl, ok: true, title: title ? htmlToText(title).trim() : "", excerpt: page.text.slice(0, excerptChars), excerpt_only: page.text.length > excerptChars || Boolean(page.truncated) };
}

export function parseMax(v) {
  if (v === undefined) return 25;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error("--max takes a whole number from 1 to 100");
  return n;
}

export function parseChars(v) {
  if (v === undefined) return 8000;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 500 || n > 50000) throw new Error("--chars takes a whole number from 500 to 50000");
  return n;
}

function writePrivate(path, text) {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = target + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp";
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, target);
}

const USAGE = "usage: crawl.mjs links <newsletter.eml|.html|.txt|http(s)-url> [--out links.json] [--allow-trackers] | read <links.json> [--max 25] [--chars 8000] [--allow-trackers] [--out articles.json]";

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help")) { console.log(USAGE); process.exit(0); }
  const [command, target, ...rest] = argv;
  if (command === "links") {
    if (!target || target.startsWith("--")) { console.error(USAGE); process.exit(2); }
    let outFile = null, allowTrackers = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--out") { outFile = rest[++i]; if (!outFile || outFile.startsWith("--")) { console.error("--out requires a value"); process.exit(2); } }
      else if (rest[i] === "--allow-trackers") allowTrackers = true;
      else { console.error("unknown option " + rest[i]); process.exit(2); }
    }
    const dropped = { personal_or_invalid: 0, boilerplate: 0, duplicate: 0 };
    let links;
    if (/^https?:\/\//i.test(target)) {
      const cleaned = cleanUrl(target);
      if (!cleaned) { console.error("refused URL: carries personal/token parameters, credentials, or invalid scheme"); process.exit(2); }
      if (!allowTrackers && looksLikeTracker({ url: cleaned.href, text: "" })) { console.error("refused tracker web URL; pass --allow-trackers after user approval or use the publisher's direct issue URL"); process.exit(2); }
      const page = await fetchGuardedUrl(cleaned.href, { allowTrackers });
      if (!page.ok) { console.error(page.detail || page.error || "failed to fetch newsletter URL"); process.exit(1); }
      links = /<a\b/i.test(page.body || "") ? extractLinks(page.body, page.url, { dropped }) : extractPlainLinks(page.text || page.body || "", page.url, { dropped });
    } else {
      links = linksFromEmail(readFileSync(target), undefined, { dropped });
    }
    const payload = JSON.stringify(links, null, 2) + "\n";
    if (outFile) { writePrivate(outFile, payload); console.error("wrote " + links.length + " links to " + outFile + " (dropped: " + dropped.personal_or_invalid + " personal/invalid, " + dropped.boilerplate + " boilerplate/sponsor, " + dropped.duplicate + " duplicate)"); }
    else { process.stdout.write(payload); console.error("extracted " + links.length + " links (dropped: " + dropped.personal_or_invalid + " personal/invalid, " + dropped.boilerplate + " boilerplate/sponsor, " + dropped.duplicate + " duplicate)"); }
  } else if (command === "read") {
    if (!target || target.startsWith("--")) { console.error(USAGE); process.exit(2); }
    let maxRaw, charsRaw, outFile = null, allowTrackers = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--max") { maxRaw = rest[++i]; if (!maxRaw || maxRaw.startsWith("--")) { console.error("--max requires a value"); process.exit(2); } }
      else if (a === "--chars") { charsRaw = rest[++i]; if (!charsRaw || charsRaw.startsWith("--")) { console.error("--chars requires a value"); process.exit(2); } }
      else if (a === "--out") { outFile = rest[++i]; if (!outFile || outFile.startsWith("--")) { console.error("--out requires a value"); process.exit(2); } }
      else if (a === "--allow-trackers") allowTrackers = true;
      else { console.error("unknown option " + a); process.exit(2); }
    }
    let max, chars;
    try { max = parseMax(maxRaw); chars = parseChars(charsRaw); } catch (e) { console.error(e.message); process.exit(2); }
    const links = JSON.parse(readFileSync(target, "utf8"));
    if (!Array.isArray(links) || links.some((l) => typeof l?.url !== "string")) throw new Error("links.json must be the array the links command prints");
    const slice = links.slice(0, max);
    const out = [];
    for (const l of slice) out.push(await readArticle(l, { allowTrackers, excerptChars: chars }));
    const succeeded = out.filter((r) => r.ok).length;
    const trackerSkipped = out.filter((r) => !r.ok && r.wrapper).length;
    const blocked = out.filter((r) => !r.ok && r.blocked).length;
    const failed = out.length - succeeded;
    const unread = Math.max(0, links.length - max);
    console.error("considered " + slice.length + " of " + links.length + " links: " + succeeded + " succeeded, " + trackerSkipped + " tracker/wrapper skipped, " + blocked + " blocked" + (unread ? " (" + unread + " beyond --max " + max + ")" : ""));
    const payload = JSON.stringify(out, null, 2) + "\n";
    if (outFile) { writePrivate(outFile, payload); console.log(JSON.stringify({ ok: succeeded > 0 || slice.length === 0, considered: slice.length, succeeded, failed, trackerSkipped, blocked, total: links.length, unread, out: outFile })); }
    else process.stdout.write(payload);
  } else {
    console.error(USAGE);
    process.exit(2);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
