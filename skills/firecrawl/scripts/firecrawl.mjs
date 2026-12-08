#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireEnv } from "../../../lib/env.mjs";
import { fetchPage, internalAddressClass } from "../../../lib/fetch-page.mjs";

const BASE = "https://api.firecrawl.dev/v2";
const FORMATS = new Set(["markdown", "html", "rawHtml", "links", "summary", "screenshot"]);
const SIGNED_PARAM = /^(?:x-(?:amz|goog)-[a-z-]+|signature|sig|token|(?:[a-z0-9]+[_-])*token|auth|api[_-]?key|apikey|(?:[a-z0-9]+[_-])*key|(?:[a-z0-9]+[_-])*secret|key|password|passwd|pwd|secret|credential|jwt|code|session(?:[_-]?id)?|sid)$/i;
const QUERY_SECRET = new RegExp(["-----BEGIN [A-Z ]*PRIVATE KEY-----", "\\b(?:" + ["s" + "k-[A-Za-z0-9_-]{16,}", "g" + "h[pousr]_[A-Za-z0-9]{20,}", "github_" + "pat_[A-Za-z0-9_]{20,}", "x" + "ox[abprs]-[A-Za-z0-9-]{10,}", "AK" + "IA[0-9A-Z]{16}", "AI" + "za[0-9A-Za-z_-]{35}", "e" + "yJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}"].join("|") + ")", "https?:\\/\\/[^\\s/@:]+:[^\\s/@]+@"].join("|"), "i");

function isPrivateHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".localdomain") || h.endsWith(".internal") || h.endsWith(".ts.net") || h.endsWith(".home.arpa") || h.endsWith(".lan")) return true;
  if (isIP(h)) return Boolean(internalAddressClass(h));
  return !h.includes(".");
}

function formats(list) {
  const f = (list || "markdown").split(",").map((s) => s.trim()).filter(Boolean);
  const bad = f.filter((x) => !FORMATS.has(x));
  if (bad.length) throw new Error("unknown format: " + bad.join(", "));
  return f;
}

function needUrl(u) {
  let x;
  try { x = new URL(u); } catch { throw new Error("a URL starting with http:// or https:// is required"); }
  if (!/^https?:$/.test(x.protocol)) throw new Error("a URL starting with http:// or https:// is required");
  if (x.username || x.password) throw new Error("URLs with credentials in them are not sent");
  if ([...x.searchParams.keys()].some((k) => SIGNED_PARAM.test(k))) throw new Error("signed links and URLs with a token or key in them are not sent");
  if (isPrivateHost(x.hostname)) throw new Error("private or local network URLs are not sent to Firecrawl");

  x.hash = "";
  return x.href;
}

function checkQuery(query) {
  if (QUERY_SECRET.test(query)) throw new Error("search query appears to contain credentials or a secret token; refusing to send");
  for (const m of query.matchAll(/\bsite:([^\s]+)/gi)) {
    const raw = m[1].replace(/^["'(]+|["'),;]+$/g, "").replace(/^https?:\/\//i, "");
    const hostPort = raw.replace(/\/.*$/, "");
    const hostOnly = hostPort.startsWith("[") ? hostPort.replace(/]:\d+$/, "]") : hostPort.replace(/:\d+$/, "");
    if (isPrivateHost(hostOnly)) throw new Error("private or internal site: targets are not sent to Firecrawl");
  }
  for (const m of query.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) {
    cleanUrl(m[0]);
  }
  return query;
}

function bounded(n, name, max) {
  if (n === undefined) return undefined;
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1 || v > max) throw new Error(name + " takes a whole number from 1 to " + max);
  return v;
}

const JOB_ID = /^[A-Za-z0-9-]{8,80}$/;

function rejectExtraFlags(command, opts, allowed) {
  const map = { formats: "--formats", limit: "--limit", full: "--full", extract: "--extract", confirmLarge: "--confirm-large", include: "--include", exclude: "--exclude", prompt: "--prompt", schema: "--schema" };
  for (const [k, flag] of Object.entries(map)) {
    if (opts[k] !== undefined && !allowed.has(k)) throw new Error(flag + " is not valid with " + command);
  }
}

export function buildRequest(command, opts) {
  const p = opts.positional;
  switch (command) {
    case "preflight": {
      rejectExtraFlags(command, opts, new Set([]));
      if (p.length !== 1) throw new Error("preflight takes exactly one URL");
      return { local: true, command: "preflight", url: needUrl(p[0]) };
    }
    case "scrape": {
      rejectExtraFlags(command, opts, new Set(["formats"]));
      if (p.length !== 1) throw new Error("scrape takes exactly one URL");
      return { method: "POST", path: "/scrape", body: { url: needUrl(p[0]), formats: formats(opts.formats), onlyMainContent: true } };
    }
    case "search": {
      rejectExtraFlags(command, opts, new Set(["limit", "full", "confirmLarge"]));
      const query = p.join(" ").trim();
      if (!query) throw new Error("search needs a query");
      checkQuery(query);
      const lim = bounded(opts.limit, "--limit", 100) ?? 5;
      if (opts.full && lim > 20 && !opts.confirmLarge) throw new Error("full-text search over 20 results requires explicit user approval and --confirm-large");
      return { method: "POST", path: "/search", body: { query, limit: lim, ...(opts.full ? { scrapeOptions: { formats: ["markdown"] } } : {}) } };
    }
    case "map": {
      rejectExtraFlags(command, opts, new Set(["limit"]));
      if (p.length !== 1) throw new Error("map takes exactly one URL");
      return { method: "POST", path: "/map", body: { url: needUrl(p[0]), limit: bounded(opts.limit, "--limit", 5000) ?? 100 } };
    }
    case "crawl": {
      rejectExtraFlags(command, opts, new Set(["limit", "include", "exclude", "confirmLarge"]));
      if (p.length !== 1) throw new Error("crawl takes exactly one URL");
      const limit = bounded(opts.limit, "--limit", 5000);
      if (limit === undefined) throw new Error("crawl requires --limit <n>");
      if (limit > 50 && !opts.confirmLarge) throw new Error("crawl over 50 pages requires explicit user approval and --confirm-large");
      const body = { url: needUrl(p[0]), limit, scrapeOptions: { formats: ["markdown"], onlyMainContent: true } };
      if (opts.include?.length) body.includePaths = opts.include;
      if (opts.exclude?.length) body.excludePaths = opts.exclude;
      return { method: "POST", path: "/crawl", body };
    }
    case "cancel": {
      rejectExtraFlags(command, opts, new Set([]));
      if (p.length !== 1 || !JOB_ID.test(p[0])) throw new Error("cancel takes a single crawl job id (letters, digits, hyphens)");
      return { method: "DELETE", path: "/crawl/" + p[0] };
    }
    case "status": {
      rejectExtraFlags(command, opts, new Set(["extract"]));
      if (p.length !== 1 || !JOB_ID.test(p[0])) throw new Error("status takes a single job id (letters, digits, hyphens)");
      return { method: "GET", path: (opts.extract ? "/extract/" : "/crawl/") + p[0] };
    }
    case "next": {
      rejectExtraFlags(command, opts, new Set([]));
      if (p.length !== 1) throw new Error("next takes the URL from a crawl response's next field");
      let x;
      try { x = new URL(p[0]); } catch { throw new Error("next takes a Firecrawl URL"); }
      if (x.origin !== "https://api.firecrawl.dev" || !x.pathname.startsWith("/v2/crawl/")) throw new Error("next only follows https://api.firecrawl.dev/v2/crawl/... URLs");
      return { method: "GET", path: x.pathname.slice(3) + x.search };
    }
    case "extract": {
      rejectExtraFlags(command, opts, new Set(["prompt", "schema"]));
      if (!p.length) throw new Error("extract needs at least one URL");
      if (p.length > 20) throw new Error("extract takes at most 20 URLs");
      if (p.some((u) => u.includes("*"))) throw new Error("wildcard URLs are refused; pass explicit URLs or run map first");
      const urls = p.map(needUrl);
      if (!opts.prompt && !opts.schema) throw new Error("extract needs --prompt or --schema");
      const body = { urls };
      if (opts.prompt) body.prompt = opts.prompt;
      if (opts.schema) body.schema = JSON.parse(readFileSync(opts.schema, "utf8"));
      return { method: "POST", path: "/extract", body };
    }
    default: throw new Error("unknown command: " + command);
  }
}

export async function call(req, { env = process.env, fetchImpl = fetch, timeoutMs = 60000 } = {}) {
  const key = requireEnv("FIRECRAWL_API_KEY", { env });
  let res;
  try {
    res = await fetchImpl(BASE + req.path, {
      method: req.method,
      headers: { authorization: "Bearer " + key, ...(req.body ? { "content-type": "application/json" } : {}) },
      ...(req.body ? { body: JSON.stringify(req.body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { ok: false, status: 0, error: e?.name === "TimeoutError" ? "request timed out" : String(e?.message || "network error").slice(0, 300) };
  }
  const retryAfter = res.headers?.get?.("retry-after") || null;
  let text;
  try { text = await res.text(); } catch (e) { return { ok: false, status: res.status || 0, error: String(e?.message || "failed reading response").slice(0, 300), ...(retryAfter ? { retryAfter } : {}) }; }
  let json;
  try { json = JSON.parse(text); } catch { return { ok: false, status: res.status, error: "Firecrawl's reply was not JSON", ...(retryAfter ? { retryAfter } : {}) }; }
  if (!res.ok || !json || json.success === false) return { ok: false, status: res.status, error: String(json?.error || json?.message || "request failed").slice(0, 300), ...(retryAfter ? { retryAfter } : {}) };
  return { ok: true, ...json };
}

const USAGE = "usage: firecrawl.mjs preflight <url> | scrape <url> [--formats markdown] | map <url> [--limit 100] | crawl <url> --limit <n> [--include regex] [--exclude regex] [--confirm-large] | cancel <id> | extract <url...> (--prompt p | --schema file.json) | search <query> [--limit 5] [--full] [--confirm-large] | status <id> [--extract] | next <url>  [--out file [--overwrite]]";

export function parseArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) return { command: "help", opts: { positional: [] } };
  const [command, ...rest] = argv;
  const opts = { positional: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = (flag) => {
      const v = rest[++i];
      if (v === undefined || v === "" || v.startsWith("--")) throw new Error(flag + " requires a value");
      return v;
    };
    if (a === "--formats") opts.formats = next(a);
    else if (a === "--limit") opts.limit = next(a);
    else if (a === "--full") opts.full = true;
    else if (a === "--extract") opts.extract = true;
    else if (a === "--confirm-large") opts.confirmLarge = true;
    else if (a === "--overwrite") opts.overwrite = true;
    else if (a === "--out") opts.out = next(a);
    else if (a === "--include") (opts.include ??= []).push(next(a));
    else if (a === "--exclude") (opts.exclude ??= []).push(next(a));
    else if (a === "--prompt") opts.prompt = next(a);
    else if (a === "--schema") opts.schema = next(a);
    else if (a.startsWith("--")) throw new Error("unknown option " + a);
    else opts.positional.push(a);
  }
  return { command, opts };
}

function writeOut(outPath, payload, overwrite) {
  const target = resolve(outPath);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error("refusing to write --out through a symlink: " + outPath);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = target + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp";
  writeFileSync(tmp, payload, { mode: 0o600, flag: "wx" });
  try { chmodSync(tmp, 0o600); } catch {}
  if (overwrite) {
    renameSync(tmp, target);
  } else {
    try { linkSync(tmp, target); rmSync(tmp, { force: true }); }
    catch (e) { rmSync(tmp, { force: true }); throw new Error(e.code === "EEXIST" ? "output file already exists: " + outPath + " (pass --overwrite after user approval)" : e.message); }
  }
}

async function main() {
  let req, opts;
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.command === "help") { console.log(USAGE); process.exit(0); }
    opts = parsed.opts;
    if (opts.out) {
      const target = resolve(opts.out);
      if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error("refusing to write --out through a symlink: " + opts.out);
      if (existsSync(target) && !opts.overwrite) throw new Error("output file already exists: " + opts.out + " (pass --overwrite after user approval)");
    }
    req = buildRequest(parsed.command, opts);
    if (!req.local) requireEnv("FIRECRAWL_API_KEY");
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  let out;
  if (req.local && req.command === "preflight") {
    const r = await fetchPage(req.url);
    out = r.ok
      ? { ok: true, plainHtmlSufficient: (r.text || "").length >= 200, url: r.url, textLength: (r.text || "").length, sample: (r.text || "").slice(0, 400) }
      : { ok: false, blocked: Boolean(r.blocked), reason: r.reason || null, error: r.detail || r.error };
  } else {
    out = await call(req);
  }
  const payload = JSON.stringify(out, null, 2) + "\n";
  if (opts.out) {
    if (!out.ok) { process.stderr.write(payload); process.exit(1); }
    try { writeOut(opts.out, payload, opts.overwrite); }
    catch (e) { console.error(e.message); process.exit(1); }
    console.log(JSON.stringify({ ok: out.ok, written: opts.out, bytes: Buffer.byteLength(payload) }));
  } else {
    process.stdout.write(payload);
  }
  if (!out.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
