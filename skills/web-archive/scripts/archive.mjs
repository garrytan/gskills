#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectBlock, fetchPage } from "../../../lib/fetch-page.mjs";
import { renderedHtml, screenshot, startGuard } from "../../../lib/browser.mjs";

const SECRET_PARAM = /^(?:api[_-]?key|apikey|access[_-]?token|id[_-]?token|refresh[_-]?token|auth(?:[_-]?(?:token|key))?|share[_-]?(?:key|token)|passcode|token|secret|passw(?:or)?d|pwd|signature|sig|jwt|key|code|credential|session(?:[_-]?id)?|sid|x-amz-[a-z-]+|x-goog-[a-z-]+)$|[_-](?:api[_-]?)?(?:key|token|secret|password|passwd|signature|credential)$/i;

export function redactUrl(raw) {
  try {
    const u = new URL(raw);
    u.username = ""; u.password = "";
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_PARAM.test(k)) u.searchParams.set(k, "[redacted]");
    }
    if (u.hash && /=/.test(u.hash)) u.hash = "";
    return u.href;
  } catch {
    return String(raw || "")
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1")
      .replace(/[?#].*$/, "");
  }
}

function sanitizeErrorText(text) {
  return String(text || "").replace(/https?:\/\/[^\s"'<>]+/gi, (m) => redactUrl(m));
}

function checkInputUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return "not a valid URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "only http:// and https:// URLs can be archived";
  if (u.username || u.password) return "URLs carrying a username or password are refused";
  return null;
}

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

function protectComments(html) {
  const comments = [];
  const masked = String(html).replace(/<!--[\s\S]*?-->/g, (m) => {
    const i = comments.push(m) - 1;
    return "__GSKILLS_COMMENT_" + i + "__";
  });
  return {
    masked,
    restore: (s) => s.replace(/__GSKILLS_COMMENT_(\d+)__/g, (_, i) => comments[Number(i)] || ""),
  };
}

export const stripScripts = (html) => {
  // Remove comments that do NOT contain nested script tags safely by stripping real <script> elements outside comments first,
  // while never letting <!-- inside a <script> block swallow later tags.
  const noScript = String(html)
    .replace(/<!--[\s\S]*?-->|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/script\s*>|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*\/?>/gi, (m) => (m.startsWith("<!--") ? m : ""));
  const { masked, restore } = protectComments(noScript);
  const cleaned = masked
    .replace(/<meta\b(?:"[^"]*"|'[^']*'|[^>"'])*\bhttp-equiv\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi, "")
    .replace(/([\s/"'])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, (m, p) => (p === '"' || p === "'" ? p : (p === "/" ? " " : "")))
    .replace(/([\s/"'])srcdoc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, (m, p) => (p === '"' || p === "'" ? p : ""))
    .replace(/([\s/"'](?:href|src|action|formaction)\s*=\s*)(?:"[^"]*(?:javascript|vbscript|&#(?:x6a|106))[^"]*"|'[^']*(?:javascript|vbscript|&#(?:x6a|106))[^']*'|javascript:[^\s>]+)/gi, '$1""');
  return restore(cleaned);
};

export const NO_SCRIPT_CSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; object-src \'none\'; frame-src \'none\'; base-uri \'none\'; form-action \'none\'; img-src data:; style-src \'unsafe-inline\' data:; font-src data:; media-src data:">';

function findTagOutsideOpaque(html, re) {
  const opaque = [];
  for (const m of html.matchAll(/<(title|textarea|style|script|xmp)\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi)) {
    opaque.push([m.index, m.index + m[0].length]);
  }
  const inOpaque = (idx) => opaque.some(([a, b]) => idx >= a && idx < b);
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  for (const m of html.matchAll(g)) if (!inOpaque(m.index)) return m;
  return null;
}

export function blockScripts(html) {
  const page = String(html);
  const head = findTagOutsideOpaque(page, /<head\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
  if (head) return page.slice(0, head.index + head[0].length) + NO_SCRIPT_CSP + page.slice(head.index + head[0].length);
  const root = findTagOutsideOpaque(page, /<html\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
  if (root) return page.slice(0, root.index + root[0].length) + "<head>" + NO_SCRIPT_CSP + "</head>" + page.slice(root.index + root[0].length);
  const dt = page.match(/^\s*<!doctype\b[^>]*>/i);
  if (dt) return page.slice(0, dt[0].length) + "<head>" + NO_SCRIPT_CSP + "</head>" + page.slice(dt[0].length);
  return "<head>" + NO_SCRIPT_CSP + "</head>" + page;
}

function stripMonolithMeta(html) {
  return String(html).replace(/^(\s*<!doctype[^>]*>\s*)?<!--\s*Saved from [\s\S]*?-->\s*/i, (m, dt) => dt || "");
}

function cleanBaseUrl(raw) {
  try {
    const u = new URL(raw);
    u.username = ""; u.password = ""; u.search = ""; u.hash = "";
    return u.href;
  } catch { return null; }
}

function escAttr(s) {
  return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function sanitizeExistingBase(html, fallbackUrl) {
  const { masked, restore } = protectComments(html);
  const out = masked.replace(/<base\b[^>]*>/gi, (tag) => {
    return tag.replace(/(\bhref\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i, (m, pre, d, s, u) => {
      const val = d ?? s ?? u ?? "";
      let abs = val;
      try { abs = new URL(val, fallbackUrl).href; } catch {}
      const clean = cleanBaseUrl(abs) || cleanBaseUrl(fallbackUrl) || "";
      return pre + '"' + escAttr(clean) + '"';
    });
  });
  return restore(out);
}

function injectBase(html, baseUrl) {
  const sanitized = sanitizeExistingBase(html, baseUrl);
  const safe = cleanBaseUrl(baseUrl);
  if (!safe || findTagOutsideOpaque(sanitized, /<base\b[^>]*>/i)) return sanitized;
  const tag = '<base href="' + escAttr(safe) + '">';
  const head = findTagOutsideOpaque(sanitized, /<head\b[^>]*>/i);
  if (head) return sanitized.slice(0, head.index + head[0].length) + tag + sanitized.slice(head.index + head[0].length);
  return sanitized;
}

function visibleTextLen(html) {
  return String(html || "")
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
}

function looksLikeBrowserErrorPage(html) {
  const head = String(html || "").slice(0, 6000);
  const title = (head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").trim();
  return /\b(?:429\s+too\s+many\s+requests|too\s+many\s+requests|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout|wikimedia\s+error|error\s+429|rate\s+limit(?:ed)?\s+exceeded)\b/i.test(title);
}

export function findMonolith(env = process.env) {
  const explicit = env === process.env ? process.env.GSKILLS_MONOLITH : env.GSKILLS_MONOLITH;
  if (explicit && existsSync(explicit)) return explicit;
  const names = process.platform === "win32" ? ["monolith.exe", "monolith"] : ["monolith"];
  for (const dir of (env.PATH || "").split(delimiter).filter(Boolean)) {
    for (const n of names) if (existsSync(join(dir, n))) return join(dir, n);
  }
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
  return new Promise((done) => execFile(file, args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, env }, (err, _o, stderr) => done({ ok: !err, error: err ? sanitizeErrorText(String(stderr || err.message).trim().split("\n").slice(-2).join(" ")) : null })));
}

function formatBlocked(list) {
  if (!Array.isArray(list)) return [];
  return list.map((x) => (typeof x === "string" ? x : (x.shown || x.host || "unknown") + (x.kind ? " (" + x.kind + ")" : "")));
}

export async function archiveOne(url, { outDir = "web-archive", noJs = false, now = new Date(), io = {} } = {}) {
  const badUrl = checkInputUrl(url);
  if (badUrl) return { ok: false, url: redactUrl(url), error: badUrl };
  const check = await (io.fetchPage || fetchPage)(url);
  const scriptShell = !check.ok && check.blocked && check.reason === "no-readable-text";
  if (!check.ok && check.blocked && !scriptShell) return { ok: false, url: redactUrl(url), skipped: true, reason: check.reason, detail: sanitizeErrorText(check.detail) };
  if (!check.ok && !scriptShell) {
    return {
      ok: false,
      url: redactUrl(url),
      error: sanitizeErrorText(check.error),
      ...(check.redirectTo ? { redirectTo: redactUrl(check.redirectTo) } : {}),
    };
  }
  const finalTarget = check.url || url;
  let rendered = null;
  let blockedRequests = [];
  if (scriptShell) {
    rendered = await (io.renderedHtml || renderedHtml)(finalTarget);
    if (rendered?.blockedRequests?.length) blockedRequests.push(...formatBlocked(rendered.blockedRequests));
    if (!rendered?.ok) return { ok: false, url: redactUrl(url), error: "client-rendered page failed in browser: " + sanitizeErrorText(rendered?.error || "render failed"), ...(blockedRequests.length ? { blockedRequests: [...new Set(blockedRequests)] } : {}) };
    const gate = detectBlock({ status: 200, body: rendered.html });
    if (gate && gate.reason !== "no-readable-text") return { ok: false, url: redactUrl(url), skipped: true, reason: gate.reason, detail: sanitizeErrorText(gate.detail) };
    if (looksLikeBrowserErrorPage(rendered.html)) return { ok: false, url: redactUrl(url), error: "browser received an error or rate-limit page instead of the target content" };
  }
  mkdirSync(outDir, { recursive: true });
  const slug = freeSlug(outDir, slugFor(finalTarget, now) + "-" + randomBytes(4).toString("hex"));
  const html = resolve(outDir, slug + ".html");
  const png = resolve(outDir, slug + ".png");
  const monolith = (io.findMonolith || findMonolith)();
  let method, noteKind = null;
  if (monolith && !scriptShell) {
    const guard = await (io.startGuard || startGuard)();
    let r;
    try {
      r = await (io.run || run)(monolith, monolithArgs(finalTarget, html, { noJs }), proxyEnv(guard.url));
      blockedRequests.push(...formatBlocked(guard.refused));
    } finally {
      await guard.close();
    }
    if (!r.ok) {
      rmSync(html, { force: true });
      return { ok: false, url: redactUrl(url), error: "monolith failed: " + sanitizeErrorText(r.error), ...(blockedRequests.length ? { blockedRequests: [...new Set(blockedRequests)] } : {}) };
    }
    const pageHost = new URL(finalTarget).hostname.replace(/^\[|\]$/g, "");
    const own = guard.refused.find((x) => x.host === pageHost);
    if (own) {
      rmSync(html, { force: true });
      return { ok: false, url: redactUrl(url), skipped: true, reason: own.kind, detail: "the page's own address is inside your machine or network", blockedRequests: [...new Set(blockedRequests)] };
    }
    const rawHtml = readFileSync(html, "utf8");
    const stripped = sanitizeExistingBase(stripMonolithMeta(rawHtml), finalTarget);
    const gate = detectBlock({ status: 200, body: stripped });
    if (gate && gate.reason !== "no-readable-text") {
      rmSync(html, { force: true });
      return { ok: false, url: redactUrl(url), skipped: true, reason: gate.reason, detail: sanitizeErrorText(gate.detail) };
    }
    if (looksLikeBrowserErrorPage(stripped)) {
      rmSync(html, { force: true });
      return { ok: false, url: redactUrl(url), error: "monolith received an error or rate-limit page instead of the target content" };
    }
    const finalHtml = noJs ? blockScripts(stripScripts(stripped)) : stripped;
    if (finalHtml !== rawHtml) writeFileSync(html, finalHtml);
    method = "monolith";
  } else {
    const r = rendered || await (io.renderedHtml || renderedHtml)(finalTarget);
    if (!rendered && r?.blockedRequests?.length) blockedRequests.push(...formatBlocked(r.blockedRequests));
    if (!r.ok && !check.body) return { ok: false, url: redactUrl(url), error: (monolith ? "client-rendered page failed in browser: " : "monolith is not installed and the browser failed: ") + sanitizeErrorText(r.error) };
    let useBrowserDom = Boolean(r.ok);
    if (useBrowserDom) {
      const browserBad = looksLikeBrowserErrorPage(r.html) || (check.body && visibleTextLen(check.body) >= 120 && visibleTextLen(r.html) < 20);
      if (browserBad) {
        if (check.body && !scriptShell) useBrowserDom = false;
        else return { ok: false, url: redactUrl(url), error: "browser returned an empty or rate-limited page; refusing to archive an error page" };
      }
    }
    const page = useBrowserDom ? r.html : check.body;
    const gate = detectBlock({ status: 200, body: page });
    if (gate && gate.reason !== "no-readable-text") return { ok: false, url: redactUrl(url), skipped: true, reason: gate.reason, detail: sanitizeErrorText(gate.detail) };
    let savedHtml = noJs ? blockScripts(stripScripts(sanitizeExistingBase(page, finalTarget))) : injectBase(page, finalTarget);
    writeFileSync(html, savedHtml, { flag: "wx" });
    method = useBrowserDom ? "browser-dom" : "plain-fetch";
    noteKind = scriptShell && monolith ? "spa" : "no-monolith";
  }
  const shot = await (io.screenshot || screenshot)(finalTarget, png, { width: 1366, height: 2000 });
  if (shot?.blockedRequests?.length) blockedRequests.push(...formatBlocked(shot.blockedRequests));
  blockedRequests = [...new Set(blockedRequests)];
  const files = { html: { path: html, bytes: statSync(html).size, sha256: sha256(html) } };
  if (shot.ok && existsSync(png)) files.screenshot = { path: png, bytes: statSync(png).size, sha256: sha256(png) };
  let note = null;
  if (noteKind) {
    const prefix = noteKind === "spa" ? "client-rendered page captured from browser DOM: " : "monolith not installed: ";
    if (noJs) {
      note = files.screenshot
        ? prefix + "external assets are blocked by offline CSP; use the PNG as the visual record"
        : prefix + "external assets are blocked by offline CSP and no screenshot was captured";
    } else {
      note = prefix + "images and styles are external links, not inlined";
    }
  }
  const partial = !files.screenshot || blockedRequests.length > 0 || method !== "monolith";
  const meta = { url: redactUrl(url), finalUrl: redactUrl(finalTarget), capturedAt: now.toISOString(), method, scripts: noJs ? "removed" : "kept", files, ...(note ? { note } : {}), ...(blockedRequests.length ? { blockedRequests } : {}), ...(partial ? { partial: true } : {}), ...(files.screenshot ? {} : { screenshotError: sanitizeErrorText(shot.error || "no screenshot was written") }) };
  writeFileSync(resolve(outDir, slug + ".meta.json"), JSON.stringify(meta, null, 2) + "\n", { flag: "wx" });
  return { ok: true, ...meta };
}

const USAGE = "usage: archive.mjs <url...> [--file urls.txt] [--out dir] [--no-js | --keep-js] [--yes]";

export function parseArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) return { help: true };
  const out = { outDir: "web-archive", file: undefined, noJs: true, yes: false, urls: [] };
  const need = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v === "" || v.startsWith("-")) throw new Error(flag + " requires a non-empty value");
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") { out.outDir = need(a, i); i++; }
    else if (a === "--file") { out.file = need(a, i); i++; }
    else if (a === "--no-js") out.noJs = true;
    else if (a === "--keep-js") out.noJs = false;
    else if (a === "--yes") out.yes = true;
    else if (a.startsWith("-")) throw new Error("unknown option " + a);
    else out.urls.push(a);
  }
  return out;
}

async function main() {
  let p;
  try { p = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); console.error(USAGE); process.exit(2); }
  if (p.help) { console.log(USAGE); process.exit(0); }
  let fileUrls = [];
  if (p.file) {
    try { fileUrls = readFileSync(p.file, "utf8").split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#")); }
    catch (e) { console.error("could not read --file " + p.file + ": " + e.message); process.exit(2); }
  }
  const urls = [...p.urls, ...fileUrls];
  if (!urls.length) { console.error(USAGE); process.exit(2); }
  if (urls.length > 50 && !p.yes) { console.error("refusing to archive " + urls.length + " URLs without --yes; ask the user first"); process.exit(2); }
  const results = [];
  for (const url of urls) {
    try { results.push(await archiveOne(url, { outDir: p.outDir, noJs: p.noJs })); }
    catch (e) { results.push({ ok: false, url: redactUrl(url), error: sanitizeErrorText(e?.message || e) }); }
  }
  console.log(JSON.stringify(results, null, 2));
  if (results.some((r) => !r.ok)) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(sanitizeErrorText(e?.message || e)); process.exit(1); });
}
