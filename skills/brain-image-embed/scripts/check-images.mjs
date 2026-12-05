#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { lookup as dnsLookup } from "node:dns/promises";
import { checkTarget, pinnedFetch } from "../../../lib/fetch-page.mjs";

const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif|heic|bmp|tiff?)(?:[?#].*)?$/i;
const WEAK_ALT = /^(?:image|img|photo|picture|screenshot|pic|figure)?\s*\d*$/i;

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
  return { embeds, links };
}

export function check(text, pagePath) {
  const { embeds, links } = scan(text);
  const shown = new Set(embeds.map((e) => e.url));
  const findings = [];
  for (const l of links) if (IMAGE.test(l.url) && !shown.has(l.url)) findings.push({ line: l.line, rule: "bare-link", url: l.url, fix: "embed it inline with ![description](url), then keep the link under it for the full size" });
  for (const e of embeds) {
    if (WEAK_ALT.test(e.text.trim())) findings.push({ line: e.line, rule: "weak-alt", url: e.url, fix: "describe what the image shows" });
    if (/[?&](X-Amz-Expires|X-Amz-Signature|Expires|Signature)=/i.test(e.url)) findings.push({ line: e.line, rule: "expiring-link", url: e.url, fix: "use a repository path or a stable link; signed links stop working" });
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

async function fetchPublic(url, fetchFor, method, timeoutMs, lookup) {
  for (let hops = 0; hops < 5; hops++) {
    if (hasLogin(url)) return { status: 0, login: true };
    if (!publicUrl(url)) return { status: 0, blocked: true };
    const target = await checkTarget(new URL(url), lookup, AbortSignal.timeout(timeoutMs));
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

export async function checkUrls(text, { fetchFor = pinnedFetch, timeoutMs = 15000, lookup = dnsLookup } = {}) {
  const findings = [];
  const seen = new Set();
  for (const e of scan(text).embeds) {
    if (!/^https?:/i.test(e.url) || seen.has(e.url)) continue;
    seen.add(e.url);
    let status = 0;
    try {
      let res = await fetchPublic(e.url, fetchFor, "HEAD", timeoutMs, lookup);
      if (res.status === 405) res = await fetchPublic(e.url, fetchFor, "GET", timeoutMs, lookup);
      if (res.login) { findings.push({ line: e.line, rule: "login-in-link", url: e.url, fix: "the link or a redirect carries a login, which is never sent; use a public link" }); continue; }
      if (res.blocked) { findings.push({ line: e.line, rule: "private-address", url: e.url, fix: "the link or a redirect points at a local or private network address, which is not checked" }); continue; }
      status = res.status;
      await res.body?.cancel();
      const type = res.headers?.get?.("content-type") || "";
      if (status >= 200 && status < 300 && type && !/^image\//i.test(type)) { findings.push({ line: e.line, rule: "not-an-image", url: e.url, status, fix: "the link answers with " + type.split(";")[0] + ", not an image (a login page?)" }); continue; }
    } catch { status = 0; }
    if (status < 200 || status >= 300) findings.push({ line: e.line, rule: "broken", url: e.url, status, fix: "the image does not load; re-host it" });
  }
  return findings;
}

export async function main(argv = process.argv.slice(2)) {
  const pages = argv.filter((a) => !a.startsWith("--"));
  const json = argv.includes("--json");
  if (!pages.length) { console.error("usage: check-images.mjs <page.md> [more pages] [--check-urls] [--json]"); return 2; }
  const all = [];
  for (const p of pages) {
    if (!existsSync(p)) { all.push({ page: p, line: 0, rule: "no-page", url: "", fix: "page not found" }); continue; }
    const text = readFileSync(p, "utf8");
    const r = check(text, p);
    const more = argv.includes("--check-urls") ? await checkUrls(text) : [];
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
