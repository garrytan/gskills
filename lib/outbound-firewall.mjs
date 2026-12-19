// Thin offline outbound firewall composing shipped privacy-check.mjs and URL/SSRF hygiene
// hoisted from tools/research/hygiene.mjs plus 5 grammar-free deterministic propose checks.
import fs from 'node:fs';
import path from 'node:path';
import { checkBytes, RULES as PRIVACY_RULES } from './privacy-check.mjs';

export const MAX_URL_DECODE_PASSES = 8;
export const CAPABILITY_TOKEN_MIN_LEN = 24;
export const CAPABILITY_TOKEN_MIN_ENTROPY = 3.8;
export const PROPOSAL_DIGEST_MARKER_RE = /<!--\s*gskills-proposal-digest\s*:/i;
const SIGNED_PARAM = /^(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig|token|(?:access|id|refresh|session|auth)[_-]?token|auth|api[_-]?key|apikey|key|password|passwd|pwd|jwt|session|secret|client[_-]?secret)$/i;
const SCHEME_RE = /(?:https?|wss?):\/\//gi, EMBEDDED_URL_RE = /(?:https?|wss?):\/\/[^\s<>"'\x60]+/gi;
const isBenignSecretVal = (v) => /^(?:<|\$\{|\$[A-Z_]|x{6,}|0{8,}|example|placeholder|changeme|dummy|your[_-]|replace[_-]|insert[_-]|test[_-]|fake[_-]|mock[_-]|sample[_-]|redact|https?:\/\/|wss?:\/\/|process\.env\.|os\.environ|env\.|Deno\.env|Bun\.env|import\.meta\.env|secrets\.|vault:|kms:|arn:)/i.test(v) || /^[A-Za-z_$][\w.]*\(/.test(v) || /^[a-z]+(?:[_-][a-z]+)+$/.test(v) || [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(v)).length < 2;
const OUTBOUND_RULES = [
  ...PRIVACY_RULES,
  { kind: 'private-ip', label: 'a private or tailnet IPv4 address', re: /(?<![\d.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?![\d.])/g, ok: () => false },
  { kind: 'sealed-data', label: 'a sealed holdout or custody marker', re: /\b(?:SEALED_CUSTODY|SEALED_HOLDOUT|BEGIN_SEALED_EVAL|sealed\.manifest\.json)\b/g, ok: () => false },
  { kind: 'url-credentials', label: 'a URL with embedded credentials', re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/([^/\s"'\x60<>@:]*:[^/\s"'\x60<>@]+)@/gi, ok: (_m, _l, _i, g1) => /^[^:]*:(?:<[^>]+>|\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*|placeholder|example|changeme|xxx+)$/i.test(g1) },
  { kind: 'secret', label: 'a bearer or API authorization token', re: /\b(?:(?:Proxy-)?Authorization["'\x60]?\]?\s*[:=]\s*["'\x60]?(?:Bearer|Token|ApiKey)|Bearer)\s+([A-Za-z0-9._~+\/=-]{12,})/gi, ok: (m, _l, _i, g1) => (/^Bearer\b/i.test(m) && g1.length < 20) || /^(?:x{8,}|0{8,}|example|placeholder|your[_-])/i.test(g1) || (!/^Bearer\b/i.test(m) && /^[a-z]+(?:[_-][a-z]+)+$/.test(g1)) },
  { kind: 'secret', label: 'a basic authorization header', re: /\b(?:Proxy-)?Authorization["'\x60]?\]?\s*[:=]\s*["'\x60]?Basic\s+([A-Za-z0-9+\/_-]{8,}={0,2})/gi, ok: (_m, _l, _i, g1) => { const d = Buffer.from(g1.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1').replace(/\r?\n$/, ''); return !/^(?:[^:]+:[\s\S]*|:[\s\S]+)$/.test(d) || /^(?:(?:user(?:name)?|example|placeholder|your[_-][a-z0-9_-]*):(?:pass(?:word)?|secret|token|example|placeholder|your[_-][a-z0-9_-]*|xxx*)?)$/i.test(d); } },
  { kind: 'secret', label: 'a session cookie header', re: /\b(?:Set-)?Cookie["'\x60]?\]?\s*[:=]\s*(?:"([^\r\n"]+)"|'([^\r\n']+)'|\x60([^\r\n\x60]+)\x60|((?:(?!\b(?:Set-)?Cookie["'\x60]?\]?\s*(?::|=\s*(?:"[\s]*[A-Za-z0-9_.$-]+=[^"\r\n=]|'[\s]*[A-Za-z0-9_.$-]+=[^'\r\n=]|\x60[\s]*[A-Za-z0-9_.$-]+=[^\x60\r\n=])))(?:[^"'\x60=\r\n]|=(?:"[^"\r\n]*"|'[^'\r\n]*')?))+))/gi, ok: (_m, _l, _i, raw) => !String(raw ?? '').split(/;|,(?=\s*[A-Za-z0-9_.$-]+=)/).some((p) => { const eq = p.indexOf('='); if (eq <= 0) return false; const k = p.slice(0, eq).trim(), v = p.slice(eq + 1).trim().replace(/^["']|["']$/g, '').split(/[\s"'\x60]/)[0]; return /^[A-Za-z0-9_.$-]+$/.test(k) && !/^(?:path|domain|expires|max-age|samesite|priority|partitioned|httponly|secure)$/i.test(k) && v.length >= 12 && !isBenignSecretVal(v); }) },
  { kind: 'secret', label: 'a live payment or cloud key', re: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/g, ok: (m) => /x{8,}|0{10,}|example/i.test(m) },
  { kind: 'secret', label: 'an unquoted secret assignment', re: /(?:^|[^\w-])(?:[A-Za-z0-9_-]*(?:(?:API|ACCESS|AUTH|SECRET|SESSION|STRIPE|OPENAI|ANTHROPIC|ENCRYPTION|MASTER|SIGNING|WEBHOOK|CLIENT|PRIVATE|DB)[_-]?(?:KEY|SECRET|PASS(?:WORD)?)(?:[_-]?ID)?|SECRET|TOKEN|PASSWORD|PASSWD))["'\x60]?\]?\s*[:=]\s*(?:"([^\s"]{12,})"|'([^\s']{12,})'|\x60([^\s\x60]{12,})\x60|([^\s'"\x60#;,]{12,}))/gi, ok: (m, l, i, v) => isBenignSecretVal(v) || (v.startsWith('/') && /(?:\\[bBdDsSwW]|\(\?:)/.test(v) && /^\/(?![*/])[^\n#]*\/[dgimsuvy]*\s*[;,)]?\s*$/.test(l.slice(i + m.lastIndexOf(v)))) },
  { kind: 'private-host-url', label: 'a private tailnet or internal hostname', re: /(?<![a-z0-9.-])(?:[a-z0-9-]+\.)+(?:ts\.net|internal)(?![a-z0-9_-]|\.[a-z0-9_-])/gi, ok: () => false },
];
const SECRET_FILE_RE = /^(?:\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|(?:.*[_-])?credentials(?:\..+)?|\.(?:netrc|npmrc|pypirc))$/i;

// ---------- URL/SSRF hygiene hoisted from tools/research/hygiene.mjs ----------
const isPrivateIpv4 = (a, b) => a === 127 || a === 10 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
function parseIpv6Hextets(host) {
  const halves = host.split('::'); if (halves.length > 2 || (halves.length === 2 && halves[0].includes('.'))) return null;
  const parseSide = (s) => {
    if (!s) return []; const parts = s.split(':'), out = [];
    for (let i = 0; i < parts.length; i += 1) {
      const p = parts[i];
      if (i === parts.length - 1 && p.includes('.')) { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(p); if (!m) return null; const o = m.slice(1).map(Number); if (o.some((n) => n > 255)) return null; out.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]); }
      else if (/^[0-9a-f]{1,4}$/.test(p)) out.push(parseInt(p, 16)); else return null;
    }
    return out;
  };
  const l = parseSide(halves[0]), r = halves.length === 2 ? parseSide(halves[1]) : []; if (!l || !r) return null;
  return halves.length === 1 ? (l.length === 8 ? l : null) : (8 - l.length - r.length >= 1 ? [...l, ...new Array(8 - l.length - r.length).fill(0), ...r] : null);
}
export function isPrivateHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0].replace(/\.+$/, '');
  if (!host || /^(?:localhost|0\.0\.0\.0)$|\.(?:localhost|local|internal|ts\.net)$/.test(host)) return true;
  if (host.includes(':')) {
    const g = parseIpv6Hextets(host); if (!g) return false;
    if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff80) === 0xfe80 || (g[0] & 0xff00) === 0xff00 || (g[0] === 0x64 && g[1] === 0xff9b && g[2] <= 1)) return true;
    const z4 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
    if (z4 && g[4] === 0 && g[5] === 0) return (g[6] === 0 && g[7] <= 1) || isPrivateIpv4((g[6] >> 8) & 0xff, g[6] & 0xff);
    if (z4 && ((g[4] === 0 && g[5] === 0xffff) || (g[4] === 0xffff && g[5] === 0))) return isPrivateIpv4((g[6] >> 8) & 0xff, g[6] & 0xff);
    return g[0] === 0x2002 && isPrivateIpv4((g[1] >> 8) & 0xff, g[1] & 0xff);
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host); return Boolean(m && isPrivateIpv4(Number(m[1]), Number(m[2])));
}
const decodeUrlOnce = (cur) => (!cur.includes('%') ? cur : (() => { try { return decodeURIComponent(cur); } catch { return cur.replace(/(?:%[0-9a-fA-F]{2})+/g, (r) => { try { return decodeURIComponent(r); } catch { return r.replace(/%[0-9a-fA-F]{2}/g, (b) => { const c = parseInt(b.slice(1), 16); return c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : b; }); } }); } })());
export function safeDecodeUrlComponent(value) { let cur = String(value ?? ''); for (let i = 0; i < MAX_URL_DECODE_PASSES; i += 1) { const next = decodeUrlOnce(cur); if (next === cur) break; cur = next; } return cur; }
const exceedsUrlDecodeLimit = (v) => { const d = safeDecodeUrlComponent(v); return d.includes('%') && decodeUrlOnce(d) !== d; };
function findCredentialFragmentParam(hash) {
  const raw = String(hash ?? '').replace(/^#/, ''); for (const variant of raw ? new Set([raw, safeDecodeUrlComponent(raw)]) : []) for (const pair of variant.split(/[?&;]/)) { const eq = pair.indexOf('='), rk = eq > 0 ? pair.slice(0, eq).trim().replace(/^[!/]+/, '') : '', dk = rk && safeDecodeUrlComponent(rk); if (rk && (SIGNED_PARAM.test(rk) || SIGNED_PARAM.test(dk))) return SIGNED_PARAM.test(rk) ? rk : dk; } return null;
}
export function checkParsedUrlSafety(parsed) {
  if (parsed.username || parsed.password) return { ok: false, kind: 'url-credentials', label: 'a URL with embedded credentials', reason: 'URLs with embedded credentials are refused' };
  if (exceedsUrlDecodeLimit(parsed.pathname) || exceedsUrlDecodeLimit(parsed.search) || exceedsUrlDecodeLimit(parsed.hash)) return { ok: false, kind: 'excessive-url-encoding', label: 'a URL with excessive nested percent-encoding', reason: `URLs with more than ${MAX_URL_DECODE_PASSES} nested percent-encoding layers are refused` };
  for (const qv of parsed.search ? new Set([parsed.search.slice(1), safeDecodeUrlComponent(parsed.search.slice(1))]) : []) for (const rawPair of qv.split(/[&;]/)) for (const [pi, pair] of rawPair.split('?').entries()) if (pair) { const eq = pair.indexOf('='); if (pi > 0 && eq <= 0) continue; const rk = (eq >= 0 ? pair.slice(0, eq) : pair).replace(/\+/g, ' ').trim(), dk = safeDecodeUrlComponent(rk).trim(); if (SIGNED_PARAM.test(rk) || SIGNED_PARAM.test(dk)) return { ok: false, kind: 'signed-url', label: 'a URL with signed or credential query parameters', reason: `signed or credential query parameter "${dk}" is refused` }; }
  const cf = findCredentialFragmentParam(parsed.hash); if (cf) return { ok: false, kind: 'signed-url', label: 'a URL with credential-bearing fragment parameters', reason: `credential-bearing fragment parameter "${cf}" is refused` };
  return isPrivateHostname(parsed.hostname) ? { ok: false, kind: 'private-host-url', label: 'a URL targeting a loopback, private-network, or local host', reason: 'loopback, private-network, and local hostnames are refused' } : { ok: true };
}
function collectDecodedUrlSlices(parsed) {
  const slices = new Set(), add = (v) => { if (typeof v === 'string' && v.length > 0) slices.add(v); }; add(parsed.hostname); add(safeDecodeUrlComponent(parsed.pathname));
  for (const p of [parsed.search, parsed.hash]) if (p) { const r = p.slice(1); add(safeDecodeUrlComponent(r)); add(safeDecodeUrlComponent(r.replace(/\+/g, ' '))); }
  for (const [k, v] of parsed.searchParams.entries()) { add(safeDecodeUrlComponent(k)); add(safeDecodeUrlComponent(v)); } return [...slices];
}
const scanTextAgainstRules = (line, lineNum, emit) => { for (const r of OUTBOUND_RULES) { r.re.lastIndex = 0; for (let m; (m = r.re.exec(line)); ) if (!r.ok(m[0], line, m.index, m.slice(1).find((g) => g !== undefined))) { emit(lineNum, r.kind, r.label); break; } } };
function trimUrlSuffix(raw) {
  let end = raw.length, op = 0, cp = 0, ob = 0, cb = 0, oc = 0, cc = 0;
  for (let i = 0; i < end; i += 1) { const c = raw[i]; if (c === '(') op += 1; else if (c === ')') cp += 1; else if (c === '[') ob += 1; else if (c === ']') cb += 1; else if (c === '{') oc += 1; else if (c === '}') cc += 1; }
  while (end > 0) { const c = raw[end - 1]; if (/[.,;:!?(\[{*_~|]/.test(c)) { if (c === '(') op -= 1; else if (c === '[') ob -= 1; else if (c === '{') oc -= 1; end -= 1; } else if (c === ')' && cp > op) { cp -= 1; end -= 1; } else if (c === ']' && cb > ob) { cb -= 1; end -= 1; } else if (c === '}' && cc > oc) { cc -= 1; end -= 1; } else break; }
  return raw.slice(0, end);
}
const tryParseUrl = (s) => { try { return new URL(s); } catch { const z = s.replace(/^((?:https?|wss?):\/\/(?:[^/?#@]*@)?\[[^\]%]+)%[^\]]*(\])/i, '$1$2'); if (z !== s) try { return new URL(z); } catch {} const p = z.replace(/^((?:https?|wss?):\/\/(?:[^/?#@]*@)?(?:\[[^\]]+\]|[^/?#:@]+)):[^/?#]+(?=[/?#]|$)/i, '$1'); if (p !== z) try { return new URL(p); } catch {} return null; } };
function parseUrlCandidates(raw) {
  const s = trimUrlSuffix(raw), out = [], body = s.indexOf('://') + 3, full = tryParseUrl(s); if (full) out.push(full);
  if (body >= 3) {
    const ae = s.slice(body).search(/[/?#]/), auth = ae >= 0 ? s.slice(body, body + ae) : s.slice(body), at = auth.lastIndexOf('@');
    const hostOff = body + (at >= 0 && !/[&,;()[\]*~\\|{}]/.test(auth.slice(0, at)) ? at + 1 : 0);
    const ipEnd = s[hostOff] === '[' ? s.indexOf(']', hostOff) : -1, from = ipEnd > hostOff && ipEnd < body + auth.length ? ipEnd + 1 : hostOff;
    const cut = s.slice(from, body + auth.length).search(/[&,;=()[\]*~\\|{}]/);
    if (cut >= 0) { const alt = tryParseUrl(trimUrlSuffix(s.slice(0, from + cut))); if (alt && (!full || alt.href !== full.href)) out.push(alt); }
  }
  return out;
}
function inspectParsedUrl(parsed, depth, seen, seenRaw, budget, lineNum, emit, opts) {
  const s = checkParsedUrlSafety(parsed); if (!s.ok) emit(lineNum, s.kind, s.label);
  if (opts.proposeMode && hasOpaqueCapabilityUrl(parsed)) emit(lineNum, 'capability-url', 'an opaque high-entropy capability URL');
  for (const slice of collectDecodedUrlSlices(parsed)) {
    scanTextAgainstRules(slice, lineNum, emit); if (opts.denylistLower?.length) matchDenylist(slice, lineNum, emit, opts.denylistLower);
    const nre = new RegExp(EMBEDDED_URL_RE.source, 'gi'); for (let nm; (nm = nre.exec(slice)); ) { if (seenRaw.has(nm[0])) continue; if (depth >= 4) { emit(lineNum, 'excessive-url-nesting', 'a URL token with excessive nested or chained URLs'); return; } visitUrlCandidate(nm[0], depth + 1, seen, seenRaw, budget, lineNum, emit, opts); }
  }
}
function visitUrlCandidate(raw, depth, seen, seenRaw, budget, lineNum, emit, opts, split = true) {
  if (seenRaw.has(raw)) return; if (seen.size >= 32 || budget.n >= 64) { emit(lineNum, 'excessive-url-nesting', 'a URL token with excessive nested or chained URLs'); return; } seenRaw.add(raw); budget.n += 1;
  for (const parsed of parseUrlCandidates(raw)) { if (seen.has(parsed.href)) continue; if (seen.size >= 32) { emit(lineNum, 'excessive-url-nesting', 'a URL token with excessive nested or chained URLs'); return; } seen.add(parsed.href); inspectParsedUrl(parsed, depth, seen, seenRaw, budget, lineNum, emit, opts); }
  if (split) { const bi = raw.indexOf('://'); if (bi >= 0) { const sre = new RegExp(SCHEME_RE.source, 'gi'); sre.lastIndex = bi + 3; for (let sm; (sm = sre.exec(raw)); ) { if (depth >= 4 || seen.size >= 32 || budget.n >= 64) { emit(lineNum, 'excessive-url-nesting', 'a URL token with excessive nested or chained URLs'); break; } visitUrlCandidate(raw.slice(sm.index), depth, seen, seenRaw, budget, lineNum, emit, opts, false); } } }
}
const scanEmbeddedUrls = (line, lineNum, emit, opts = {}) => { EMBEDDED_URL_RE.lastIndex = 0; for (let m; (m = EMBEDDED_URL_RE.exec(line)); ) visitUrlCandidate(m[0], 0, new Set(), new Set(), { n: 0 }, lineNum, emit, opts); };
export function scanOutboundText(text) {
  const findings = [], emit = (line, kind, label) => findings.push({ kind, label, line });
  String(text ?? '').split(/\r?\n/).forEach((line, idx) => { scanTextAgainstRules(line, idx + 1, emit); scanEmbeddedUrls(line, idx + 1, emit); }); return { ok: findings.length === 0, findings };
}
export function redactUrlForError(rawUrl) {
  try { const u = new URL(String(rawUrl ?? '').trim()), safeOrigin = `${u.protocol}//${u.host}`; if (isPrivateHostname(u.hostname) || !scanOutboundText(safeOrigin).ok) return '[redacted-url]'; const pathSafe = Boolean(u.pathname) && !exceedsUrlDecodeLimit(u.pathname) && !hasOpaqueCapabilityUrl(u, { pathOnly: true }) && scanOutboundText(u.pathname).ok && scanOutboundText(safeDecodeUrlComponent(u.pathname)).ok; return `${safeOrigin}${pathSafe ? u.pathname : '/[redacted]'}${u.username || u.password || u.search || u.hash ? ' [redacted]' : ''}`; } catch { return '[malformed-url]'; }
}
export function validateSourceUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { ok: false, reason: 'URL must be a non-empty string' };
  let parsed; try { parsed = new URL(rawUrl.trim()); } catch { return { ok: false, reason: 'URL is malformed' }; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { ok: false, reason: `unsupported protocol ${parsed.protocol}; only http(s) is allowed` };
  const s = checkParsedUrlSafety(parsed); if (!s.ok) return { ok: false, reason: s.reason };
  const findings = [], emit = (_l, kind) => findings.push(kind); scanTextAgainstRules(parsed.href, 1, emit); inspectParsedUrl(parsed, 0, new Set([parsed.href]), new Set([parsed.href]), { n: 1 }, 1, emit, {});
  return findings.length === 0 ? { ok: true, url: parsed.href } : { ok: false, reason: `URL contains sensitive or restricted data (${[...new Set(findings)].join(', ')})` };
}

// ---------- 5 grammar-free deterministic propose checks ----------
const STANDARD_DOC_HOSTS = new Set('github.com raw.githubusercontent.com docs.github.com developer.mozilla.org datatracker.ietf.org rfc-editor.org www.rfc-editor.org w3.org www.w3.org en.wikipedia.org arxiv.org www.arxiv.org example.com example.org example.net'.split(' '));
const STATIC_DOC_EXT_RE = /\.(?:html?|md|mdx|pdf|svg|png|jpe?g|webp|gif|css|m?js|cjs|ts|txt|xml|json|ya?ml|csv|ico|woff2?|ttf|otf)$/i;
const SHA_OR_UUID_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HIDDEN_UNICODE_RE = /[\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|\u{E0000}|[\u{E0001}-\u{E007F}]/u;
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/;
const MAX_DENYLIST_BYTES = 256 * 1024;
const normDeny = (s) => String(s ?? '').normalize('NFKC').replace(/\u00ad/g, '').replace(/[\u2010-\u2015\u2212]/g, '-').toLowerCase();
export const normalizeDenylist = (list) => (list ?? []).map((t) => normDeny(t)).filter(Boolean);
const matchDenylist = (text, lineNum, emit, list) => { const l = normDeny(text); for (const t of list) if (t && l.includes(t)) { emit(lineNum, 'user-denylist', 'a term from your private redaction-terms.txt denylist'); break; } };
export function shannonEntropy(str) {
  const s = String(str ?? ''), counts = new Map(); for (let i = 0; i < s.length; i += 1) counts.set(s[i], (counts.get(s[i]) ?? 0) + 1);
  let ent = 0; for (const c of counts.values()) { const p = c / s.length; ent -= p * Math.log2(p); } return ent;
}
function isProseSlug(seg) {
  const parts = String(seg ?? '').split(/[-_.]+/).filter(Boolean); if (parts.length < 3 || parts.some((p) => p.length >= 16 && /[a-z]/.test(p) && /[A-Z0-9]/.test(p) && shannonEntropy(p) >= 3.4)) return false;
  const alpha = parts.filter((p) => /^[A-Za-z]{2,}$/.test(p)).length; return alpha >= 3 || (alpha >= 2 && parts.every((p) => /^[A-Za-z]{2,}$/.test(p) || /^\d{1,4}$/.test(p)));
}
const isOpaqueToken = (seg, isQ = false) => { const s = isQ ? String(seg ?? '') : String(seg ?? '').replace(STATIC_DOC_EXT_RE, ''); return s.length >= CAPABILITY_TOKEN_MIN_LEN && !/\s/.test(s) && !SHA_OR_UUID_RE.test(s) && !/^x{8,}$|^0{8,}$|placeholder|example|your[_-]|^<[^>]+>$/i.test(s) && !isProseSlug(s) && [/[a-z]/, /[A-Z]/, /\d/].filter((re) => re.test(s)).length >= 2 && shannonEntropy(s) >= CAPABILITY_TOKEN_MIN_ENTROPY; };
export function hasOpaqueCapabilityUrl(parsed, { pathOnly = false } = {}) {
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, ''); if (/^(?:[\w-]+\.)*(?:example\.(?:com|org|net)|example|test|invalid)$/i.test(host)) return false;
  const docHost = STANDARD_DOC_HOSTS.has(host) || host.endsWith('.edu') || host.endsWith('.gov');
  if (!docHost) for (const seg of parsed.pathname.split(/[\/|{}()[\],;]+/).filter(Boolean)) { const dec = safeDecodeUrlComponent(seg); if (isOpaqueToken(dec) || dec.split(/[\s\/|{}()[\],;]+/).some((t) => isOpaqueToken(t))) return true; }
  if (pathOnly) return false;
  const splitKv = (s) => { const eq = s.indexOf('='); return eq >= 0 && !/^=+$/.test(s.slice(eq)) ? [s.slice(0, eq), s.slice(eq + 1)] : [s]; };
  const isOpaqueSlice = (raw) => [...new Set([safeDecodeUrlComponent(raw), safeDecodeUrlComponent(raw.replace(/\+/g, ' '))])].some((v) => v && !/^(?:https?|wss?):\/\//i.test(v) && (isOpaqueToken(v, true) || v.split(/[\s|{}()[\],]+/).some((t) => isOpaqueToken(t, true))));
  const hasOpaquePart = (part) => part && (isOpaqueSlice(part) || (!/^(?:https?|wss?):\/\//i.test(safeDecodeUrlComponent(part)) && part.split('/').some((t) => t && isOpaqueSlice(t))));
  if (parsed.search.length > 1) { const rawQ = parsed.search.slice(1), decQ = safeDecodeUrlComponent(rawQ); for (const pair of [...rawQ.split(/[?&;]/), ...(decQ !== rawQ ? decQ.split(/[?&;]/) : [])]) for (const part of splitKv(pair)) if (hasOpaquePart(part)) return true; }
  if (!docHost && parsed.hash.length > 1) { const rawH = parsed.hash.slice(1), decH = safeDecodeUrlComponent(rawH); for (const seg of [...rawH.split(/[?&;,!]+/), ...(decH !== rawH ? decH.split(/[/?&;,!]+/) : [])].filter(Boolean)) for (const part of splitKv(seg)) if (hasOpaquePart(part)) return true; }
  return false;
}
export function loadRedactionDenylist(gskillsHome) {
  const privDir = path.join(gskillsHome, 'private'), filePath = path.join(privDir, 'redaction-terms.txt');
  const fail = (reason, extra = {}, p = filePath) => ({ ok: false, present: true, path: p, reason, terms: [], ...extra });
  const check = (s) => (s.isSymbolicLink?.() ? fail('denylist_symlink') : !s.isFile() ? fail('denylist_not_regular_file') : (s.mode & 0o077) !== 0 ? fail('denylist_permissions', { mode: s.mode & 0o777 }) : null);
  const statOrMissing = (p) => { try { return { ok: true, st: fs.lstatSync(p) }; } catch (e) { return e?.code === 'ENOENT' ? { ok: false, res: { ok: true, present: false, path: filePath, terms: [] } } : { ok: false, res: fail('denylist_unreadable', { code: e?.code ?? 'EIO' }, p) }; } };
  const ps = statOrMissing(privDir); if (!ps.ok) return ps.res; if (ps.st.isSymbolicLink() || !ps.st.isDirectory()) return fail('denylist_symlink', {}, privDir);
  const fsRes = statOrMissing(filePath); if (!fsRes.ok) return fsRes.res; let err, fd = null; if ((err = check(fsRes.st))) return err;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)); } catch (e) { return fail(e?.code === 'ELOOP' ? 'denylist_symlink' : 'denylist_unreadable', { code: e?.code ?? 'EACCES' }); }
  try {
    const fst = fs.fstatSync(fd); if ((err = check(fst))) return err; if (fst.size > MAX_DENYLIST_BYTES) return fail('denylist_too_large');
    const chunks = [], buf = Buffer.allocUnsafe(8192);
    for (let total = 0, n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) { if ((total += n) > MAX_DENYLIST_BYTES) return fail('denylist_too_large'); chunks.push(Buffer.from(buf.subarray(0, n))); }
    const allBytes = Buffer.concat(chunks); if (allBytes.includes(0x00)) return fail('denylist_unreadable', { code: 'EINVAL' });
    let raw; try { raw = new TextDecoder('utf-8', { fatal: true }).decode(allBytes); } catch { return fail('denylist_unreadable', { code: 'EINVAL' }); }
    return { ok: true, present: true, path: filePath, terms: raw.split(/\r\n|\r|\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith('#')) };
  } catch (e) { return fail('denylist_unreadable', { code: e?.code ?? 'EIO' }); } finally { try { fs.closeSync(fd); } catch {} }
}
export function isPublicGskillsOrigin(origin) {
  if (typeof origin !== 'string' || !origin.trim()) return false; const trimmed = origin.trim(), scp = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scp) return scp[1].toLowerCase() === 'garrytan' && scp[2].toLowerCase() === 'gskills';
  try { const u = new URL(trimmed); return !((u.protocol !== 'https:' && u.protocol !== 'ssh:') || (u.protocol === 'https:' && (u.username || u.password)) || (u.protocol === 'ssh:' && (u.password || (u.username && u.username !== 'git')))) && u.hostname.toLowerCase() === 'github.com' && !u.port && !u.search && !u.hash && u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').toLowerCase() === 'garrytan/gskills'; } catch { return false; }
}
export const isVerifiedPublicRelease = (receipt) => Boolean(receipt?.source && typeof receipt.source === 'object' && receipt.source.dirty !== true && receipt.source.manifest_origin === 'release' && isPublicGskillsOrigin(receipt.source.origin));
export function scanProposalText(text, { denylist = [], denylistNormalized = null, allowDigestMarker = false, file = null, stripLeadingBom = true } = {}) {
  const input = String(text ?? ''), denylistLower = Array.isArray(denylistNormalized) ? denylistNormalized : normalizeDenylist(denylist), findings = [], seen = new Set();
  const push = (line, kind, label) => { const k = line + ':' + kind; if (!seen.has(k)) { seen.add(k); findings.push({ ...(file ? { file } : {}), kind, label, line }); } };
  if (!allowDigestMarker) { const mm = PROPOSAL_DIGEST_MARKER_RE.exec(input); if (mm) push(input.slice(0, mm.index).split(/\r?\n/).length, 'digest-marker-spoof', 'a reserved gskills proposal digest marker'); }
  input.split('\n').forEach((raw, idx) => {
    const lineNum = idx + 1; let line = raw.endsWith('\r') ? raw.slice(0, -1) : raw; if (stripLeadingBom && lineNum === 1 && line.startsWith('\uFEFF')) line = line.slice(1);
    if (HIDDEN_UNICODE_RE.test(line) || CONTROL_CHARS_RE.test(line) || line.includes('\r')) push(lineNum, 'hidden-unicode', 'hidden, bidi-override, or control characters');
    scanTextAgainstRules(line, lineNum, push); scanEmbeddedUrls(line, lineNum, push, { proposeMode: true, denylistLower }); if (denylistLower.length) matchDenylist(line, lineNum, push, denylistLower);
  }); return { ok: findings.length === 0, findings };
}
export function scanProposalBytes(file, data, { denylist = [], denylistNormalized = null } = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8'), findings = [], seen = new Set();
  const push = (f) => { const k = f.line + ':' + f.kind; if (!seen.has(k)) { seen.add(k); findings.push({ file, line: f.line, kind: f.kind, label: f.label ?? f.kind }); } };
  for (const h of checkBytes(file, buf)) push({ line: h.line, kind: h.kind, label: h.kind });
  for (const h of scanProposalText(buf.toString('utf8'), { denylist, denylistNormalized, file }).findings) push(h); return { ok: findings.length === 0, findings };
}
export function scanProposalFilename(relPath, { denylist = [], denylistNormalized = null } = {}) {
  const denylistLower = Array.isArray(denylistNormalized) ? denylistNormalized : normalizeDenylist(denylist), hits = [], seen = new Set(), s = String(relPath ?? '');
  const push = (kind, label) => { if (!seen.has(kind)) { seen.add(kind); hits.push({ line: 0, kind, label }); } };
  if (/[\r\n]/.test(s)) push('hidden-unicode', 'hidden, bidi-override, or control characters');
  for (const seg of new Set([s, ...s.split(/[\\/]/)].filter(Boolean))) { if (SECRET_FILE_RE.test(seg)) push('secret-filename', 'a sensitive credential or key filename'); for (const h of scanProposalText(seg, { denylistNormalized: denylistLower, stripLeadingBom: false }).findings) push(h.kind, h.label); }
  return { ok: hits.length === 0, findings: hits };
}
