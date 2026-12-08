#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { lookup as dnsLookup } from "node:dns/promises";
import { checkTarget, pinnedFetch } from "../../../lib/fetch-page.mjs";

const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif|heic|bmp|tiff?)(?:[?#].*)?$/i;
const EXPIRING = /[?&](X-Amz-Expires|X-Amz-Signature|Expires|Signature)=/i;
const WEAK_ALT = /^(?:image|img|photo|picture|screenshot|pic|figure)?\s*\d*$/i;
const FULL_LINK_LABEL = /^(?:open|view|full|original|high[- ]?res)/i;
const BUCKET_KEY_REF = /(?:full[- ]?size\s+(?:archive\s+)?key|bucket\s+key)\s*:\s*`?[^\s`]+`?/i;

export function scan(text) {
  const embeds = [];
  const links = [];
  const lines = text.split("\n");
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return; }
    if (fence) return;
    for (const m of line.matchAll(/(!?)\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const item = { line: i + 1, text: m[2], url: m[3] };
      (m[1] ? embeds : links).push(item);
    }
  });
  return { embeds, links, lines };
}

export function check(text, pagePath, { checkFullLinks = false } = {}) {
  const { embeds, links, lines } = scan(text);
  const shown = new Set(embeds.map((e) => e.url));
  const embedLines = new Set(embeds.map((e) => e.line));
  const linkedUrls = new Set(links.map((l) => l.url));
  const companionLinks = new Set();
  const fullLinkLines = new Set();
  for (const l of links) {
    if (FULL_LINK_LABEL.test(l.text.trim()) && (embedLines.has(l.line - 1) || embedLines.has(l.line - 2))) {
      companionLinks.add(l);
      fullLinkLines.add(l.line);
    }
  }
  const keyRefLines = new Set();
  lines.forEach((line, i) => {
    if (BUCKET_KEY_REF.test(line)) keyRefLines.add(i + 1);
  });
  const findings = [];
  for (const l of links) {
    if (IMAGE.test(l.url) && !shown.has(l.url) && !companionLinks.has(l)) findings.push({ line: l.line, rule: "bare-link", url: l.url, fix: "embed it inline with ![description](url), then keep the link under it for the full size" });
    if ((IMAGE.test(l.url) || companionLinks.has(l)) && EXPIRING.test(l.url)) findings.push({ line: l.line, rule: "expiring-link", url: l.url, fix: "use a repository path or a stable link; signed links stop working" });
  }
  for (const e of embeds) {
    if (WEAK_ALT.test(e.text.trim())) findings.push({ line: e.line, rule: "weak-alt", url: e.url, fix: "describe what the image shows" });
    if (EXPIRING.test(e.url)) findings.push({ line: e.line, rule: "expiring-link", url: e.url, fix: "use a repository path or a stable link; signed links stop working" });
    if (checkFullLinks && !linkedUrls.has(e.url) && !fullLinkLines.has(e.line + 1) && !fullLinkLines.has(e.line + 2) && !keyRefLines.has(e.line + 1) && !keyRefLines.has(e.line + 2)) {
      findings.push({ line: e.line, rule: "missing-full-link", url: e.url, fix: "add a companion full-size link ([Open full image](url)) or Full-size key: `<key>` right below the embed" });
    }
    if (!/^[a-z][a-z0-9+.-]*:/i.test(e.url) && pagePath) {
      let local = null;
      try { local = resolve(dirname(pagePath), decodeURIComponent(e.url.split(/[?#]/)[0])); } catch { findings.push({ line: e.line, rule: "bad-path", url: e.url, fix: "the path has a broken percent escape" }); continue; }
      if (!existsSync(local) || !statSync(local).isFile()) findings.push({ line: e.line, rule: "missing-file", url: e.url, fix: "the file is not next to the page; add it or fix the path" });
    }
  }
  return { embeds: embeds.length, findings };
}

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[.*\])$/i;
export const publicUrl = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) && !PRIVATE_HOST.test(x.hostname); } catch { return false; } };
const hasLogin = (u) => { try { const x = new URL(u); return !!(x.username || x.password); } catch { return false; } };

async function fetchPublic(url, fetchFor, method, timeoutMs, lookup, { allowHosts = null, requireHttps = false } = {}) {
  for (let hops = 0; hops < 5; hops++) {
    if (hasLogin(url)) return { status: 0, login: true };
    if (!publicUrl(url)) return { status: 0, blocked: true };
    const parsed = new URL(url);
    if (requireHttps && parsed.protocol !== "https:") return { status: 0, nonHttps: true };
    if (allowHosts && !allowHosts.has(parsed.hostname.toLowerCase())) return { status: 0, unapprovedHost: parsed.hostname.toLowerCase() };
    const target = await checkTarget(parsed, lookup, AbortSignal.timeout(timeoutMs));
    if (target.error) return { status: 0 };
    if (!target.addresses) return { status: 0, blocked: true };
    const res = await fetchFor(target.addresses)(url, { method, signal: AbortSignal.timeout(timeoutMs) });
    const next = res.status >= 300 && res.status < 400 && res.headers?.get?.("location");
    if (!next) return res;
    await res.body?.cancel();
    url = new URL(next, url).href;
  }
  return { status: 0 };
}

const EXT_FORMATS = new Map([
  [".png", "png"], [".jpg", "jpeg"], [".jpeg", "jpeg"], [".gif", "gif"],
  [".webp", "webp"], [".svg", "svg"], [".bmp", "bmp"], [".avif", "avif"], [".heic", "heic"],
  [".tif", "tiff"], [".tiff", "tiff"],
]);

export function detectImageFormat(buf) {
  if (!buf || buf.length < 2) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 6) {
    const h6 = buf.subarray(0, 6).toString("ascii");
    if (h6 === "GIF87a" || h6 === "GIF89a") return "gif";
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii").toLowerCase();
    if (brand.startsWith("avi")) return "avif";
    if (brand.startsWith("hei") || brand === "mif1") return "heic";
  }
  if (buf.length >= 6 && buf[0] === 0x42 && buf[1] === 0x4d) return "bmp";
  if (buf.length >= 4 && ((buf[0] === 0x49 && buf[1] === 0x49 && (buf[2] === 0x2a || buf[2] === 0x2b) && buf[3] === 0x00) || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && (buf[3] === 0x2a || buf[3] === 0x2b)))) return "tiff";
  const head = buf.subarray(0, Math.min(buf.length, 4096)).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?(?:(?:<!--[\s\S]*?-->|<!DOCTYPE\s+svg\b[^>]*>)\s*)*<svg\b/i.test(head)) return "svg";
  return null;
}

export async function downloadImage(url, dest, { maxBytes = 10 * 1024 * 1024, overwrite = false, allowHosts = null, fetchFor = pinnedFetch, timeoutMs = 20000, lookup = dnsLookup, linkFn = linkSync } = {}) {
  if (!overwrite && existsSync(dest)) return { ok: false, error: "refusing to overwrite existing file " + dest + "; pass --overwrite to replace" };
  let startHost;
  try { startHost = new URL(url).hostname.toLowerCase(); } catch { return { ok: false, error: "invalid image URL" }; }
  const hosts = allowHosts ? new Set([...allowHosts].map((h) => h.toLowerCase())) : new Set([startHost]);
  const res = await fetchPublic(url, fetchFor, "GET", timeoutMs, lookup, { allowHosts: hosts, requireHttps: true });
  if (res.login) return { ok: false, error: "refused URL or redirect carrying a login" };
  if (res.nonHttps) return { ok: false, error: "refused non-HTTPS URL or redirect" };
  if (res.blocked) return { ok: false, error: "refused private or local network address" };
  if (res.unapprovedHost) return { ok: false, error: "refused redirect to unapproved host " + res.unapprovedHost + "; approve that host explicitly with --allow-hosts" };
  if (res.status < 200 || res.status >= 300) { await res.body?.cancel(); return { ok: false, error: "HTTP " + res.status }; }
  const type = res.headers?.get?.("content-type") || "";
  if (!/^image\//i.test(type)) { await res.body?.cancel(); return { ok: false, error: "response is not an image (" + (type.split(";")[0] || "no content-type") + ")" }; }
  const len = Number(res.headers?.get?.("content-length") || 0);
  if (len > maxBytes) { await res.body?.cancel(); return { ok: false, error: "image exceeds max size (" + maxBytes + " bytes)" }; }
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body || []) {
    total += chunk.length;
    if (total > maxBytes) return { ok: false, error: "image exceeds max size (" + maxBytes + " bytes)" };
    chunks.push(chunk);
  }
  const buf = Buffer.concat(chunks);
  const detected = detectImageFormat(buf);
  if (!detected) return { ok: false, error: "downloaded bytes are empty or not a recognized image format" };
  const destExt = extname(dest).toLowerCase();
  const expectedFmt = EXT_FORMATS.get(destExt);
  if (expectedFmt && expectedFmt !== detected) {
    return { ok: false, error: "downloaded image format (" + detected + ") does not match destination extension " + destExt };
  }
  mkdirSync(dirname(resolve(dest)), { recursive: true });
  const tmp = dest + ".tmp-" + process.pid + "-" + randomBytes(4).toString("hex");
  let createdTmp = false;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    createdTmp = true;
    try {
      let off = 0;
      while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    } finally {
      closeSync(fd);
    }
    if (overwrite) {
      renameSync(tmp, dest);
      createdTmp = false;
    } else {
      try {
        linkFn(tmp, dest);
      } catch (e) {
        if (e && e.code === "EEXIST") return { ok: false, error: "refusing to overwrite existing file " + dest + "; pass --overwrite to replace" };
        if (e && (e.code === "EPERM" || e.code === "ENOTSUP" || e.code === "EXDEV" || e.code === "EINVAL")) {
          try {
            copyFileSync(tmp, dest, fsConstants.COPYFILE_EXCL);
          } catch (ce) {
            if (ce && ce.code === "EEXIST") return { ok: false, error: "refusing to overwrite existing file " + dest + "; pass --overwrite to replace" };
            throw ce;
          }
        } else {
          throw e;
        }
      }
    }
  } finally {
    if (createdTmp) try { unlinkSync(tmp); } catch {}
  }
  return { ok: true, path: dest, bytes: buf.length, format: detected, contentType: type.split(";")[0] };
}

export async function checkUrls(text, { fetchFor = pinnedFetch, timeoutMs = 15000, lookup = dnsLookup, allowHosts = null } = {}) {
  const hostSet = allowHosts ? new Set([...allowHosts].map((h) => h.toLowerCase())) : null;
  const findings = [];
  const seen = new Set();
  const { embeds, links } = scan(text);
  const embedLines = new Set(embeds.map((e) => e.line));
  const companion = links.filter((l) => FULL_LINK_LABEL.test(l.text.trim()) && (embedLines.has(l.line - 1) || embedLines.has(l.line - 2)));
  for (const e of [...embeds, ...companion]) {
    if (!/^https?:/i.test(e.url) || seen.has(e.url)) continue;
    seen.add(e.url);
    let status = 0;
    try {
      let res = await fetchPublic(e.url, fetchFor, "HEAD", timeoutMs, lookup, { allowHosts: hostSet });
      if (res.status === 405) res = await fetchPublic(e.url, fetchFor, "GET", timeoutMs, lookup, { allowHosts: hostSet });
      if (res.login) { findings.push({ line: e.line, rule: "login-in-link", url: e.url, fix: "the link or a redirect carries a login, which is never sent; use a public link" }); continue; }
      if (res.blocked) { findings.push({ line: e.line, rule: "private-address", url: e.url, fix: "the link or a redirect points at a local or private network address, which is not checked" }); continue; }
      if (res.unapprovedHost) { findings.push({ line: e.line, rule: "unapproved-redirect", url: e.url, fix: "redirect crossed onto unapproved host " + res.unapprovedHost + "; approve it with --allow-hosts or re-host locally" }); continue; }
      status = res.status;
      await res.body?.cancel();
      const type = res.headers?.get?.("content-type") || "";
      if (status === 204 || (status >= 200 && status < 300 && (!type || !/^image\//i.test(type)))) {
        const shownType = type ? type.split(";")[0] : "no content-type";
        findings.push({ line: e.line, rule: "not-an-image", url: e.url, status, fix: "the link answers with " + shownType + ", not an image (a login page or empty response?)" });
        continue;
      }
    } catch { status = 0; }
    if (status < 200 || status >= 300) findings.push({ line: e.line, rule: "broken", url: e.url, status, fix: "the image does not load; re-host it" });
  }
  return findings;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "download") {
    const rest = argv.slice(1);
    let maxMb = 10, overwrite = false, allowHosts = null;
    const pos = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--overwrite") overwrite = true;
      else if (a === "--max-mb") { maxMb = Number(rest[++i]); if (!Number.isFinite(maxMb) || maxMb <= 0) { console.error("--max-mb must be a positive number"); return 2; } }
      else if (a === "--allow-hosts") { const v = rest[++i]; if (!v || v.startsWith("--")) { console.error("--allow-hosts requires a comma-separated host list"); return 2; } allowHosts = v.split(",").map((s) => s.trim()).filter(Boolean); }
      else if (a.startsWith("--")) { console.error("unknown option " + a); return 2; }
      else pos.push(a);
    }
    if (pos.length !== 2) { console.error("usage: check-images.mjs download <https-url> <dest-file> [--max-mb 10] [--allow-hosts h1,h2] [--overwrite]"); return 2; }
    const r = await downloadImage(pos[0], pos[1], { maxBytes: Math.round(maxMb * 1024 * 1024), overwrite, allowHosts });
    console.log(JSON.stringify(r, null, 2));
    return r.ok ? 0 : 1;
  }
  let allowHosts = null, checkUrlsFlag = false, json = false, checkFullLinks = false;
  const pages = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check-urls") checkUrlsFlag = true;
    else if (a === "--json") json = true;
    else if (a === "--check-full-links") checkFullLinks = true;
    else if (a === "--allow-hosts") { const v = argv[++i]; if (!v || v.startsWith("--")) { console.error("--allow-hosts requires a comma-separated host list"); return 2; } allowHosts = v.split(",").map((s) => s.trim()).filter(Boolean); }
    else if (a.startsWith("--")) { console.error("unknown option " + a); return 2; }
    else pages.push(a);
  }
  if (!pages.length) { console.error("usage: check-images.mjs <page.md> [more pages] [--check-urls] [--allow-hosts h1,h2] [--check-full-links] [--json] | download <https-url> <dest>"); return 2; }
  const all = [];
  for (const p of pages) {
    if (!existsSync(p)) { all.push({ page: p, line: 0, rule: "no-page", url: "", fix: "page not found" }); continue; }
    const text = readFileSync(p, "utf8");
    const r = check(text, p, { checkFullLinks });
    const more = checkUrlsFlag ? await checkUrls(text, { allowHosts }) : [];
    for (const f of [...r.findings, ...more]) all.push({ page: p, ...f });
  }
  for (const f of all) {
    const link = f.url.replace(/&#0*64;?|&#x0*40;?|&commat;/gi, "@");
    let u = null;
    try { if (/^([a-z][a-z\d+.-]*:|\/\/)/i.test(link)) u = new URL(link.startsWith("//") ? "https:" + link : link); } catch {}
    if (u?.host && !(u.pathname + u.search + u.hash).includes("@")) f.url = (link.startsWith("//") ? "" : u.protocol) + "//" + u.host + u.pathname;
    else if (!link.includes("@") || (!link.startsWith("//") && /^[\w./@-]+$/.test(f.url))) f.url = link.split(/[?#]/)[0];
    else f.url = "(link hidden: it can't be read safely)";
  }
  if (json) console.log(JSON.stringify({ findings: all }, null, 2));
  else if (!all.length) console.log("Every image is embedded inline" + (argv.includes("--check-urls") ? " and loads." : "."));
  else for (const f of all) console.log(f.page + ":" + f.line + "  " + f.rule + "  " + f.url.split("?")[0] + "  (" + f.fix + ")");
  return all.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) process.exitCode = await main();
