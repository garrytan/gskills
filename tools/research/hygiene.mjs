import fs from 'node:fs';
import path from 'node:path';
import { RULES as PRIVACY_RULES } from '../../lib/privacy-check.mjs';
import { ResearchError } from './errors.mjs';

export const ALLOWED_LICENSE_CLASSES = Object.freeze([
  'permissive',
  'public_spec',
  'official_docs',
  'paper',
]);

export const ALLOWED_LICENSE_CLASS_SET = new Set(ALLOWED_LICENSE_CLASSES);

export const ALLOWED_PERMISSIVE_SPDX = Object.freeze([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'Unlicense',
  'CC0-1.0',
  'CC-BY-4.0',
  'BlueOak-1.0.0',
  'Zlib',
  'BSL-1.0',
  'WTFPL',
]);

export const ALLOWED_PERMISSIVE_SPDX_SET = new Set(ALLOWED_PERMISSIVE_SPDX);

const SIGNED_PARAM = /^(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig|token|(?:access|id|refresh|session)[_-]?token|auth|api[_-]?key|apikey|key|password|passwd|secret|client[_-]?secret)$/i;

const OUTBOUND_RULES = [
  ...PRIVACY_RULES,
  {
    kind: 'private-ip',
    label: 'a private or tailnet IPv4 address',
    re: /(?<![\d.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?![\d.])/g,
    ok: () => false,
  },
  {
    kind: 'sealed-data',
    label: 'a sealed holdout or custody marker',
    re: /\b(?:SEALED_CUSTODY|SEALED_HOLDOUT|BEGIN_SEALED_EVAL|sealed\.manifest\.json)\b/g,
    ok: () => false,
  },
];

function isPrivateIpv4(a, b) {
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isPrivateHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.ts.net') ||
    host === '0.0.0.0'
  ) {
    return true;
  }

  // IPv6 literals always contain ':'. Never match fc/fd/fe prefixes against DNS hostnames
  // such as fcc.gov, fda.gov, or fdic.gov.
  if (host.includes(':')) {
    if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      return isPrivateIpv4((hi >> 8) & 0xff, hi & 0xff);
    }
    const mappedQuad = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (mappedQuad) {
      return isPrivateIpv4(Number(mappedQuad[1]), Number(mappedQuad[2]));
    }
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (host.startsWith('64:ff9b::') || host.startsWith('64:ff9b:0:') || host.startsWith('64:ff9b:1:')) {
      return true;
    }
    // Unique local (fc00::/7) and link-local (fe80::/10)
    if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
      return true;
    }
    return false;
  }

  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  return isPrivateIpv4(Number(m[1]), Number(m[2]));
}

const MAX_URL_DECODE_PASSES = 8;

function decodeUrlOnce(cur) {
  if (!cur.includes('%')) return cur;
  try {
    return decodeURIComponent(cur);
  } catch {
    return cur.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%[0-9a-fA-F]{2}/g, (byte) => {
          const code = parseInt(byte.slice(1), 16);
          return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : byte;
        });
      }
    });
  }
}

export function safeDecodeUrlComponent(value) {
  let cur = String(value ?? '');
  for (let pass = 0; pass < MAX_URL_DECODE_PASSES; pass++) {
    const next = decodeUrlOnce(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function exceedsUrlDecodeLimit(value) {
  const decoded = safeDecodeUrlComponent(value);
  return decoded.includes('%') && decodeUrlOnce(decoded) !== decoded;
}

export function redactUrlForError(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? '').trim());
    const safeOrigin = `${u.protocol}//${u.host}`;
    if (!scanOutboundText(safeOrigin).ok) return '[redacted-url]';
    const pathConverged = !exceedsUrlDecodeLimit(u.pathname);
    const decodedPath = safeDecodeUrlComponent(u.pathname);
    const pathSafe = Boolean(u.pathname) && pathConverged && scanOutboundText(u.pathname).ok && scanOutboundText(decodedPath).ok;
    const pathPart = pathSafe ? u.pathname : '/[redacted]';
    const suffix = u.username || u.password || u.search || u.hash ? ' [redacted]' : '';
    return `${safeOrigin}${pathPart}${suffix}`;
  } catch {
    return '[malformed-url]';
  }
}

export const TRUSTED_PAPER_HOSTS = Object.freeze([
  'arxiv.org',
  'www.arxiv.org',
  'aclanthology.org',
  'openreview.net',
  'dl.acm.org',
  'ieeexplore.ieee.org',
]);

export const TRUSTED_PUBLIC_SPEC_HOSTS = Object.freeze([
  'datatracker.ietf.org',
  'www.rfc-editor.org',
  'rfc-editor.org',
  'www.w3.org',
  'w3.org',
  'tc39.es',
  'spec.commonmark.org',
  'whatwg.org',
  'spec.whatwg.org',
  'html.spec.whatwg.org',
  'url.spec.whatwg.org',
  'fetch.spec.whatwg.org',
  'www.unicode.org',
  'unicode.org',
  'json-schema.org',
  'spec.openapis.org',
  'yaml.org',
]);

export const TRUSTED_OFFICIAL_DOCS_HOSTS = Object.freeze([
  'developer.mozilla.org',
  'nodejs.org',
  'docs.python.org',
  'docs.github.com',
  'docs.docker.com',
  'docs.anthropic.com',
  'platform.openai.com',
  'ai.google.dev',
  'docs.browser-use.com',
  'browser-use.com',
  'www.browser-use.com',
  'docs.exa.ai',
  'playwright.dev',
  'bun.sh',
  'www.qrcode.com',
  'qrcode.com',
  'sqlite.org',
  'www.sqlite.org',
  'www.postgresql.org',
  'postgresql.org',
  'redis.io',
  'docs.aws.amazon.com',
  'cloud.google.com',
  'learn.microsoft.com',
  'kubernetes.io',
  'doc.rust-lang.org',
  'www.rust-lang.org',
  'go.dev',
  'developer.apple.com',
  'web.dev',
  'docs.cloudflare.com',
  'docs.stripe.com',
  'ffmpeg.org',
  'www.ffmpeg.org',
  'imagemagick.org',
  'graphviz.org',
  'tldraw.dev',
  'docs.excalidraw.com',
]);

const TRUSTED_PAPER_SET = new Set(TRUSTED_PAPER_HOSTS);
const TRUSTED_SPEC_SET = new Set(TRUSTED_PUBLIC_SPEC_HOSTS);
const TRUSTED_DOCS_SET = new Set(TRUSTED_OFFICIAL_DOCS_HOSTS);

/**
 * Infer license_class from exact-host positive allowlists (plus explicit
 * caller-supplied --allow-host hostnames) so third-party subdomains are
 * never auto-approved.
 */
export function inferLicenseClassFromUrl(rawUrl, allowHosts = []) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (TRUSTED_PAPER_SET.has(host)) {
      return 'paper';
    }
    if (TRUSTED_SPEC_SET.has(host)) {
      return 'public_spec';
    }
    const extraSet = new Set(
      (allowHosts || []).map((d) => String(d || '').toLowerCase().trim()).filter(Boolean),
    );
    if (TRUSTED_DOCS_SET.has(host) || extraSet.has(host)) {
      return 'official_docs';
    }
    return 'unverified_source';
  } catch {
    return 'unverified_source';
  }
}

function findCredentialFragmentParam(hash) {
  const raw = String(hash ?? '').replace(/^#/, '');
  if (!raw) return null;
  const variants = new Set([raw, safeDecodeUrlComponent(raw)]);
  for (const variant of variants) {
    for (const section of variant.split('?')) {
      for (const pair of section.split(/[&;]/)) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx <= 0) continue;
        const rawKey = pair.slice(0, eqIdx).trim().replace(/^[!/]+/, '');
        if (!rawKey) continue;
        const decodedKey = safeDecodeUrlComponent(rawKey);
        if (SIGNED_PARAM.test(rawKey)) return rawKey;
        if (SIGNED_PARAM.test(decodedKey)) return decodedKey;
      }
    }
  }
  return null;
}

function checkParsedUrlSafety(parsed) {
  if (parsed.username || parsed.password) {
    return { ok: false, kind: 'url-credentials', label: 'a URL with embedded credentials', reason: 'URLs with embedded credentials are refused' };
  }
  if (
    exceedsUrlDecodeLimit(parsed.pathname) ||
    exceedsUrlDecodeLimit(parsed.search) ||
    exceedsUrlDecodeLimit(parsed.hash)
  ) {
    return {
      ok: false,
      kind: 'excessive-url-encoding',
      label: 'a URL with excessive nested percent-encoding',
      reason: `URLs with more than ${MAX_URL_DECODE_PASSES} nested percent-encoding layers are refused`,
    };
  }
  for (const key of parsed.searchParams.keys()) {
    const decodedKey = safeDecodeUrlComponent(key);
    if (SIGNED_PARAM.test(key) || SIGNED_PARAM.test(decodedKey)) {
      return {
        ok: false,
        kind: 'signed-url',
        label: 'a URL with signed or credential query parameters',
        reason: `signed or credential query parameter "${decodedKey}" is refused`,
      };
    }
  }
  const credFrag = findCredentialFragmentParam(parsed.hash);
  if (credFrag) {
    return {
      ok: false,
      kind: 'signed-url',
      label: 'a URL with credential-bearing fragment parameters',
      reason: `credential-bearing fragment parameter "${credFrag}" is refused`,
    };
  }
  if (isPrivateHostname(parsed.hostname)) {
    return {
      ok: false,
      kind: 'private-host-url',
      label: 'a URL targeting a loopback, private-network, or local host',
      reason: 'loopback, private-network, and local hostnames are refused',
    };
  }
  return { ok: true };
}

const EMBEDDED_URL_RE = /https?:[\/\\]{2,}(?:\[[^\s<>"'\x60\]]+\](?::[^\s<>"'\x60\]\/?#]+)?|[^\s<>"'\x60\]\/\\]+)[^\s<>"'\x60\]]*/gi;
const IPV6_BRACKET_URL_RE = /^https?:[\/\\]{2,}\[[0-9a-f:.]*:[0-9a-f:.]*(?:%[^\]]*)?\]/i;
const BRACKET_PLACEHOLDER_URL_RE = /^https?:[\/\\]{2,}\[[^\]:]+\]/i;

function fallbackParseUrlCandidate(candidate) {
  if (IPV6_BRACKET_URL_RE.test(candidate)) {
    const stripped = candidate
      .replace(/^(https?:[\/\\]{2,}\[[^\]%]+)%[^\]]+(\])/i, '$1$2')
      .replace(/^(https?:[\/\\]{2,}\[[^\]]+\]):[^\/?#]*/i, '$1');
    try {
      return { parsed: new URL(stripped), forcePrivateHost: true, placeholderHost: false };
    } catch {
      return { parsed: null, forcePrivateHost: true, placeholderHost: false };
    }
  }
  const placeholderHost = BRACKET_PLACEHOLDER_URL_RE.test(candidate);
  let normalized = candidate;
  if (placeholderHost) {
    normalized = normalized.replace(/^(https?:[\/\\]{2,})\[[^\]]+\]/i, '$1placeholder.example');
  }
  normalized = normalized.replace(/^(https?:[\/\\]{2,}[^\/?#]+):[^\/?#]*/i, '$1');
  if (normalized !== candidate) {
    try {
      return { parsed: new URL(normalized), forcePrivateHost: false, placeholderHost };
    } catch {}
  }
  return { parsed: null, forcePrivateHost: false, placeholderHost };
}

function scanTextAgainstRules(line, lineNum, findings) {
  for (const rule of OUTBOUND_RULES) {
    rule.re.lastIndex = 0;
    let match;
    while ((match = rule.re.exec(line))) {
      if (!rule.ok(match[0], line, match.index, match[1])) {
        findings.push({ kind: rule.kind, label: rule.label, line: lineNum });
        break;
      }
    }
  }
}

function collectDecodedUrlSlices(parsed) {
  const slices = new Set();
  const add = (val) => {
    if (typeof val === 'string' && val.length > 0) slices.add(val);
  };
  add(safeDecodeUrlComponent(parsed.pathname));
  if (parsed.search) {
    const rawQuery = parsed.search.slice(1);
    add(safeDecodeUrlComponent(rawQuery));
    add(safeDecodeUrlComponent(rawQuery.replace(/\+/g, ' ')));
  }
  for (const [key, val] of parsed.searchParams.entries()) {
    add(safeDecodeUrlComponent(key));
    add(safeDecodeUrlComponent(val));
  }
  if (parsed.hash) {
    const rawHash = parsed.hash.slice(1);
    add(safeDecodeUrlComponent(rawHash));
    add(safeDecodeUrlComponent(rawHash.replace(/\+/g, ' ')));
  }
  return [...slices];
}

export function scanOutboundText(text) {
  const input = String(text ?? '');
  const findings = [];
  const lines = input.split(/\r?\n/);
  lines.forEach((line, idx) => {
    const lineNum = idx + 1;
    scanTextAgainstRules(line, lineNum, findings);
    EMBEDDED_URL_RE.lastIndex = 0;
    let urlMatch;
    while ((urlMatch = EMBEDDED_URL_RE.exec(line))) {
      const candidate = urlMatch[0].replace(/[.,;:!?)]+$/, '');
      try {
        const parsed = new URL(candidate);
        const safety = checkParsedUrlSafety(parsed);
        if (!safety.ok) {
          findings.push({ kind: safety.kind, label: safety.label, line: lineNum });
        }
        for (const decodedSlice of collectDecodedUrlSlices(parsed)) {
          scanTextAgainstRules(decodedSlice, lineNum, findings);
          const nestedRe = new RegExp(EMBEDDED_URL_RE.source, 'gi');
          let nestedMatch;
          while ((nestedMatch = nestedRe.exec(decodedSlice))) {
            const nestedCandidate = nestedMatch[0].replace(/[.,;:!?)]+$/, '');
            try {
              const nestedSafety = checkParsedUrlSafety(new URL(nestedCandidate));
              if (!nestedSafety.ok) {
                findings.push({ kind: nestedSafety.kind, label: nestedSafety.label, line: lineNum });
              }
            } catch {
              const fb = fallbackParseUrlCandidate(nestedCandidate);
              if (fb.forcePrivateHost) {
                findings.push({
                  kind: 'private-host-url',
                  label: 'a URL targeting a loopback, private-network, or local host',
                  line: lineNum,
                });
              }
              if (fb.parsed) {
                const ns = checkParsedUrlSafety(fb.parsed);
                if (!ns.ok && !(fb.placeholderHost && ns.kind === 'private-host-url') && !(fb.forcePrivateHost && ns.kind === 'private-host-url')) {
                  findings.push({ kind: ns.kind, label: ns.label, line: lineNum });
                }
              }
            }
          }
        }
      } catch {
        const fb = fallbackParseUrlCandidate(candidate);
        if (fb.forcePrivateHost) {
          findings.push({
            kind: 'private-host-url',
            label: 'a URL targeting a loopback, private-network, or local host',
            line: lineNum,
          });
        }
        if (fb.parsed) {
          const safety = checkParsedUrlSafety(fb.parsed);
          if (!safety.ok && !(fb.placeholderHost && safety.kind === 'private-host-url') && !(fb.forcePrivateHost && safety.kind === 'private-host-url')) {
            findings.push({ kind: safety.kind, label: safety.label, line: lineNum });
          }
          for (const decodedSlice of collectDecodedUrlSlices(fb.parsed)) {
            scanTextAgainstRules(decodedSlice, lineNum, findings);
          }
        }
      }
    }
  });
  return { ok: findings.length === 0, findings };
}

export function validateSourceUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: 'URL must be a non-empty string' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'URL is malformed' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: `unsupported protocol ${parsed.protocol}; only http(s) is allowed` };
  }
  const safety = checkParsedUrlSafety(parsed);
  if (!safety.ok) {
    return { ok: false, reason: safety.reason };
  }
  const scan = scanOutboundText(parsed.href);
  if (!scan.ok) {
    const kinds = [...new Set(scan.findings.map((f) => f.kind))].join(', ');
    return { ok: false, reason: `URL contains sensitive or restricted data (${kinds})` };
  }
  return { ok: true, url: parsed.href };
}

/**
 * Shared redirect provenance check used by both generate.mjs and check-freshness.mjs so
 * cross-host redirects and --allow-host overrides enforce identical rules across generation and audit.
 */
export function checkRedirectProvenance(originalUrl, finalUrl, { licenseClass, allowHosts = [] } = {}) {
  if (!finalUrl || finalUrl === originalUrl) {
    return { ok: true, license_class: licenseClass };
  }
  const finalCheck = validateSourceUrl(finalUrl);
  if (!finalCheck.ok) {
    return { ok: false, reason: `redirect target invalid: ${finalCheck.reason}` };
  }
  let origHost;
  let finalHost;
  try {
    origHost = new URL(originalUrl).hostname.toLowerCase();
    finalHost = new URL(finalUrl).hostname.toLowerCase();
  } catch {
    return { ok: false, reason: 'redirect target URL could not be parsed' };
  }
  if (origHost === finalHost) {
    return { ok: true, license_class: licenseClass };
  }
  if (licenseClass === 'permissive') {
    return { ok: true, license_class: 'permissive' };
  }
  const inferred = inferLicenseClassFromUrl(finalUrl, allowHosts);
  if (!validateSourceLicense({ license_class: inferred }).ok) {
    return { ok: false, reason: `cross-host redirect landed on unlisted host (${finalHost})` };
  }
  return { ok: true, license_class: inferred };
}

export function validateSourceLicense(source) {
  const cls = typeof source?.license_class === 'string' ? source.license_class.trim() : '';
  if (!ALLOWED_LICENSE_CLASS_SET.has(cls)) {
    return {
      ok: false,
      reason: 'non_permissive',
      detail: `license_class is missing or not in the positive allowlist (${ALLOWED_LICENSE_CLASSES.join(', ')})`,
    };
  }
  if (source?.spdx !== undefined && source?.spdx !== null && String(source.spdx).trim() !== '') {
    const spdx = String(source.spdx).trim();
    if (!ALLOWED_PERMISSIVE_SPDX_SET.has(spdx)) {
      return {
        ok: false,
        reason: 'non_permissive',
        detail: 'spdx is not in the positive permissive SPDX allowlist',
      };
    }
  }
  return { ok: true, license_class: cls, ...(source?.spdx ? { spdx: String(source.spdx).trim() } : {}) };
}

export function assertOutboundClean(text, { context = 'outbound query', skill = null, preDispatch = true } = {}) {
  const res = scanOutboundText(text);
  if (!res.ok) {
    const kinds = [...new Set(res.findings.map((f) => f.kind))].join(', ');
    const tail = preDispatch ? '; nothing was sent.' : '; refusing to persist sensitive data.';
    throw new ResearchError(
      'GSKILLS_RESEARCH_SECRET_REFUSED',
      `Refused ${context}: detected sensitive or restricted data (${kinds})${tail}`,
      { skill, details: { findings: res.findings } },
    );
  }
}

/**
 * Verify that targetAbs is strictly inside baseDir and that neither targetAbs
 * nor any existing directory ancestor between baseDir and targetAbs is a symlink.
 */
export function assertNoSymlinkAncestors(baseDir, targetAbs, { skill = null } = {}) {
  const base = path.resolve(baseDir);
  const target = path.resolve(targetAbs);
  const rel = path.relative(base, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_SCHEMA_INVALID',
      `Target path escapes repository boundary: ${rel || target}`,
      { skill },
    );
  }
  const parts = rel.split(path.sep);
  let cur = base;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_SCHEMA_INVALID',
        `Refusing symbolic link in target path chain: ${path.relative(base, cur).split(path.sep).join('/')}`,
        { skill },
      );
    }
  }
}
