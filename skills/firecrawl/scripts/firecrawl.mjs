#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { requireEnv } from "../../../lib/env.mjs";

const BASE = "https://api.firecrawl.dev/v2";
const FORMATS = new Set(["markdown", "html", "rawHtml", "links", "summary", "screenshot"]);
const SIGNED_PARAM = /^(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig|token|access[_-]?token|auth|api[_-]?key|apikey|key|password|secret)$/i;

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
  x.hash = "";
  return x.href;
}

function bounded(n, name, max) {
  if (n === undefined) return undefined;
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1 || v > max) throw new Error(name + " takes a whole number from 1 to " + max);
  return v;
}

const JOB_ID = /^[A-Za-z0-9-]{8,80}$/;

export function buildRequest(command, opts) {
  const p = opts.positional;
  const limit = bounded(opts.limit, "--limit", 5000);
  switch (command) {
    case "scrape": return { method: "POST", path: "/scrape", body: { url: needUrl(p[0]), formats: formats(opts.formats), onlyMainContent: true } };
    case "search": {
      const query = p.join(" ").trim();
      if (!query) throw new Error("search needs a query");
      return { method: "POST", path: "/search", body: { query, limit: limit ?? 5, ...(opts.full ? { scrapeOptions: { formats: ["markdown"] } } : {}) } };
    }
    case "map": return { method: "POST", path: "/map", body: { url: needUrl(p[0]), limit: limit ?? 100 } };
    case "crawl": {
      if (!limit) throw new Error("crawl needs --limit, so a crawl never runs unbounded");
      return { method: "POST", path: "/crawl", body: { url: needUrl(p[0]), limit, ...(opts.include ? { includePaths: opts.include } : {}), ...(opts.exclude ? { excludePaths: opts.exclude } : {}), scrapeOptions: { formats: ["markdown"], onlyMainContent: true } } };
    }
    case "status": {
      if (!JOB_ID.test(p[0] || "")) throw new Error("status needs a job id");
      return { method: "GET", path: (opts.extract ? "/extract/" : "/crawl/") + p[0] };
    }
    case "next": {
      const u = new URL(needUrl(p[0]));
      if (u.hostname !== "api.firecrawl.dev" || !u.pathname.startsWith("/v2/crawl/")) throw new Error("next takes the 'next' address from a crawl status reply");
      return { method: "GET", path: u.pathname.slice(3) + u.search };
    }
    case "extract": {
      if (!opts.prompt && !opts.schema) throw new Error("extract needs --prompt or --schema");
      if (!p.length) throw new Error("extract needs at least one URL");
      if (p.length > 20) throw new Error("extract takes at most 20 URLs at a time");
      if (p.some((u) => String(u).includes("*"))) throw new Error("extract does not take wildcard URLs, which would cover a whole site; list the pages, or map and crawl with --limit");
      return { method: "POST", path: "/extract", body: { urls: p.map(needUrl), ...(opts.prompt ? { prompt: opts.prompt } : {}), ...(opts.schema ? { schema: JSON.parse(readFileSync(opts.schema, "utf8")) } : {}) } };
    }
    default: throw new Error("unknown command: " + command);
  }
}

export async function call(req, { env = process.env, fetchImpl = fetch, timeoutMs = 120000 } = {}) {
  const key = requireEnv("FIRECRAWL_API_KEY", { env });
  const res = await fetchImpl(BASE + req.path, {
    method: req.method,
    headers: { authorization: "Bearer " + key, ...(req.body ? { "content-type": "application/json" } : {}) },
    ...(req.body ? { body: JSON.stringify(req.body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { return { ok: false, status: res.status, error: "Firecrawl's reply was not JSON" }; }
  if (!res.ok || !json || json.success === false) return { ok: false, status: res.status, error: String(json.error || json.message || "request failed").slice(0, 300) };
  return { ok: true, ...json };
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { positional: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => rest[++i];
    if (a === "--formats") opts.formats = next();
    else if (a === "--limit") opts.limit = next();
    else if (a === "--full") opts.full = true;
    else if (a === "--extract") opts.extract = true;
    else if (a === "--include") (opts.include ??= []).push(next());
    else if (a === "--exclude") (opts.exclude ??= []).push(next());
    else if (a === "--prompt") opts.prompt = next();
    else if (a === "--schema") opts.schema = next();
    else opts.positional.push(a);
  }
  return { command, opts };
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  const out = await call(buildRequest(command, opts));
  console.log(JSON.stringify(out, null, 2));
  if (!out.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
