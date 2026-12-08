#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const URL_RE = /https?:\/\/(?:\[[0-9a-fA-F:]+\]|[^\s<>\[\]"'\x60|])+/g;
const SLACK_LINK_RE = /<(https?:\/\/[^|>\s]+)\|[^>\n]+>/g;
const PRIVATE_HOST = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[?::1?\]?$|\[?::ffff:|\[?f[cd][0-9a-f]{2}:|\[?fe80:)|\.(?:local|internal|lan|corp)$/i;
const RESERVED_HOSTS = /^(?:(?:[a-z0-9-]+\.)*example\.(?:com|org|net)|localhost|127\.(?:\d{1,3}\.){2}\d{1,3}|0\.0\.0\.0|(?:[a-z0-9-]+\.)+(?:test|invalid|example|localhost))$/i;
const PLACEHOLDER_PATH = /(?:^|\/)(?:(?:todo|tbd|placeholder)(?:[-_](?:find|add|link|url|here))+|xxx+|placeholder|insert[-_]?link|link[-_]?here)(?:$|\/)/i;
const SOCIAL = /^(?:x\.com|twitter\.com|instagram\.com|threads\.net|tiktok\.com|bsky\.app|linkedin\.com|facebook\.com|mastodon\.social|medium\.com|reddit\.com)$/i;
const SHORTENERS = /^(?:bit\.ly|tinyurl\.com|t\.co|ow\.ly|buff\.ly|goo\.gl|is\.gd|lnkd\.in|amzn\.to|rb\.gy|cutt\.ly|shorturl\.at|dub\.sh)$/i;
const PLACEHOLDER_ONLY = /^(?:todo|tbd|xxx+|placeholder|link|url|#)?$/i;
const MENTIONS = /\b(?:post|tweet|thread|article|story|clip|video|episode|filing|report|paper|study|announcement|press release)\b/i;
const SECRET_PARAM = /^(?:(?:access|id|refresh|auth|share|session|csrf|oauth|client|api|user|app|private|public|signing|verify|reset|magic)[_-]?)?(?:token|apikey|key|secret|sig|signature|password|passwd|pwd|auth|auth[_-]?code|otp|jwt|bearer|sid|sess|session|session[_-]?id|phpsessid|jsessionid|credential|x-amz-[a-z0-9-]+|x-goog-[a-z0-9-]+|code)$/i;
const TRACKING_PARAM = /^(?:utm_[a-z0-9_]+|fbclid|gclid|ref|ref_src|mc_cid|mc_eid|si|s|source|feature)$/i;
const ACTION_URL = /(?:^|[/?&#_-])(?:unsubscribe|opt-?out|confirm|verify|activate|revoke|delete-account|magic-?login)(?:$|[/?&#=_-])/i;
const LOCAL_EXT = /\.(?:md|markdown|txt|pdf|html?|png|jpe?g|webp|gif|svg|csv|tsv|json|jsonl|ya?ml|docx?|xlsx?|pptx?)(?:[?#].*)?$/i;

export function trimUrl(raw) {
  let url = raw.replace(/[.,;:!?]+$/, "");
  while (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) url = url.slice(0, -1).replace(/[.,;:!?]+$/, "");
  return url;
}

function findSecretKeyInRaw(sub) {
  const re = /(?:^|[?&#;])([^=?&#;\s]+)=/g;
  let m;
  while ((m = re.exec(sub))) {
    let key = m[1];
    try { key = decodeURIComponent(key); } catch {}
    if (SECRET_PARAM.test(key.trim())) return key.trim();
  }
  return null;
}

function hasSecretKeyInRaw(sub) {
  return Boolean(findSecretKeyInRaw(sub));
}

export function redactRawUrl(raw, { forceDiscardQuery = false } = {}) {
  let s = String(raw || "").replace(/(\/\/)[^\s/?#]*@/g, "$1REDACTED@");
  const qIdx = s.indexOf("?");
  const hIdx = s.indexOf("#");
  const cut = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : Math.max(qIdx, hIdx);
  if (cut >= 0) {
    if (forceDiscardQuery) return s.slice(0, cut) + " (query redacted)";
    let parsed = null;
    try { parsed = new URL(raw); } catch {}
    if (!parsed || hasSecretKeyInRaw(s.slice(cut))) {
      s = s.slice(0, cut) + " (query redacted)";
    }
  }
  return s;
}

function stripCode(text) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  let fence = null;
  return lines.map((line) => {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (m) {
      if (!fence) fence = { ch: m[1][0], len: m[1].length };
      else if (m[1][0] === fence.ch && m[1].length >= fence.len && /^\s{0,3}(?:`{3,}|~{3,})\s*$/.test(line)) fence = null;
      return "";
    }
    if (fence) return "";
    // Mask inline code spans with spaces to preserve line count
    return line.replace(/(`+)([^\`]|\`(?!\1))+?\1/g, (span) => " ".repeat(span.length));
  }).join("\n");
}

function isLocalTarget(dest) {
  if (!dest || PLACEHOLDER_ONLY.test(dest) || PLACEHOLDER_PATH.test(dest)) return false;
  if (dest.startsWith("//")) return false; // Protocol-relative web URL, never local!
  if (/^www\./i.test(dest)) return false; // Scheme-less web host, never local!
  if (/^(?:#|\/|\.{1,2}\/|mailto:|tel:)/i.test(dest)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(dest)) return false;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|ai|co|gov|edu|dev|app|ly|me|tv|uk|de|fr|jp)(?:\/|$|\?|#)/i.test(dest)) return false;
  return dest.includes("/") || LOCAL_EXT.test(dest);
}

function hasPrecedingOpenBracket(line, closeIdx) {
  let depth = 0;
  for (let p = closeIdx - 1; p >= 0; p--) {
    if (p > 0 && line[p - 1] === "\\") { p--; continue; }
    if (line[p] === "]") depth++;
    else if (line[p] === "[") {
      if (depth === 0) {
        // Reject code indexing like handlers[0](payload): bracket precedes identifier/word char directly
        if (p > 0 && /[A-Za-z0-9_$]/.test(line[p - 1])) return false;
        return true;
      }
      depth--;
    }
  }
  return false;
}

function scanMarkdownDestinations(text) {
  const dests = [];
  const lines = text.split("\n");
  const strippedLines = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const lineNo = lineIdx + 1;
    const spans = [];
    let i = 0;
    while (i < line.length) {
      if (line[i] === "]" && line[i + 1] === "(" && hasPrecedingOpenBracket(line, i)) {
        let k = i + 2;
        while (k < line.length && (line[k] === " " || line[k] === "\t")) k++;
        let dest = "";
        let end = -1;
        if (line[k] === "<") {
          const closeAngle = line.indexOf(">", k + 1);
          if (closeAngle > k) {
            dest = line.slice(k + 1, closeAngle).trim();
            let m = closeAngle + 1;
            while (m < line.length && line[m] !== ")") m++;
            if (line[m] === ")") end = m + 1;
          }
        } else {
          let depth = 0;
          let m = k;
          while (m < line.length) {
            const ch = line[m];
            if (ch === "\\" && m + 1 < line.length) { m += 2; continue; }
            if (ch === "(") { depth++; m++; continue; }
            if (ch === ")") {
              if (depth === 0) { end = m + 1; break; }
              depth--;
              m++;
              continue;
            }
            if ((ch === " " || ch === "\t") && depth === 0) {
              dest = line.slice(k, m);
              let t = m;
              while (t < line.length && line[t] !== ")") t++;
              if (line[t] === ")") end = t + 1;
              break;
            }
            m++;
          }
          if (!dest && end > 0) dest = line.slice(k, end - 1);
        }
        if (end > 0) {
          dests.push({ dest: dest.trim(), line: lineNo });
          spans.push([i, end]);
          i = end;
          continue;
        }
      }
      i++;
    }
    let stripped = "";
    let pos = 0;
    for (const [start, end] of spans) {
      stripped += line.slice(pos, start) + " ";
      pos = end;
    }
    stripped += line.slice(pos);
    strippedLines.push(stripped);
  }
  return { dests, strippedLines };
}

export function extractLinks(text) {
  const cleaned = stripCode(text);
  const foundMap = new Map();
  const markdownTargets = [];
  const rawCodeCreds = [];
  // Scan raw text (including fenced/inline code) for credential-bearing URLs so credentials inside code never slip past gate()
  const rawLines = String(text).replace(/\r\n?/g, "\n").split("\n");
  const ANY_CRED_URL = /(?:https?:)?\/\/[^\s<>"'\x60|]+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"'\x60|]*)?/gi;
  rawLines.forEach((line, idx) => {
    for (const m of line.matchAll(ANY_CRED_URL)) {
      const cand = trimUrl(m[0]);
      const norm = cand.startsWith("//") ? "https:" + cand : (/^www\./i.test(cand) ? "https://" + cand : cand);
      if (/\/\/[^\s/?#]*@/i.test(norm) || findSecretKeyInRaw(norm)) {
        rawCodeCreds.push({ url: norm, line: idx + 1 });
      }
    }
  });
  const { dests, strippedLines } = scanMarkdownDestinations(cleaned);
  for (const { dest, line } of dests) {
    if (/^https?:\/\//i.test(dest)) {
      if (!foundMap.has(dest)) foundMap.set(dest, line);
    } else if (dest.startsWith("//") && dest.length > 2) {
      const normalized = "https:" + dest;
      if (!foundMap.has(normalized)) foundMap.set(normalized, line);
    } else if (/^www\./i.test(dest)) {
      markdownTargets.push({ target: dest, line });
    } else if (!isLocalTarget(dest)) {
      markdownTargets.push({ target: dest, line });
    }
  }
  strippedLines.forEach((line, idx) => {
    const lineNo = idx + 1;
    // Reference definitions: [id]: <dest> or [id]: dest
    const refDef = /^\s{0,3}\[([^\]^][^\]]*)\]:\s*(?:<([^>]+)>|(\S+))/.exec(line);
    if (refDef) {
      const dest = (refDef[2] ?? refDef[3] ?? "").trim();
      if (/^https?:\/\//i.test(dest)) {
        const u = trimUrl(dest);
        if (!foundMap.has(u)) foundMap.set(u, lineNo);
      } else if (dest.startsWith("//") && dest.length > 2) {
        const u = trimUrl("https:" + dest);
        if (!foundMap.has(u)) foundMap.set(u, lineNo);
      } else if (/^www\./i.test(dest)) {
        markdownTargets.push({ target: trimUrl(dest), line: lineNo });
      } else if (!isLocalTarget(dest)) {
        markdownTargets.push({ target: dest, line: lineNo });
      }
      return;
    }
    const withoutSlack = line.replace(SLACK_LINK_RE, (_, url) => {
      const u = trimUrl(url);
      if (!foundMap.has(u)) foundMap.set(u, lineNo);
      return " ";
    });
    for (const m of withoutSlack.matchAll(URL_RE)) {
      const u = trimUrl(m[0]);
      if (!foundMap.has(u)) foundMap.set(u, lineNo);
    }
    const withoutUrls = withoutSlack.replace(URL_RE, " ");
    for (const m of withoutUrls.matchAll(/(?:^|[\s(>])(www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>)\]"']*)?)/gi)) {
      const u = trimUrl(m[1]);
      if (u) markdownTargets.push({ target: u, line: lineNo });
    }
  });
  for (const c of rawCodeCreds) {
    if (!foundMap.has(c.url)) foundMap.set(c.url, c.line);
  }
  return {
    urls: [...foundMap.keys()],
    urlEntries: [...foundMap.entries()].map(([url, line]) => ({ url, line })),
    markdownTargets,
  };
}

function normalizeHost(h) {
  return String(h || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\.|^m\./, "");
}

function normalizeHandle(h) {
  return String(h || "").trim().replace(/^@/, "").toLowerCase();
}

export function classify(raw, { allowProfiles = [], allowHomes = [], allowUrls = [] } = {}) {
  const url = raw.replace(/[.,;:!?]+$/, "");
  let u;
  try { u = new URL(url); } catch { return { url: redactRawUrl(url, { forceDiscardQuery: true }), status: "broken", why: "not a valid URL" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { url: redactRawUrl(url, { forceDiscardQuery: true }), status: "broken", why: "not an http/https URL" };
  const host = u.hostname.toLowerCase().replace(/^www\.|^m\./, "");
  const segs = u.pathname.split("/").filter(Boolean);
  // Security checks ALWAYS run before --allow-url: credentials and private/reserved hosts are never overridable
  if (u.username || u.password) return { url: u.origin + "/…", status: "broken", why: "the link carries a login; never publish credentials" };
  const secretHit = findSecretKeyInRaw((u.search || "") + (u.hash || ""));
  if (secretHit) return { url: u.origin + u.pathname + " (query redacted)", status: "broken", why: "the link carries a secret or token parameter (" + secretHit + "); never publish credentials" };
  if (RESERVED_HOSTS.test(host) || PRIVATE_HOST.test(u.hostname)) return { url, status: "broken", why: "a placeholder or local address, not a real page" };
  if (allowUrls.some((a) => a.trim() === url)) return { url, status: "ok" };
  if (PLACEHOLDER_PATH.test(u.pathname + u.search)) return { url, status: "broken", why: "the address contains a placeholder word" };
  if (SHORTENERS.test(host)) return { url, status: "indirect", why: "a link shortener hides where it goes; use the final address" };
  if ((/^google\.[a-z.]+$/.test(host) && segs[0] === "search") || (/^(?:bing\.com|duckduckgo\.com)$/.test(host) && (segs[0] === "search" || u.searchParams.has("q")))) {
    return { url, status: "indirect", why: "a search results page, not the source; link the result itself" };
  }
  const hasHashRoute = u.hash.length > 2 && u.hash.includes("/");
  const substantiveParams = [...u.searchParams.keys()].filter((k) => !TRACKING_PARAM.test(k));
  if (segs.length === 0 && substantiveParams.length === 0 && !hasHashRoute) {
    if (!allowHomes.some((h) => normalizeHost(h) === host)) {
      return { url, status: "indirect", why: "a homepage, not the page you mean; add the full path" };
    }
    return { url, status: "ok" };
  }
  if (host === "youtube.com" && segs[0] === "results") return { url, status: "indirect", why: "a search results page, not the video; link the video itself" };
  if (host === "youtube.com" && (segs[0]?.startsWith("@") || ["channel", "c", "user"].includes(segs[0]))) return { url, status: "indirect", why: "a channel, not the video; link youtube.com/watch?v=..." };
  const normProfiles = allowProfiles.map(normalizeHandle);
  if (SOCIAL.test(host)) {
    if (segs[0] === "search" || segs[0] === "explore" || segs[0] === "hashtag") {
      return { url, status: "indirect", why: "a search or explore page, not the post; link the specific post" };
    }
    if (host === "bsky.app") {
      if (segs[0] === "profile" && segs.length === 2) {
        const handle = normalizeHandle(segs[1]);
        if (!normProfiles.includes(handle)) return { url, status: "indirect", why: "a profile, not the post; link the specific post" };
        return { url, status: "ok" };
      }
      if (segs[0] === "profile" && segs.length >= 4 && segs[2] === "post") return { url, status: "ok" };
    }
    if (host === "medium.com") {
      if (segs.length === 1 && segs[0].startsWith("@")) {
        if (!normProfiles.includes(normalizeHandle(segs[0]))) return { url, status: "indirect", why: "a profile, not the post; link the specific post" };
        return { url, status: "ok" };
      }
      return { url, status: "ok" };
    }
    if (host === "reddit.com") {
      if ((segs[0] === "user" || segs[0] === "u") && segs.length === 2) {
        if (!normProfiles.includes(normalizeHandle(segs[1]))) return { url, status: "indirect", why: "a profile, not the post; link the specific post" };
        return { url, status: "ok" };
      }
      return { url, status: "ok" };
    }
    if (host === "linkedin.com") {
      if ((segs[0] === "in" || segs[0] === "company") && segs.length === 2) {
        if (!normProfiles.includes(normalizeHandle(segs[1]))) return { url, status: "indirect", why: "a profile, not the post; link the specific post" };
        return { url, status: "ok" };
      }
      return { url, status: "ok" };
    }
    const handle = normalizeHandle(segs[0]);
    const isProfile = segs.length === 1 || (segs.length === 2 && ["with_replies", "media", "likes", "posts"].includes(segs[1]));
    if (handle && isProfile && !normProfiles.includes(handle)) {
      return { url, status: "indirect", why: "a profile, not the post; link the specific post" };
    }
  }
  return { url, status: "ok" };
}

export function missingLinks(text) {
  const lines = stripCode(text).split("\n");
  const footnoteDefs = new Set();
  const refDefs = new Set();
  for (const line of lines) {
    const fn = /^\s{0,3}\[\^([^\]]+)\]:\s*(.*)$/.exec(line);
    if (fn && /https?:\/\//i.test(fn[2])) footnoteDefs.add(fn[1]);
    const rf = /^\s{0,3}\[([^\]^][^\]]*)\]:\s*<?https?:\/\//i.exec(line);
    if (rf) refDefs.add(rf[1].toLowerCase());
  }
  const scrubWarningText = (s) => {
    let out = String(s);
    out = out.replace(/(?:[a-z][a-z0-9+.-]*:\/\/|(?<![a-z0-9:])\/\/|\bwww\.)[^\s<>\[\]"'`)|]+/gi, (tok) => redactRawUrl(tok, { forceDiscardQuery: true }));
    out = out.replace(/\b[^\s:/?#]+:[^\s/@?#]+@[^\s<>\[\]"'`)|]+/g, "REDACTED@host");
    out = out.replace(/([?&#;])([^=?&#;\s]+)=([^&#;\s]*)/g, (m, sep, key) => {
      let decoded = key;
      try { decoded = decodeURIComponent(key); } catch {}
      return SECRET_PARAM.test(decoded.trim()) ? sep + key + "=REDACTED" : m;
    });
    return out;
  };
  return lines.map((line, i) => ({ line: i + 1, text: line.trim() }))
    .filter((l) => {
      if (!/^(?:[-*•]|\d+\.)\s/.test(l.text)) return false;
      if (!MENTIONS.test(l.text)) return false;
      if (/https?:\/\//i.test(l.text)) return false;
      if (/\[[^\]]+\]\(\s*[^)]+\)/.test(l.text)) return false;
      for (const m of l.text.matchAll(/\[\^([^\]]+)\]/g)) if (footnoteDefs.has(m[1])) return false;
      for (const m of l.text.matchAll(/\[[^\]]+\]\[([^\]]+)\]/g)) if (refDefs.has(m[1].toLowerCase())) return false;
      return true;
    })
    .map((l) => ({ line: l.line, text: scrubWarningText(l.text), status: "missing", why: "mentions a source but has no link" }));
}

function sameSiteHost(a, b) {
  if (a.protocol === "https:" && b.protocol === "http:") return false;
  const na = a.hostname.toLowerCase().replace(/^www\./, "");
  const nb = b.hostname.toLowerCase().replace(/^www\./, "");
  return na === nb || na.endsWith("." + nb) || nb.endsWith("." + na);
}

async function guardedLiveCheck(startUrl, { allowProfiles, allowHomes, allowUrls, fetchImpl, lookup }) {
  let checkTarget, detectBlock, pinnedFetch;
  try {
    ({ checkTarget, detectBlock, pinnedFetch } = await import("../../../lib/fetch-page.mjs"));
  } catch {
    return { kind: "unconfirmed", why: "live reachability checks require a full gskills checkout (../../../lib/fetch-page.mjs unavailable); offline checks still ran" };
  }
  const MAX_HOPS = 5;
  let current = new URL(startUrl);
  const signal = AbortSignal.timeout(15000);
  for (let hop = 0; ; hop++) {
    const target = await checkTarget(current, lookup, signal, { allowInternal: false });
    if (target.error) return { kind: "unconfirmed", why: target.error };
    if (!target.addresses) return { kind: "unconfirmed", why: current.hostname + " points to a " + target.kind + " address inside your network" };
    let resp;
    try {
      const fn = fetchImpl || pinnedFetch(target.addresses);
      resp = await fn(current.href, { redirect: "manual", signal, headers: { "user-agent": "gskills-report-quality-gate/1.0" } });
    } catch (err) {
      return { kind: "unconfirmed", why: String(err?.message || err || "request failed") };
    }
    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      try { await resp.body?.cancel(); } catch {}
      const loc = resp.headers?.get?.("location");
      let next = null;
      try { next = loc ? new URL(loc, current) : null; } catch {}
      if (!next) return { kind: "unconfirmed", why: "redirect without valid Location header" };
      // Check action link & credential/classification policy BEFORE following the redirect!
      if (ACTION_URL.test(next.href)) {
        return { kind: "unconfirmed", why: "skipped redirect hop: looks like a one-click action link (" + redactRawUrl(next.href) + ")" };
      }
      const nextClass = classify(next.href, { allowProfiles, allowHomes, allowUrls });
      if (nextClass.status !== "ok") {
        return { kind: "blocking", status: nextClass.status, why: "redirects to " + nextClass.url + ": " + nextClass.why };
      }
      if (!sameSiteHost(current, next)) {
        return { kind: "unconfirmed", why: "redirects to another site: " + redactRawUrl(next.href) };
      }
      if (hop >= MAX_HOPS) return { kind: "unconfirmed", why: "more than " + MAX_HOPS + " redirects" };
      current = next;
      continue;
    }
    if (resp.status === 404 || resp.status === 410) {
      try { await resp.body?.cancel(); } catch {}
      return { kind: "dead", status: resp.status, why: "the page answers HTTP " + resp.status };
    }
    let body = "";
    const MAX_BODY_BYTES = 65536;
    try {
      if (resp.body && typeof resp.body.getReader === "function") {
        const reader = resp.body.getReader();
        const chunks = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            const remaining = MAX_BODY_BYTES - total;
            if (value.byteLength >= remaining) {
              chunks.push(value.subarray(0, remaining));
              total = MAX_BODY_BYTES;
              try { await reader.cancel(); } catch {}
              break;
            }
            chunks.push(value);
            total += value.byteLength;
          }
        } finally {
          try { reader.releaseLock(); } catch {}
        }
        body = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
      } else {
        body = (await resp.text()).slice(0, MAX_BODY_BYTES);
      }
    } catch (err) {
      return { kind: "unconfirmed", why: signal.aborted || err?.name === "TimeoutError" || err?.name === "AbortError" ? "timed out reading response body" : "could not read response body: " + String(err?.message || err) };
    }
    const block = detectBlock({ status: resp.status, body });
    if (block && block.reason !== "no-readable-text") return { kind: "unconfirmed", why: block.detail };
    if (!resp.ok) return { kind: "unconfirmed", why: "HTTP " + resp.status };
    return { kind: "ok", url: current.href };
  }
}

export async function gate(text, { allowProfiles = [], allowHomes = [], allowUrls = [], live = false, fetchImpl, lookup } = {}) {
  const { urlEntries, markdownTargets } = extractLinks(text);
  const links = urlEntries.map(({ url, line }) => ({ line, ...classify(url, { allowProfiles, allowHomes, allowUrls }) }));
  for (const { target, line } of markdownTargets) {
    const why = /^www\./i.test(target) ? "missing https:// scheme on web address" : "a link whose destination is not an address";
    links.push({ line, url: redactRawUrl(target, { forceDiscardQuery: true }), status: "broken", why });
  }
  const unconfirmed = [];
  if (live) {
    for (const l of links.filter((x) => x.status === "ok")) {
      if (ACTION_URL.test(l.url)) {
        unconfirmed.push({ line: l.line, url: redactRawUrl(l.url), why: "skipped live fetch: looks like a one-click action link" });
        continue;
      }
      const r = await guardedLiveCheck(l.url, { allowProfiles, allowHomes, allowUrls, fetchImpl, lookup });
      if (r.kind === "dead") {
        Object.assign(l, { status: "dead", why: r.why });
      } else if (r.kind === "blocking") {
        Object.assign(l, { status: r.status, why: r.why });
      } else if (r.kind === "unconfirmed") {
        unconfirmed.push({ line: l.line, url: redactRawUrl(l.url), why: r.why });
      }
    }
  }
  const warnings = missingLinks(text);
  const blocking = links.filter((l) => l.status !== "ok");
  return { pass: blocking.length === 0, checked: links.length, blocking, unconfirmed, warnings };
}

export function parseCliArgs(argv) {
  const allowProfiles = [];
  const allowHomes = [];
  const allowUrls = [];
  let live = false;
  let file = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return { help: true };
    if (a === "--live") { live = true; continue; }
    if (a === "--allow-profile") {
      if (i + 1 >= argv.length || !argv[i + 1].trim() || argv[i + 1].startsWith("--")) return { error: "missing handle after --allow-profile" };
      allowProfiles.push(normalizeHandle(argv[++i]));
      continue;
    }
    if (a === "--allow-home") {
      if (i + 1 >= argv.length || !argv[i + 1].trim() || argv[i + 1].startsWith("--")) return { error: "missing host after --allow-home" };
      allowHomes.push(argv[++i]);
      continue;
    }
    if (a === "--allow-url") {
      if (i + 1 >= argv.length || !argv[i + 1].trim() || argv[i + 1].startsWith("--")) return { error: "missing URL after --allow-url" };
      allowUrls.push(argv[++i]);
      continue;
    }
    if (a.startsWith("-") && a !== "-") return { error: "unknown option: " + a };
    if (file !== null) return { error: "unexpected extra argument: " + a };
    file = a;
  }
  if (!file) return { error: "missing report file" };
  return { file, live, allowProfiles, allowHomes, allowUrls };
}

const USAGE = "usage: check-links.mjs <file | -> [--live] [--allow-profile <handle>] [--allow-home <host>] [--allow-url <url>]";

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help || parsed.error) {
    console.error(parsed.error ? parsed.error + "\n" + USAGE : USAGE);
    process.exit(2);
  }
  const text = parsed.file === "-" ? readFileSync(0, "utf8") : readFileSync(parsed.file, "utf8");
  const r = await gate(text, { allowProfiles: parsed.allowProfiles, allowHomes: parsed.allowHomes, allowUrls: parsed.allowUrls, live: parsed.live });
  console.log(JSON.stringify(r, null, 2));
  if (!r.pass) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(2); });
}
