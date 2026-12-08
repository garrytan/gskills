import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { PassThrough, Readable } from "node:stream";
import zlib from "node:zlib";

const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const USER_AGENT = "gskills-fetch/1.0 (personal agent; one request per page)";

const STATUS_REASONS = {
  401: ["login-required", "the site asks for a login before showing this page"],
  402: ["payment-required", "the site asks for payment before showing this page"],
  403: ["forbidden", "the site refused this request"],
  407: ["proxy-auth-required", "a network proxy asked for credentials"],
  429: ["rate-limited", "the site is limiting how often it can be read; try again later"],
  451: ["unavailable-for-legal-reasons", "the site says this page is withheld for legal reasons"],
};

const BODY_SIGNS = [
  { reason: "bot-check", says: "the site showed an automated-visitor check instead of the page", re: /just a moment\.\.\.|checking your browser|verify (?:that )?you are (?:a )?human|are you a robot|cf-chl|challenge-platform|px-captcha|g-recaptcha|h-captcha|enable javascript and cookies to continue|pardon our interruption/i },
  { reason: "subscriber-only", says: "the site shows this page to subscribers only", re: /subscribe (?:for free )?to (?:keep|continue) reading|this (?:article|story) is (?:only )?for subscribers|to continue reading,? (?:please )?(?:subscribe|sign in|log in)|create a free account to (?:continue|keep reading)/i },
  { reason: "login-required", says: "the site asks for a login before showing this page", re: /(?:sign|log) in to (?:continue|view this page|see this)|you must be (?:signed|logged) in/i },
];

export function htmlToText(html) {
  return String(html)
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
}

export function detectBlock({ status, body = "", minTextChars = 200 }) {
  const known = STATUS_REASONS[status];
  if (known) return { reason: known[0], detail: known[1] + " (HTTP " + status + ")" };
  const head = String(body).slice(0, 200000);
  const readable = status >= 200 && status < 300 && htmlToText(head).length >= minTextChars * 5;
  for (const sign of BODY_SIGNS) if (!(readable && sign.reason !== "subscriber-only") && sign.re.test(head)) return { reason: sign.reason, detail: sign.says + (status >= 400 ? " (HTTP " + status + ")" : "") };
  if (status === 503) return { reason: "unavailable", detail: "the site is unavailable right now (HTTP 503)" };
  if (status >= 200 && status < 300 && /<html|<body/i.test(head) && htmlToText(head).length < minTextChars) return { reason: "no-readable-text", detail: "the page has almost no text without running its scripts" };
  return null;
}

const MAX_REDIRECTS = 5;

function ipv4Class(ip) {
  const [a, b, c, d] = ip.split(".").map(Number);
  if (a === 169 && b === 254 && c === 169 && d === 254) return "metadata-service";
  if (a === 0) return "unspecified";
  if (a === 127) return "loopback";
  if (a === 169 && b === 254) return "link-local";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return "private-network";
  if (a === 198 && (b === 18 || b === 19)) return "benchmark-network";
  if (a >= 224 && a <= 239) return "multicast";
  if (a >= 240) return "reserved";
  return null;
}

function ipv6Groups(ip) {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  const v4 = s.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) s = s.slice(0, v4.index) + ((+v4[1] << 8) | +v4[2]).toString(16) + ":" + ((+v4[3] << 8) | +v4[4]).toString(16);
  const [head, tail] = s.split("::");
  const parts = (x) => (x ? x.split(":").map((g) => parseInt(g, 16)) : []);
  if (tail === undefined) return parts(head);
  const h = parts(head), t = parts(tail);
  return [...h, ...Array(8 - h.length - t.length).fill(0), ...t];
}

// The kind of address an IP is when it points inside the user's own machine or
// network (or a cloud metadata service), or null for a public address.
export function internalAddressClass(ip) {
  if (isIP(ip) === 4) return ipv4Class(ip);
  if (isIP(ip) !== 6) return null;
  const g = ipv6Groups(ip);
  if (g.slice(0, 6).every((x) => x === 0) || (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) || (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0)) {
    if (g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] <= 1) return g[7] === 1 ? "loopback" : "unspecified";
    return ipv4Class([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join("."));
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return "private-network";
  if (g[0] === 0x2001 && g[1] === 0) return "tunnel";
  if ((g[0] & 0xff00) === 0xff00) return "multicast";
  if ((g[0] & 0xffc0) === 0xfec0) return "private-network";
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return ipv4Class([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join("."));
  if (g[0] === 0x2002) return ipv4Class([g[1] >> 8, g[1] & 255, g[2] >> 8, g[2] & 255].join("."));
  if (g[0] === 0xfd00 && g[1] === 0xec2 && g.slice(2, 7).every((x) => x === 0) && g[7] === 0x254) return "metadata-service";
  if ((g[0] & 0xfe00) === 0xfc00) return "private-network";
  if ((g[0] & 0xffc0) === 0xfe80) return "link-local";
  return null;
}

// Looks the host up once and returns every address it has ({ addresses }), the
// first internal one ({ kind, address }), or { error }. The addresses returned
// are the ones the request must connect to, so a second lookup can't change them.
// Every address of this machine's own network interfaces, public ones included:
// a service listening on one may trust requests that come from the machine itself.
export function machineAddresses() {
  return new Set(Object.values(networkInterfaces()).flat().map((a) => a.address.replace(/%.*$/, "")));
}

export async function checkTarget(url, lookup = dnsLookup, signal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS), { allowInternal = false, ownAddresses = machineAddresses() } = {}) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses = [{ address: host, family: isIP(host) }];
  if (!isIP(host)) {
    const aborted = new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    try { addresses = (await Promise.race([lookup(host, { all: true, verbatim: true }), aborted])).map((a) => ({ address: a.address, family: a.family || isIP(a.address) })); } catch { return { error: signal.aborted ? "no address for " + host + " within the time limit" : "could not look up the address of " + host }; }
    if (!addresses.length || addresses.some((a) => !isIP(a.address))) return { error: "could not look up the address of " + host };
  }
  if (!allowInternal) for (const { address } of addresses) {
    const g = isIP(address) === 6 ? ipv6Groups(address) : null;
    const v4 = g && g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff ? [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".") : null;
    const kind = internalAddressClass(address) || (ownAddresses.has(address) || ownAddresses.has(v4) ? "local-interface" : null);
    if (kind) return { kind, address };
  }
  return { addresses };
}

export async function internalTarget(url, lookup, signal) {
  const r = await checkTarget(url, lookup, signal);
  return r.addresses ? null : r;
}

// Connects only to the given, already checked addresses, whatever the host name
// resolves to by now. TLS still checks the certificate against the host name.
export function pinnedLookup(addresses) {
  return (host, options, callback) => {
    if (typeof options === "function") callback = options;
    if (options?.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  };
}

const DECODERS = new Map([["gzip", () => zlib.createGunzip()], ["x-gzip", () => zlib.createGunzip()], ["deflate", () => zlib.createInflate()], ["br", () => zlib.createBrotliDecompress()]]);

const DEFAULT_ACCEPT = "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5";
const SENSITIVE_REDIRECT_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token|x-access-token|x-secret-key|x-session-token|private-token|x-csrf-token|x-xsrf-token)$|(?:^|-)(?:auth|token|secret|api-?key|cookie|credential|password|session)(?:$|-)/i;

// A fetch-like function (url, { method, headers, signal, maxBytes, accept })
// that connects only to the given addresses from checkTarget, for callers that
// check a URL themselves. It follows no redirects and sends no body.
export function pinnedFetch(addresses, { maxBytes, accept } = {}) {
  return (href, init = {}) => new Promise((resolve, reject) => {
    const cap = init.maxBytes !== undefined ? init.maxBytes : maxBytes;
    if (cap !== undefined && cap !== null && (!Number.isFinite(cap) || cap < 0)) {
      return reject(new RangeError("maxBytes must be a non-negative finite number"));
    }
    const url = new URL(href);
    const method = init.method || "GET";
    const outHeaders = Object.fromEntries(new Headers(init.headers));
    const effectiveAccept = init.accept ?? accept;
    if (effectiveAccept && !Object.hasOwn(outHeaders, "accept")) outHeaders.accept = String(effectiveAccept);
    outHeaders["accept-encoding"] = "gzip, deflate, br";
    const req = (url.protocol === "https:" ? https : http).request(url, { method, headers: outHeaders, signal: init.signal, lookup: pinnedLookup(addresses), agent: false }, (res) => {
      try {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) for (const v of [].concat(value)) headers.append(name, v);
        const codings = String(res.headers["content-encoding"] || "").split(",").map((c) => c.trim().toLowerCase()).filter((c) => c && c !== "identity");
        const unknown = codings.find((c) => !DECODERS.has(c));
        if (unknown) throw Object.assign(new Error("unsupported content encoding"), { code: "UNSUPPORTED_CONTENT_ENCODING" });
        const empty = method === "HEAD" || [204, 205, 304].includes(res.statusCode);
        let body = res;
        if (!empty && codings.length) {
          let received = 0;
          let ended = false;
          res.on("data", (chunk) => (received += chunk.length));
          res.on("end", () => (ended = true));
          for (const coding of codings.reverse()) {
            const decoder = DECODERS.get(coding)();
            body.on("error", (err) => decoder.destroy(err));
            body = body.pipe(decoder);
          }
          const decoded = body;
          body = new PassThrough();
          decoded.pipe(body);
          decoded.on("error", (err) => (ended && received === 0 ? body.end() : body.destroy(err)));
        }
        if (!empty && cap !== undefined && cap !== null) {
          let bytesSeen = 0;
          const limiter = new PassThrough();
          const source = body;
          source.on("data", (chunk) => {
            bytesSeen += chunk.length;
            if (bytesSeen > cap) {
              const err = Object.assign(new Error("response body exceeded maxBytes (" + cap + ")"), { code: "MAX_BYTES_EXCEEDED" });
              source.destroy(err);
              res.destroy();
              limiter.destroy(err);
              return;
            }
            if (!limiter.write(chunk)) source.pause();
          });
          limiter.on("drain", () => source.resume());
          source.on("end", () => limiter.end());
          source.on("error", (err) => limiter.destroy(err));
          limiter.on("close", () => { if (!source.destroyed) source.destroy(); });
          body = limiter;
        }
        const inRange = res.statusCode >= 200 && res.statusCode <= 599;
        const response = new Response(empty ? null : Readable.toWeb(body), { status: inRange ? res.statusCode : 599, headers });
        resolve(inRange ? response : Object.defineProperty(response, "status", { value: res.statusCode }));
      } catch (err) {
        res.destroy();
        reject(err);
      }
    });
    req.on("error", reject);
    req.end();
  });
}

function sameSite(from, to) {
  if (to.protocol !== "https:" && !(to.protocol === "http:" && from.protocol === "http:")) return false;
  const bare = (h) => h.toLowerCase().replace(/^www\./, "");
  return bare(from.hostname) === bare(to.hostname) && (to.port === from.port || to.protocol !== from.protocol);
}

function failure(err, timeoutMs, signal) {
  if (err?.name === "TimeoutError" || err?.name === "AbortError" || signal?.aborted) return "no complete response within " + timeoutMs + " ms";
  const code = err?.cause?.code || err?.code;
  return "request failed" + (code ? " (" + code + ")" : "");
}

async function readCapped(response, maxBytes) {
  if (!response.body) return { text: await response.text(), truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0, truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { chunks.push(value.subarray(0, value.byteLength - (size - maxBytes))); truncated = true; await reader.cancel(); break; }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

export async function fetchPage(url, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  headers = {},
  accept,
  minTextChars = 200,
  allowInternal = false,
  allowCrossSite = false,
  maxRedirects = MAX_REDIRECTS,
  lookup = dnsLookup,
  fetchImpl,
} = {}) {
  let parsed;
  try { parsed = new URL(url); } catch { return { ok: false, blocked: false, url, error: "not a valid URL" }; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, blocked: false, url, error: "only http and https URLs can be fetched" };
  const byteCap = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : DEFAULT_MAX_BYTES;
  const redirectCap = Number.isInteger(maxRedirects) && maxRedirects >= 0 ? maxRedirects : MAX_REDIRECTS;
  const signal = AbortSignal.timeout(timeoutMs);
  let hopHeaders;
  try {
    const normalized = new Headers({ "user-agent": USER_AGENT, accept: DEFAULT_ACCEPT });
    if (headers && typeof headers === "object") {
      for (const [k, v] of new Headers(headers).entries()) normalized.set(k, v);
    }
    if (accept !== undefined && accept !== null && accept !== "") {
      normalized.set("accept", String(accept));
    }
    hopHeaders = Object.fromEntries(normalized.entries());
  } catch {
    return { ok: false, blocked: false, url, error: "invalid request header" };
  }
  let current = parsed, response;
  for (let hop = 0; ; hop++) {
    const target = await checkTarget(current, lookup, signal, { allowInternal });
    if (target.error) return { ok: false, blocked: false, url: current.href, error: target.error };
    if (!target.addresses) return { ok: false, blocked: true, url: current.href, reason: "internal-address", detail: current.hostname + " points to a " + target.kind + " address (" + target.address + ") inside your own machine or network, so it was not fetched; pass allowInternal: true if you mean to read it" };
    try {
      response = await (fetchImpl || pinnedFetch(target.addresses))(current.href, { redirect: "manual", signal, headers: { ...hopHeaders } });
    } catch (err) {
      return { ok: false, blocked: false, url: current.href, error: failure(err, timeoutMs, signal) };
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    try { await response.body?.cancel(); } catch {}
    const location = response.headers.get("location");
    let next = null;
    if (location) {
      try { next = new URL(location, current); } catch { next = null; }
    }
    if (!next) return { ok: false, blocked: false, url: current.href, status: response.status, redirectTo: null, error: "the page moves to another site; fetch that address yourself if you trust it" };
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      return { ok: false, blocked: false, url: current.href, status: response.status, redirectTo: next.href, error: allowCrossSite ? "redirect uses an unsupported protocol" : "the page moves to another site; fetch that address yourself if you trust it" };
    }
    if (allowCrossSite) {
      if (current.protocol === "https:" && next.protocol === "http:") {
        return { ok: false, blocked: false, url: current.href, status: response.status, redirectTo: next.href, error: "refusing redirect from https to http" };
      }
    } else if (!sameSite(current, next)) {
      return { ok: false, blocked: false, url: current.href, status: response.status, redirectTo: next.href, error: "the page moves to another site; fetch that address yourself if you trust it" };
    }
    if (hop >= redirectCap) return { ok: false, blocked: false, url: current.href, status: response.status, error: "more than " + redirectCap + " redirects" };
    if (next.origin !== current.origin) {
      for (const key of Object.keys(hopHeaders)) {
        if (SENSITIVE_REDIRECT_HEADER_RE.test(key)) delete hopHeaders[key];
      }
    }
    current = next;
  }
  const finalUrl = current.href;
  const contentType = response.headers.get("content-type") || "";
  let body, truncated;
  try {
    ({ text: body, truncated } = await readCapped(response, byteCap));
  } catch (err) {
    return { ok: false, blocked: false, url: finalUrl, status: response.status, error: failure(err, timeoutMs, signal) };
  }
  const block = detectBlock({ status: response.status, body, minTextChars });
  if (block) return { ok: false, blocked: true, url: finalUrl, status: response.status, reason: block.reason, detail: block.detail };
  if (!response.ok) return { ok: false, blocked: false, url: finalUrl, status: response.status, error: "HTTP " + response.status };
  const isHtml = /html/i.test(contentType) || /^\s*<(?:!doctype|html)/i.test(body);
  return { ok: true, url: finalUrl, status: response.status, contentType, truncated, body, text: isHtml ? htmlToText(body) : body };
}
