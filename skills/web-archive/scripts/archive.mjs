#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectBlock, fetchPage } from "../../../lib/fetch-page.mjs";
import { renderedHtml, screenshot, startGuard } from "../../../lib/browser.mjs";

export function slugFor(url, when = new Date()) {
  const u = new URL(url);
  const path = (u.hostname + u.pathname).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70);
  const digest = createHash("sha256").update(u.href).digest("hex").slice(0, 8);
  return path + "-" + digest + "-" + when.toISOString().replace(/[-:.]/g, "").slice(0, 18) + "Z";
}

export function freeSlug(outDir, slug) {
  for (let i = 0; ; i++) {
    const candidate = i ? slug + "-" + i : slug;
    if (![".html", ".png", ".meta.json"].some((ext) => existsSync(resolve(outDir, candidate + ext)))) return candidate;
  }
}

export const stripScripts = (html) => String(html).replace(/<script\b[\s\S]*?<\/script\s*>/gi, "").replace(/<script\b[^>]*\/?>/gi, "").replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");

export const NO_SCRIPT_CSP = '<meta http-equiv="Content-Security-Policy" content="script-src \'none\'; object-src \'none\'; frame-src \'none\'">';

export function blockScripts(html) {
  const page = String(html);
  const head = page.match(/<head\b[^>]*>/i);
  if (head) return page.slice(0, head.index + head[0].length) + NO_SCRIPT_CSP + page.slice(head.index + head[0].length);
  const root = page.match(/<html\b[^>]*>/i);
  if (root) return page.slice(0, root.index + root[0].length) + "<head>" + NO_SCRIPT_CSP + "</head>" + page.slice(root.index + root[0].length);
  return "<head>" + NO_SCRIPT_CSP + "</head>" + page;
}

export function findMonolith(env = process.env) {
  for (const dir of (env.PATH || "").split(delimiter).filter(Boolean)) if (existsSync(join(dir, "monolith"))) return join(dir, "monolith");
  return null;
}

export function monolithArgs(url, out, { noJs = false } = {}) {
  return [...(noJs ? ["-j"] : []), "-t", "60", "-o", out, url];
}

export function proxyEnv(proxyUrl, env = process.env) {
  const out = { ...env };
  for (const name of ["NO_PROXY", "no_proxy"]) delete out[name];
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) out[name] = out[name.toLowerCase()] = proxyUrl;
  return out;
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

function run(file, args, env) {
  return new Promise((done) => execFile(file, args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, env }, (err, _o, stderr) => done({ ok: !err, error: err ? String(stderr || err.message).trim().split("\n").slice(-2).join(" ") : null })));
}

export async function archiveOne(url, { outDir = "web-archive", noJs = false, now = new Date(), io = {} } = {}) {
  const check = await (io.fetchPage || fetchPage)(url);
  const scriptShell = !check.ok && check.blocked && check.reason === "no-readable-text";
  if (!check.ok && check.blocked && !scriptShell) return { ok: false, url, skipped: true, reason: check.reason, detail: check.detail };
  if (!check.ok && !scriptShell) return { ok: false, url, error: check.error };
  mkdirSync(outDir, { recursive: true });
  const slug = freeSlug(outDir, slugFor(check.url || url, now) + "-" + randomBytes(4).toString("hex"));
  const html = resolve(outDir, slug + ".html");
  const png = resolve(outDir, slug + ".png");
  const monolith = (io.findMonolith || findMonolith)();
  let method, note = null, blockedRequests = [];
  if (monolith) {
    const guard = await (io.startGuard || startGuard)();
    let r;
    try {
      r = await (io.run || run)(monolith, monolithArgs(check.url, html, { noJs }), proxyEnv(guard.url));
      blockedRequests = [...new Set(guard.refused.map((x) => x.shown + " (" + x.kind + ")"))];
    } finally {
      await guard.close();
    }
    if (!r.ok) return { ok: false, url, error: "monolith failed: " + r.error, ...(blockedRequests.length ? { blockedRequests } : {}) };
    const pageHost = new URL(check.url || url).hostname.replace(/^\[|\]$/g, "");
    const own = guard.refused.find((x) => x.host === pageHost);
    if (own) {
      rmSync(html, { force: true });
      return { ok: false, url, skipped: true, reason: own.kind, detail: "the page's own address is inside your machine or network", blockedRequests };
    }
    if (noJs) writeFileSync(html, blockScripts(readFileSync(html, "utf8")));
    method = "monolith";
  } else {
    const r = await (io.renderedHtml || renderedHtml)(check.url);
    if (!r.ok && !check.body) return { ok: false, url, error: "monolith is not installed and the browser failed: " + r.error };
    const page = r.ok ? r.html : check.body;
    const gate = detectBlock({ status: 200, body: page });
    if (gate && gate.reason !== "no-readable-text") return { ok: false, url, skipped: true, reason: gate.reason, detail: gate.detail };
    writeFileSync(html, noJs ? blockScripts(stripScripts(page)) : page, { flag: "wx" });
    method = r.ok ? "browser-dom" : "plain-fetch";
    note = "monolith not installed: images and styles are links, not inlined";
  }
  const shot = await (io.screenshot || screenshot)(check.url, png, { width: 1366, height: 2000 });
  const files = { html: { path: html, bytes: statSync(html).size, sha256: sha256(html) } };
  if (shot.ok && existsSync(png)) files.screenshot = { path: png, bytes: statSync(png).size, sha256: sha256(png) };
  const meta = { url, finalUrl: check.url || url, capturedAt: now.toISOString(), method, scripts: noJs ? "removed" : "kept", files, ...(note ? { note } : {}), ...(blockedRequests.length ? { blockedRequests } : {}), ...(files.screenshot && !blockedRequests.length ? {} : { partial: true }), ...(files.screenshot ? {} : { screenshotError: shot.error || "no screenshot was written" }) };
  writeFileSync(resolve(outDir, slug + ".meta.json"), JSON.stringify(meta, null, 2) + "\n", { flag: "wx" });
  return { ok: true, ...meta };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const outDir = opt("--out") || "web-archive";
  const file = opt("--file");
  const noJs = args.includes("--no-js");
  const urls = [...args.filter((a) => !a.startsWith("--")), ...(file ? readFileSync(file, "utf8").split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#")) : [])];
  if (!urls.length) { console.error("usage: archive.mjs <url...> [--file urls.txt] [--out dir] [--no-js]"); process.exit(2); }
  const results = [];
  for (const url of urls) results.push(await archiveOne(url, { outDir, noJs }));
  console.log(JSON.stringify(results, null, 2));
  if (results.some((r) => !r.ok)) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
