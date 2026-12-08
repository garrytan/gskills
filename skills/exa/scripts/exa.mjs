#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { requireEnv } from "../../../lib/env.mjs";

const BASE = "https://api.exa.ai";
const TYPES = new Set(["auto", "fast", "lite", "deep"]);
const SIGNED_PARAM = /^(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig|token|access[_-]?token|id[_-]?token|refresh[_-]?token|auth(?:[_-]?token)?|api[_-]?key|apikey|key|code|jwt|password|passwd|secret|credential)$|[_-](?:token|secret|password|passwd|key|apikey|signature|credential)$/i;

class UsageError extends Error {
  constructor(msg) { super(msg); this.usage = true; }
}

function isPrivateIpv4(a, b) {
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseIpv6Groups(raw) {
  let s = raw.split("%")[0];
  const v4Tail = s.match(/:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4Tail) {
    const a = Number(v4Tail[1]), b = Number(v4Tail[2]), c = Number(v4Tail[3]), d = Number(v4Tail[4]);
    if ([a, b, c, d].some((n) => n > 255)) return null;
    s = s.slice(0, v4Tail.index) + ":" + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const fill = 8 - (left.length + right.length);
  if (fill < 0 || (parts.length === 1 && fill !== 0)) return null;
  const full = [...left, ...Array(fill).fill("0"), ...right];
  if (full.length !== 8 || full.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return full.map((g) => parseInt(g, 16));
}

function isPrivateIpv6(raw) {
  const g = parseIpv6Groups(raw);
  if (!g) return true;
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  if (g[0] === 0x2002 && isPrivateIpv4((g[1] >> 8) & 0xff, g[1] & 0xff)) return true;
  return false;
}

function isPrivateHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".ts.net") || h.endsWith(".home.arpa")) return true;
  if (h.includes(":")) return isPrivateIpv6(h);
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) return isPrivateIpv4(Number(v4[1]), Number(v4[2]));
  if (!h.includes(".")) return true;
  return false;
}

export function buildSearchBody(query, opts = {}) {
  if (!query || !String(query).trim()) throw new UsageError("a search needs a query");
  const type = opts.type || "auto";
  if (!TYPES.has(type)) throw new UsageError("type must be one of: " + [...TYPES].join(", "));
  const after = opts.after ? isoDate(opts.after, false) : null;
  const before = opts.before ? isoDate(opts.before, true) : null;
  if (after && before && after > before) throw new UsageError("--after must be on or before --before");
  const body = { query: String(query), type, numResults: count(opts.n), contents: contentsFor(opts, type) };
  if (opts.objective) body.objective = opts.objective;
  if (opts.category) body.category = opts.category;
  if (opts.domains?.length) body.includeDomains = opts.domains;
  if (opts.exclude?.length) body.excludeDomains = opts.exclude;
  if (after) body.startPublishedDate = after;
  if (before) body.endPublishedDate = before;
  return body;
}

export function contentsFor(opts = {}, type = "auto") {
  const contents = opts.text ? { text: true } : { highlights: true };
  if (opts.fresh && type === "lite") throw new UsageError("--fresh does not work with --type lite, which reads only Exa's cache");
  if (opts.fresh) contents.maxAgeHours = 0;
  return contents;
}

export function count(n) {
  if (n === undefined) return 5;
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1 || v > 100) throw new UsageError("--n takes a whole number from 1 to 100");
  return v;
}

function isoDate(s, endOfDay = false) {
  const d = new Date(s + "T00:00:00.000Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new UsageError("dates use a real YYYY-MM-DD: " + s);
  return s + (endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z");
}

function webUrl(u) {
  let x;
  try { x = new URL(u); } catch { throw new UsageError("not a valid URL"); }
  if (x.username || x.password) throw new UsageError("URLs with a username or password in them are not sent");
  if (!/^https?:$/.test(x.protocol)) throw new UsageError("only http and https URLs, not " + x.protocol);
  if (isPrivateHost(x.hostname)) throw new UsageError("URLs pointing to private or local addresses are not sent");
  if ([...x.searchParams.keys()].some((k) => SIGNED_PARAM.test(k))) throw new UsageError("signed links and URLs with a token or key in them are not sent");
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
  let res, text;
  try {
    res = await fetchImpl(BASE + path, {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    return { ok: false, status: 0, error: String(e?.message || e || "network error").slice(0, 300) };
  }
  let json = null;
  try { json = JSON.parse(text); } catch { /* handled below */ }
  if (!res.ok) return { ok: false, status: res.status, error: String(json?.error || json?.message || text || "request failed").slice(0, 300) };
  try { return { ok: true, ...shapeResult(json) }; } catch (e) { return { ok: false, status: res.status, error: e.message }; }
}

export const search = (query, opts = {}, io) => callExa("/search", buildSearchBody(query, opts), io);
export const similar = (url, opts = {}, io) => callExa("/findSimilar", { url: webUrl(url), numResults: count(opts.n), contents: contentsFor(opts) }, io);
export function contents(urls, opts = {}, io) {
  if (!urls?.length) throw new UsageError("contents needs at least one URL");
  return callExa("/contents", { urls: urls.map(webUrl), ...contentsFor(opts) }, io);
}

const USAGE = "usage: exa.mjs search <query> [--n 5] [--type auto|fast|lite|deep] [--category c] [--domains a,b] [--exclude a,b] [--after YYYY-MM-DD] [--before YYYY-MM-DD] [--objective text] [--fresh] [--text] | similar <url> [--n 5] [--fresh] [--text] | contents <url...> [--fresh] [--text]";

export function parseArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) return { command: "help", opts: { positional: [] } };
  const [command, ...rest] = argv;
  const opts = { positional: [] };
  const seen = new Set();
  const need = (flag, i) => {
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(flag + " requires a value");
    return v;
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--n") { seen.add(a); opts.n = need(a, i); i++; }
    else if (a === "--type") { seen.add(a); opts.type = need(a, i); i++; }
    else if (a === "--objective") { seen.add(a); opts.objective = need(a, i); i++; }
    else if (a === "--category") { seen.add(a); opts.category = need(a, i); i++; }
    else if (a === "--domains") { seen.add(a); opts.domains = need(a, i).split(",").map((s) => s.trim()).filter(Boolean); i++; }
    else if (a === "--exclude") { seen.add(a); opts.exclude = need(a, i).split(",").map((s) => s.trim()).filter(Boolean); i++; }
    else if (a === "--after") { seen.add(a); opts.after = need(a, i); i++; }
    else if (a === "--before") { seen.add(a); opts.before = need(a, i); i++; }
    else if (a === "--fresh") opts.fresh = true;
    else if (a === "--text") opts.text = true;
    else if (a.startsWith("--")) throw new UsageError("unknown option " + a);
    else opts.positional.push(a);
  }
  if (command === "similar") {
    for (const f of ["--type", "--objective", "--category", "--domains", "--exclude", "--after", "--before"]) {
      if (seen.has(f)) throw new UsageError(f + " is only valid with search");
    }
  } else if (command === "contents") {
    for (const f of ["--n", "--type", "--objective", "--category", "--domains", "--exclude", "--after", "--before"]) {
      if (seen.has(f)) throw new UsageError(f + " is not valid with contents");
    }
  }
  return { command, opts };
}

async function main() {
  let parsed;
  try { parsed = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  const { command, opts } = parsed;
  if (command === "help") { console.log(USAGE); process.exit(0); }
  let out;
  try {
    if (command === "search") out = await search(opts.positional.join(" "), opts);
    else if (command === "similar") {
      if (opts.positional.length !== 1) throw new UsageError("similar requires exactly one URL");
      out = await similar(opts.positional[0], opts);
    } else if (command === "contents") out = await contents(opts.positional, opts);
    else { console.error(USAGE); process.exit(2); }
  } catch (e) {
    console.error(e.message);
    process.exit(e?.usage || /EXA_API_KEY/.test(String(e?.message || "")) ? 2 : 1);
  }
  console.log(JSON.stringify(out, null, 2));
  if (!out.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
