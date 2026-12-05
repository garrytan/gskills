#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { requireEnv } from "../../../lib/env.mjs";

const BASE = "https://api.exa.ai";
const TYPES = new Set(["auto", "fast", "lite", "deep"]);
const SIGNED_PARAM = /^(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig|token|access[_-]?token|auth|api[_-]?key|apikey|key|password|secret)$/i;

export function buildSearchBody(query, opts = {}) {
  if (!query || !String(query).trim()) throw new Error("a search needs a query");
  const type = opts.type || "auto";
  if (!TYPES.has(type)) throw new Error("type must be one of: " + [...TYPES].join(", "));
  const body = { query: String(query), type, numResults: count(opts.n), contents: contentsFor(opts, type) };
  if (opts.objective) body.objective = opts.objective;
  if (opts.category) body.category = opts.category;
  if (opts.domains?.length) body.includeDomains = opts.domains;
  if (opts.exclude?.length) body.excludeDomains = opts.exclude;
  if (opts.after) body.startPublishedDate = isoDate(opts.after);
  if (opts.before) body.endPublishedDate = isoDate(opts.before);
  return body;
}

export function contentsFor(opts = {}, type = "auto") {
  const contents = opts.text ? { text: true } : { highlights: true };
  if (opts.fresh && type === "lite") throw new Error("--fresh does not work with --type lite, which reads only Exa's cache");
  if (opts.fresh) contents.maxAgeHours = 0;
  return contents;
}

export function count(n) {
  if (n === undefined) return 5;
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1 || v > 100) throw new Error("--n takes a whole number from 1 to 100");
  return v;
}

function isoDate(s) {
  const d = new Date(s + "T00:00:00.000Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new Error("dates use a real YYYY-MM-DD: " + s);
  return s + "T00:00:00.000Z";
}

function webUrl(u) {
  let x;
  try { x = new URL(u); } catch { throw new Error("not a valid URL"); }
  if (x.username || x.password) throw new Error("URLs with a username or password in them are not sent");
  if ([...x.searchParams.keys()].some((k) => SIGNED_PARAM.test(k))) throw new Error("signed links and URLs with a token or key in them are not sent");
  if (!/^https?:$/.test(x.protocol)) throw new Error("only http and https URLs, not " + x.protocol);
  x.hash = "";
  return x.href;
}

export function shapeResult(json) {
  if (!json || !Array.isArray(json.results)) throw new Error("Exa's reply had no results list");
  return {
    results: json.results.map((r) => ({ title: r.title || "", url: r.url, publishedDate: r.publishedDate || null, author: r.author || null, highlights: r.highlights || [], text: r.text })),
    notices: json.notices || [],
    requestId: json.requestId || null,
    costDollars: json.costDollars?.total ?? null,
    ...(Array.isArray(json.statuses) ? { failed: json.statuses.filter((x) => x.status && x.status !== "success").map((x) => ({ id: x.id, status: x.status, error: x.error?.tag || x.error || null })) } : {}),
  };
}

export async function callExa(path, body, { env = process.env, fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const key = requireEnv("EXA_API_KEY", { env });
  const res = await fetchImpl(BASE + path, {
    method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* handled below */ }
  if (!res.ok) return { ok: false, status: res.status, error: String(json?.error || json?.message || text || "request failed").slice(0, 300) };
  try { return { ok: true, ...shapeResult(json) }; } catch (e) { return { ok: false, status: res.status, error: e.message }; }
}

export const search = (query, opts = {}, io) => callExa("/search", buildSearchBody(query, opts), io);
export const similar = (url, opts = {}, io) => callExa("/findSimilar", { url: webUrl(url), numResults: count(opts.n), contents: contentsFor(opts) }, io);
export function contents(urls, opts = {}, io) {
  if (!urls?.length) throw new Error("contents needs at least one URL");
  return callExa("/contents", { urls: urls.map(webUrl), ...contentsFor(opts) }, io);
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { positional: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => rest[++i];
    if (a === "--n") opts.n = next();
    else if (a === "--type") opts.type = next();
    else if (a === "--objective") opts.objective = next();
    else if (a === "--category") opts.category = next();
    else if (a === "--domains") opts.domains = next().split(",").filter(Boolean);
    else if (a === "--exclude") opts.exclude = next().split(",").filter(Boolean);
    else if (a === "--after") opts.after = next();
    else if (a === "--before") opts.before = next();
    else if (a === "--fresh") opts.fresh = true;
    else if (a === "--text") opts.text = true;
    else opts.positional.push(a);
  }
  return { command, opts };
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  let out;
  if (command === "search") out = await search(opts.positional.join(" "), opts);
  else if (command === "similar") out = await similar(opts.positional[0], opts);
  else if (command === "contents") out = await contents(opts.positional, opts);
  else {
    console.error("usage: exa.mjs search <query> | similar <url> | contents <url...> [options]");
    process.exit(2);
  }
  console.log(JSON.stringify(out, null, 2));
  if (!out.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
