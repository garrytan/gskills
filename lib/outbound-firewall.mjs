// Fail-closed local outbound privacy & safety firewall for gskills propose and
// read-only scrubbed trace reporting. Self-contained inside lib/ (registered in
// INSTALLER_PARTS) so standalone installs never depend on repo-only tools/.
import fs from 'node:fs';
import path from 'node:path';
import { RULES as PRIVACY_RULES, checkBytes as privacyCheckBytes, scanLine as privacyScanLine } from './privacy-check.mjs';
import { auditLayer1 } from './gate/safety-diff.mjs';

export const SECURITY_DOC_URL = 'https://github.com/garrytan/gskills/blob/main/SECURITY.md';
export const MAX_REDACTION_FILE_BYTES = 256 * 1024;
export const MAX_URL_DECODE_PASSES = 8;

const SIGNED_PARAM = /^(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig|token|(?:access|id|refresh|session)[_-]?token|auth|api[_-]?key|apikey|key|password|passwd|secret|client[_-]?secret)$/i;

export const OUTBOUND_RULES = Object.freeze([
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
]);

const NON_SECRET_ENV_KEY_RE = /^(?:consent_?token|max_?tokens|tokens_?used|prompt_?tokens|completion_?tokens|total_?tokens|output_?tokens|input_?tokens|key_?name|auth_?type)$/i;
const CONFIG_SUFFIX_SEP_RE = /[_-](?:path|file|dir|policy|header|field|name|type|format|length|expiry|ttl|timeout|limit|count|budget|mode|scope|prefix|env|var)$/i;
const CONFIG_SUFFIX_CAMEL_RE = /[a-z](?:Path|File|Dir|Policy|Header|Field|Name|Type|Format|Length|Expiry|Ttl|Timeout|Limit|Count|Budget|Mode|Scope|Prefix|Env|Var)$/;
const NON_SECRET_WORD_SEGMENT_RE = /^(?:betoken[a-z]*|tokeniz[a-z]*|tokenism|secret(?:e[ds]?|ing|ion|ions|ory|ar(?:y|ies|iat|ial)|ive(?:ly|ness)?|ly)|passwordless)$/i;
const CREDENTIAL_KEYWORD_RE = /(?:api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key|secret|token|password|passwd)/gi;
const LOWERCASE_CRED_SUFFIX_RE = /^(?:s|key|keys|val|value|values|id|ids|str|hash|data|secret|token|pass|pwd|auth|cred|url|uri|endpoint|file|path|dir|env|var|header|field|name|type|format|length|expiry|ttl|timeout|limit|count|budget|mode|scope|prefix|policy)$/i;
const SECRET_PREFIX_VALUE_RE = /^(?:sk|pk|rk|ak|whsec|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|aiza|akia|asia|hf|r8|npm|pypi|eyj)[_-]/i;
const SAFE_PROSE_LEAD_WORD_RE = /^(?:stored|loaded|managed|provided|required|optional|configured|generated|cached|saved|rotated|revoked|verified|expired|missing|invalid|enabled|disabled|fetched|issued|encrypted|redacted|masked|hidden|ignored|omitted|stripped|skipped|cleared|removed|updated|refreshed|passed|injected|expected|created|obtained|copied|logged|written|allowed|blocked|denied|refused|never|always|should|please|cannot|defaults|requires|accepts|expects|returns|contains|supports|remains|appears|belongs|matches|follows|applies|depends)$/i;
const SAFE_PLACEHOLDER_VALUE_RE = /^(?:\[redacted:[^\]]+\]|<[^\s>]+>|\$\{[^\s}]+\}|\$\([^\s)]+\)|\$[A-Z_][A-Z0-9_]*|\{\{[^\s}]+\}\}|\[[A-Z0-9_ -]+\]|(?:your|example|placeholder|change|replace|redacted|dummy|sample|fake|insert)[_-][A-Za-z_-]{1,32}|test[_-](?:key|token|secret|password|value|placeholder|dummy|sample)|placeholder|changeme|change_me|redacted|todo|none|null|unset|undefined|true|false|string|number|boolean|object|required|optional|bearer|basic|token|secret|password|apikey|api_key|\*+|x{4,}|0{6,})$/i;
const SAFE_CODE_EXPR_PREFIX_RE = /^(?:process\.env|import\.meta|os\.environ|env|opts|options|args|config|ctx|req|res|this|self|params|props|state|bundle|data|item|entry|result|obj)(?:\.[A-Za-z_$][A-Za-z0-9_$]{0,32})+$/;
const SENSITIVE_COOKIE_NAME_RE = /^(?:session|sess|sid|auth|token|jwt|csrf|xsrf|oauth|connect\.sid|phpsessid|jsessionid|cf_clearance|_gh_sess|__host-|__secure-)/i;

function isSafeSecretPlaceholder(raw) {
  let v = String(raw ?? '').trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  if (v.length < 6) return true;
  if (SAFE_PLACEHOLDER_VALUE_RE.test(v)) return true;
  return false;
}

function isCredentialKeyName(keyName) {
  const key = String(keyName ?? '');
  if (!key) return false;
  CREDENTIAL_KEYWORD_RE.lastIndex = 0;
  let m;
  while ((m = CREDENTIAL_KEYWORD_RE.exec(key))) {
    const start = m.index;
    const end = start + m[0].length;
    if (!/[_-]/.test(m[0])) {
      let segStart = start;
      while (segStart > 0 && key[segStart - 1] !== '_' && key[segStart - 1] !== '-') segStart--;
      let segEnd = end;
      while (segEnd < key.length && key[segEnd] !== '_' && key[segEnd] !== '-') segEnd++;
      if (NON_SECRET_WORD_SEGMENT_RE.test(key.slice(segStart, segEnd))) continue;
      if (NON_SECRET_WORD_SEGMENT_RE.test(key.slice(start, segEnd))) continue;
    }
    const after = key.slice(end);
    if (!after) return true;
    const firstAfter = after[0];
    if (firstAfter === '_' || firstAfter === '-' || (firstAfter >= '0' && firstAfter <= '9')) return true;
    if (firstAfter >= 'A' && firstAfter <= 'Z') return true;
    const afterSeg = after.split(/[_-]/)[0];
    if (LOWERCASE_CRED_SUFFIX_RE.test(afterSeg)) return true;
  }
  return false;
}

function isOpaqueUrlSegment(seg) {
  const s = String(seg ?? '').trim();
  if (!s) return false;
  if (isSafeSecretPlaceholder(s)) return false;
  if (/\d{3,}/.test(s)) return true;
  const digitCount = (s.match(/\d/g) || []).length;
  if (s.length >= 8 && digitCount >= 2) return true;
  if (s.length >= 10 && digitCount >= 1 && /[A-Za-z]/.test(s)) return true;
  if (s.split(/[-.]/).some((part) => part.length >= 16 && /^[A-Za-z0-9_+/=]+$/.test(part))) return true;
  if (s.length >= 12 && /^[A-Za-z0-9_+/=-]+$/.test(s)) {
    const transitions = (s.match(/[a-z][A-Z]|[A-Z][a-z]/g) || []).length;
    if (transitions >= 3) return true;
  }
  return false;
}

function isSafeCredentialUrlValue(inner) {
  if (!/^https?:\/\//i.test(inner)) return false;
  let parsed;
  try {
    parsed = new URL(inner);
  } catch {
    return false;
  }
  if (!checkParsedUrlSafety(parsed).ok) return false;
  for (const rawSeg of parsed.pathname.split('/').filter(Boolean)) {
    const decSeg = safeDecodeUrlComponent(rawSeg);
    if (isSafeSecretPlaceholder(decSeg)) continue;
    if (isOpaqueUrlSegment(decSeg)) return false;
  }
  for (const [k, v] of parsed.searchParams.entries()) {
    const decK = safeDecodeUrlComponent(k);
    const decV = safeDecodeUrlComponent(v);
    if ((!isSafeSecretPlaceholder(decK) && isOpaqueUrlSegment(decK)) || (!isSafeSecretPlaceholder(decV) && isOpaqueUrlSegment(decV))) {
      return false;
    }
  }
  if (parsed.hash) {
    const decFrag = safeDecodeUrlComponent(parsed.hash.slice(1));
    if (!isSafeSecretPlaceholder(decFrag) && isOpaqueUrlSegment(decFrag)) return false;
  }
  return true;
}

function isSafeConfigSuffixValue(inner) {
  if (/^\d{1,8}$/.test(inner)) return true;
  if (!/^[A-Za-z_./-]+$/.test(inner)) return false;
  if (SECRET_PREFIX_VALUE_RE.test(inner)) return false;
  for (const part of inner.split(/[/._-]+/).filter(Boolean)) {
    if (part.length >= 16) return false;
    if (part.length >= 12) {
      const transitions = (part.match(/[a-z][A-Z]|[A-Z][a-z]/g) || []).length;
      if (transitions >= 3) return false;
    }
  }
  return true;
}

function extractHeaderValue(match) {
  const colonIdx = match.indexOf(':');
  if (colonIdx < 0) return '';
  let v = match.slice(colonIdx + 1).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

function isSafeCookieHeaderValue(raw) {
  const parts = String(raw ?? '').split(';').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return true;
  let sawCookiePair = false;
  const nonPairParts = [];
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      nonPairParts.push(part);
      continue;
    }
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (/^(?:path|domain|expires|max-age|samesite|priority)$/i.test(name)) continue;
    sawCookiePair = true;
    if (isSafeSecretPlaceholder(val)) continue;
    if (SENSITIVE_COOKIE_NAME_RE.test(name) && val.length >= 6) return false;
    if (val.length >= 8) return false;
  }
  const hasOpaque = (text) => text.split(/\s+/).some((word) => {
    if (isSafeSecretPlaceholder(word)) return false;
    if (!/^[A-Za-z0-9_+\/=-]{12,}$/.test(word)) return false;
    return /\d/.test(word) || word.length >= 16;
  });
  if (nonPairParts.some(hasOpaque)) return false;
  return sawCookiePair || (/[\s{}:,]/.test(raw) && !hasOpaque(raw)) || isSafeSecretPlaceholder(raw);
}

function isSafeEnvAssignment(match, keyName, rest) {
  if (!isCredentialKeyName(keyName)) return true;
  if (keyName && NON_SECRET_ENV_KEY_RE.test(keyName)) return true;
  const sepIdx = match.search(/[:=]/);
  if (sepIdx < 0) return true;
  const rawVal = match.slice(sepIdx + 1).trim();
  const isQuoted = (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"));
  const inner = isQuoted ? rawVal.slice(1, -1).trim() : rawVal;
  if (isSafeSecretPlaceholder(inner)) return true;
  if (isSafeCredentialUrlValue(inner)) return true;
  if ((CONFIG_SUFFIX_SEP_RE.test(keyName) || CONFIG_SUFFIX_CAMEL_RE.test(keyName)) && isSafeConfigSuffixValue(inner)) return true;
  if (!isQuoted) {
    if (match[sepIdx] === ':' && SAFE_PROSE_LEAD_WORD_RE.test(inner) && /^[ \t]+[a-z]+\b/.test(rest)) return true;
    if (rest[0] === '}' && /^\$\{[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) return true;
    if (SAFE_CODE_EXPR_PREFIX_RE.test(inner)) return true;
    if (inner.includes('(') && /^[A-Za-z_$][A-Za-z0-9_.$-]*\(/.test(inner)) return true;
  }
  return false;
}

// Additional outbound-only hygiene rules beyond tools/research/hygiene.mjs's
// shared baseline (tailnet/local hostnames, credential dotfile paths, HTTP
// auth/cookie headers, and unquoted/quoted .env credential assignments).
const EXTRA_OUTBOUND_RULES = Object.freeze([
  {
    kind: 'private-hostname',
    label: 'a private, tailnet, or local hostname',
    re: /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){0,8}\.(?:ts\.net|internal|localhost|local)\b/gi,
    ok: (m) => /^(?:example\.(?:local|localhost)|test\.local)$/i.test(m),
  },
  {
    kind: 'credential-path',
    label: 'a local credential directory path',
    re: /(?:~|\/(?:Users|home)\/[A-Za-z][\w.-]*)\/\.(?:ssh|aws|gnupg|netrc|kube)(?:\/|\b)/g,
    ok: () => false,
  },
  {
    kind: 'url-credentials',
    label: 'a URI with embedded credentials',
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]*:[^\/\s@]+@[^\s<>"'`\]]+/gi,
    ok: () => false,
  },
  {
    kind: 'secret',
    label: 'an Authorization HTTP header',
    re: /(?<![A-Za-z0-9_.-])["']?(?:proxy-)?authorization["']?[ \t]*:[ \t]*["']?(?:bearer|basic|token|apikey|digest)[ \t]+([^\s"'`,;]{6,})["']?/gi,
    ok: (_m, _line, _off, g1) => isSafeSecretPlaceholder(g1),
  },
  {
    kind: 'secret',
    label: 'an API-key HTTP header',
    re: /(?<![A-Za-z0-9_.-])["']?(?:x-api-key|x-auth-token|x-access-token|api-key)["']?[ \t]*:[ \t]*["']?([^\s"'`,;]{8,})["']?/gi,
    ok: (_m, _line, _off, g1) => isSafeSecretPlaceholder(g1),
  },
  {
    kind: 'secret',
    label: 'an HTTP Cookie header',
    re: /(?<![A-Za-z0-9_.-])["']?(?:set-)?cookie["']?[ \t]*:[ \t]*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|[^"'\r\n][^\r\n]{7,})/gi,
    ok: (m) => isSafeCookieHeaderValue(extractHeaderValue(m)),
  },
  {
    kind: 'secret',
    label: 'an environment or config credential assignment',
    re: /(?<![A-Za-z0-9_.-])["']?((?:[A-Za-z_][A-Za-z0-9_-]{0,40})?(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key)[A-Za-z0-9_-]{0,24})["']?[ \t]*(?::(?!=)|=(?![=>]))[ \t]*(?:"[^"\r\n]{6,}"|'[^'\r\n]{6,}'|[^\s"'`,;)}\]]{6,})/gi,
    ok: (m, line, off, g1) => isSafeEnvAssignment(m, g1, line.slice(off + m.length)),
  },
]);

const EMBEDDED_URL_RE = /https?:[\/\\]{2,}(?:\[[^\s<>"'`\]]+\](?::[^\s<>"'`\]\/?#]+)?|[^\s<>"'`\]\/\\]+)[^\s<>"'`\]]*/gi;
const IPV6_BRACKET_URL_RE = /^https?:[\/\\]{2,}\[[0-9a-f:.]*:[0-9a-f:.]*(?:%[^\]]*)?\]/i;
const BRACKET_PLACEHOLDER_URL_RE = /^https?:[\/\\]{2,}\[[^\]:]+\]/i;

// Normalizes unparseable URL candidates (out-of-range/templated ports, bracket
// placeholders, IPv6 zone IDs) so host and query/fragment safety checks still run.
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

const NOTE_ELIGIBLE_SAFETY_RULES = new Set([
  'script/new_network_call',
  'script/new_exec_or_eval',
  'exfiltration/new_outbound_host',
]);

const SECURITY_ADVISORY_PATTERNS = [
  { id: 'cve-id', re: /\bCVE-\d{4}-\d{4,7}\b/i },
  { id: 'zero-day', re: /\b(?:0-day|zero[- ]day)\b/i },
  { id: 'security-advisory', re: /\b(?:security\s+(?:advisory|vulnerability|disclosure|bug\s+bounty)|vulnerability\s+report|responsible\s+disclosure|coordinated\s+disclosure)\b/i },
  { id: 'exploit-poc', re: /\b(?:proof[- ]of[- ]concept\s+exploit|poc\s+exploit|exploit\s+payload|remote\s+code\s+execution\s+exploit|rce\s+exploit|privilege\s+escalation\s+exploit|sandbox\s+escape\s+(?:exploit|vulnerability)|arbitrary\s+code\s+execution\s+(?:exploit|vulnerability))\b/i },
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
    if (host.startsWith('64:ff9b::') || host.startsWith('64:ff9b:0:') || host.startsWith('64:ff9b:1:')) {
      return true;
    }
    if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
      return true;
    }
    return false;
  }

  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  return isPrivateIpv4(Number(m[1]), Number(m[2]));
}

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

export function checkParsedUrlSafety(parsed) {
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
        reason: 'signed or credential query parameters are refused',
      };
    }
  }
  const credFrag = findCredentialFragmentParam(parsed.hash);
  if (credFrag) {
    return {
      ok: false,
      kind: 'signed-url',
      label: 'a URL with credential-bearing fragment parameters',
      reason: 'credential-bearing fragment parameters are refused',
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

function matchClassForKind(kind) {
  if (kind === 'secret') return 'secret';
  if (kind === 'url-credentials' || kind === 'signed-url' || kind === 'excessive-url-encoding') return 'credential_url';
  if (kind === 'private-ip' || kind === 'private-host-url' || kind === 'private-hostname') return 'private_network';
  if (kind === 'email' || kind === 'phone' || kind === 'home-path' || kind === 'credential-path') return 'pii';
  if (kind === 'sealed-data') return 'sealed';
  if (kind === 'denylist') return 'denylist';
  return 'sensitive';
}

function scanTextAgainstRules(line, lineNum, rules, findings) {
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    let match;
    while ((match = rule.re.exec(line))) {
      if (!rule.ok(match[0], line, match.index, match[1])) {
        findings.push({
          kind: rule.kind,
          label: rule.label,
          line: lineNum,
          match_class: matchClassForKind(rule.kind),
          match_length: match[0].length,
        });
        break;
      }
    }
  }
}

// Aligned with tools/research/hygiene.mjs scanOutboundText (keeps the exact
// same core rules & finding kinds while optionally enabling extra outbound
// hostname/credential-path checks when includeExtra is true).
export function scanOutboundText(text, { includeExtra = false } = {}) {
  const input = String(text ?? '');
  const rules = includeExtra ? [...OUTBOUND_RULES, ...EXTRA_OUTBOUND_RULES] : OUTBOUND_RULES;
  const findings = [];
  const lines = input.split(/\r?\n/);
  lines.forEach((line, idx) => {
    const lineNum = idx + 1;
    scanTextAgainstRules(line, lineNum, rules, findings);
    EMBEDDED_URL_RE.lastIndex = 0;
    let urlMatch;
    while ((urlMatch = EMBEDDED_URL_RE.exec(line))) {
      const candidate = urlMatch[0].replace(/[.,;:!?)]+$/, '');
      try {
        const parsed = new URL(candidate);
        const safety = checkParsedUrlSafety(parsed);
        if (!safety.ok) {
          findings.push({
            kind: safety.kind,
            label: safety.label,
            line: lineNum,
            match_class: matchClassForKind(safety.kind),
            match_length: candidate.length,
          });
        }
        for (const decodedSlice of collectDecodedUrlSlices(parsed)) {
          scanTextAgainstRules(decodedSlice, lineNum, rules, findings);
          const nestedRe = new RegExp(EMBEDDED_URL_RE.source, 'gi');
          let nestedMatch;
          while ((nestedMatch = nestedRe.exec(decodedSlice))) {
            const nestedCandidate = nestedMatch[0].replace(/[.,;:!?)]+$/, '');
            try {
              const nestedSafety = checkParsedUrlSafety(new URL(nestedCandidate));
              if (!nestedSafety.ok) {
                findings.push({
                  kind: nestedSafety.kind,
                  label: nestedSafety.label,
                  line: lineNum,
                  match_class: matchClassForKind(nestedSafety.kind),
                  match_length: nestedCandidate.length,
                });
              }
            } catch {
              const fb = fallbackParseUrlCandidate(nestedCandidate);
              if (fb.forcePrivateHost) {
                findings.push({
                  kind: 'private-host-url',
                  label: 'a URL targeting a loopback, private-network, or local host',
                  line: lineNum,
                  match_class: matchClassForKind('private-host-url'),
                  match_length: nestedCandidate.length,
                });
              }
              if (fb.parsed) {
                const ns = checkParsedUrlSafety(fb.parsed);
                if (!ns.ok && !(fb.placeholderHost && ns.kind === 'private-host-url') && !(fb.forcePrivateHost && ns.kind === 'private-host-url')) {
                  findings.push({
                    kind: ns.kind,
                    label: ns.label,
                    line: lineNum,
                    match_class: matchClassForKind(ns.kind),
                    match_length: nestedCandidate.length,
                  });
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
            match_class: matchClassForKind('private-host-url'),
            match_length: candidate.length,
          });
        }
        if (fb.parsed) {
          const safety = checkParsedUrlSafety(fb.parsed);
          if (!safety.ok && !(fb.placeholderHost && safety.kind === 'private-host-url') && !(fb.forcePrivateHost && safety.kind === 'private-host-url')) {
            findings.push({
              kind: safety.kind,
              label: safety.label,
              line: lineNum,
              match_class: matchClassForKind(safety.kind),
              match_length: candidate.length,
            });
          }
          for (const decodedSlice of collectDecodedUrlSlices(fb.parsed)) {
            scanTextAgainstRules(decodedSlice, lineNum, rules, findings);
          }
        }
      }
    }
  });
  return { ok: findings.length === 0, findings };
}

export function redactionTermsPath(gskillsHome) {
  if (!gskillsHome) return null;
  return path.join(gskillsHome, 'private', 'redaction-terms.txt');
}

// Fail-closed loader for optional $GSKILLS_HOME/private/redaction-terms.txt.
// Missing file -> { ok: true, present: false, terms: [] }.
// Present file MUST be a regular non-symlink file inside a non-symlink private/
// directory with owner-only readable permissions (mode 0600 or 0400; refuses
// looser modes such as 0644/0640/0700 or unreadable files).
export function loadRedactionTerms(filePath) {
  if (!filePath) return { ok: true, present: false, terms: [] };
  const parent = path.dirname(filePath);
  try {
    const parentLst = fs.lstatSync(parent);
    if (parentLst.isSymbolicLink() || !parentLst.isDirectory()) {
      return {
        ok: false,
        present: true,
        reason: 'redaction_parent_invalid',
        detail: 'private redaction directory is a symbolic link or not a directory',
        terms: [],
      };
    }
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: true, present: false, terms: [] };
    return {
      ok: false,
      present: true,
      reason: 'redaction_parent_unreadable',
      detail: 'private redaction directory cannot be inspected',
      terms: [],
    };
  }

  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: true, present: false, terms: [] };
    return {
      ok: false,
      present: true,
      reason: 'redaction_file_unreadable',
      detail: 'redaction-terms.txt cannot be inspected',
      terms: [],
    };
  }

  if (lst.isSymbolicLink() || !lst.isFile()) {
    return {
      ok: false,
      present: true,
      reason: 'redaction_file_not_regular',
      detail: 'redaction-terms.txt must be a regular non-symlink file',
      terms: [],
    };
  }

  const mode = lst.mode & 0o777;
  if ((mode & 0o177) !== 0 || (mode & 0o400) === 0) {
    return {
      ok: false,
      present: true,
      reason: 'redaction_file_permissions',
      detail: 'redaction-terms.txt must have mode 0600 (found 0' + mode.toString(8) + ')',
      terms: [],
    };
  }

  if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) {
    return {
      ok: false,
      present: true,
      reason: 'redaction_file_owner',
      detail: 'redaction-terms.txt is not owned by the current user',
      terms: [],
    };
  }

  if (lst.size > MAX_REDACTION_FILE_BYTES) {
    return {
      ok: false,
      present: true,
      reason: 'redaction_file_too_large',
      detail: 'redaction-terms.txt exceeds maximum size (' + MAX_REDACTION_FILE_BYTES + ' bytes)',
      terms: [],
    };
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return {
      ok: false,
      present: true,
      reason: 'redaction_file_unreadable',
      detail: 'redaction-terms.txt could not be read',
      terms: [],
    };
  }

  const terms = [];
  const seen = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(trimmed);
  }
  return { ok: true, present: true, terms };
}

function detectEncoding(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf-16le';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf-16be';
  const n = Math.min(buf.length, 4096);
  const pairs = Math.floor(n / 2);
  let odd = 0;
  let even = 0;
  for (let i = 0; i + 1 < n; i += 2) {
    if (buf[i] === 0) even++;
    if (buf[i + 1] === 0) odd++;
  }
  if (pairs >= 2 && odd > pairs / 2 && even === 0) return 'utf-16le';
  if (pairs >= 2 && even > pairs / 2 && odd === 0) return 'utf-16be';
  return 'utf-8';
}

// Decode a string or Buffer into all text views needed to defeat UTF-16 and
// NUL-byte evasion (UTF-8 / detected UTF-16, NUL-stripped, NUL-as-space, and
// both UTF-16 endiannesses whenever NUL bytes are present).
export function decodeMultiViewBytes(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  const views = [];
  const seen = new Set();
  const pushView = (name, text) => {
    if (typeof text !== 'string') return;
    if (seen.has(text)) return;
    seen.add(text);
    views.push({ name, text });
  };

  const enc = detectEncoding(buf);
  let decoded = null;
  try {
    decoded = new TextDecoder(enc, { fatal: true }).decode(buf);
  } catch {
    decoded = null;
  }

  if (decoded !== null) {
    pushView(enc, decoded.replaceAll('\0', ''));
    if (decoded.includes('\0')) {
      pushView(enc + '-nul-space', decoded.replaceAll('\0', ' '));
    }
  } else {
    pushView('latin1-nul-stripped', buf.toString('latin1').replaceAll('\0', ''));
    if (buf.includes(0)) {
      pushView('latin1-nul-space', buf.toString('latin1').replaceAll('\0', ' '));
    }
  }

  if (buf.includes(0)) {
    try {
      pushView('utf-16le', new TextDecoder('utf-16le').decode(buf).replaceAll('\0', ''));
    } catch {}
    try {
      pushView('utf-16be', new TextDecoder('utf-16be').decode(buf).replaceAll('\0', ''));
    } catch {}
    pushView('latin1-nul-stripped', buf.toString('latin1').replaceAll('\0', ''));
    pushView('latin1-nul-space', buf.toString('latin1').replaceAll('\0', ' '));
  }

  return { buf, views };
}

function scanDenylistLine(line, terms) {
  if (!terms || !terms.length) return [];
  const lower = line.toLowerCase();
  const hits = [];
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i];
    if (!term) continue;
    if (lower.includes(term.toLowerCase())) {
      hits.push({
        rule: 'denylist/term',
        kind: 'denylist',
        match_class: 'denylist',
        match_length: term.length,
      });
    }
  }
  return hits;
}

function checkLabelPrivacy(label, denylistTerms) {
  const raw = String(label ?? '');
  if (!raw) return [];
  const segments = [raw, ...raw.split(/[\\/]/)].filter(Boolean);
  const kinds = new Map();
  for (const seg of segments) {
    for (const r of privacyScanLine(seg)) {
      if (!kinds.has(r.kind)) {
        kinds.set(r.kind, {
          rule: 'privacy/' + r.kind,
          kind: r.kind,
          match_class: matchClassForKind(r.kind),
          match_length: seg.length,
        });
      }
    }
    const out = scanOutboundText(seg, { includeExtra: true });
    for (const f of out.findings) {
      if (!kinds.has(f.kind)) {
        kinds.set(f.kind, {
          rule: 'outbound/' + f.kind,
          kind: f.kind,
          match_class: f.match_class ?? matchClassForKind(f.kind),
          match_length: f.match_length ?? seg.length,
        });
      }
    }
    for (const d of scanDenylistLine(seg, denylistTerms)) {
      if (!kinds.has('denylist')) {
        kinds.set('denylist', d);
      }
    }
  }
  return [...kinds.values()];
}

// Scans one labeled byte payload across UTF-8 / UTF-16 / NUL-stripped views.
// Never includes any matched secret bytes or flagged filenames in findings.
export function scanOutboundItem(label, data, { fileIndex = 1, denylistTerms = [] } = {}) {
  const nameHits = checkLabelPrivacy(label, denylistTerms);
  const nameFlagged = nameHits.length > 0;
  const safeFile = nameFlagged ? null : (label ?? null);
  const fileLabel = nameFlagged ? '[redacted-file-#' + fileIndex + ']' : (label ?? '[item-#' + fileIndex + ']');

  const findings = [];
  const seen = new Set();
  const pushFinding = ({ rule, kind, line, match_class, match_length }) => {
    const key = rule + '|' + line + '|' + match_class;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      rule,
      kind,
      file_index: fileIndex,
      file: safeFile,
      file_label: fileLabel,
      line,
      match_class,
      match_length,
    });
  };

  for (const hit of nameHits) {
    pushFinding({ ...hit, line: 0 });
  }

  const { buf, views } = decodeMultiViewBytes(data);

  // 1. Canonical lib/privacy-check.mjs multi-encoding binary-safe scan.
  for (const hit of privacyCheckBytes(safeFile, buf)) {
    pushFinding({
      rule: 'privacy/' + hit.kind,
      kind: hit.kind,
      line: hit.line,
      match_class: matchClassForKind(hit.kind),
      match_length: null,
    });
  }

  // 2. Outbound URL/hostname/RFC1918/tailnet/sealed/credential-path + denylist across all decoded views.
  for (const view of views) {
    const out = scanOutboundText(view.text, { includeExtra: true });
    for (const f of out.findings) {
      pushFinding({
        rule: 'outbound/' + f.kind,
        kind: f.kind,
        line: f.line,
        match_class: f.match_class ?? matchClassForKind(f.kind),
        match_length: f.match_length ?? null,
      });
    }
    if (denylistTerms.length) {
      const lines = view.text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        const dHits = scanDenylistLine(lineText, denylistTerms);
        for (const d of dHits) {
          pushFinding({
            rule: d.rule,
            kind: d.kind,
            line: i + 1,
            match_class: d.match_class,
            match_length: d.match_length,
          });
        }
        EMBEDDED_URL_RE.lastIndex = 0;
        let um;
        while ((um = EMBEDDED_URL_RE.exec(lineText))) {
          const cand = um[0].replace(/[.,;:!?)]+$/, '');
          try {
            const parsed = new URL(cand);
            for (const slice of collectDecodedUrlSlices(parsed)) {
              for (const d of scanDenylistLine(slice, denylistTerms)) {
                pushFinding({
                  rule: d.rule,
                  kind: d.kind,
                  line: i + 1,
                  match_class: d.match_class,
                  match_length: d.match_length,
                });
              }
            }
          } catch {}
        }
      }
    }
  }

  findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return {
    ok: findings.length === 0,
    name_redacted: nameFlagged,
    file_index: fileIndex,
    file: safeFile,
    file_label: fileLabel,
    findings,
  };
}

function stripEmbeddedUnifiedDiff(bodyText) {
  const raw = String(bodyText ?? '');
  if (!raw) return '';
  const lines = raw.split(/\r?\n/);
  const out = [];
  let inDiffSection = false;
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of lines) {
    if (!inDiffSection) {
      if (/^##\s+Unified\s+Diff\s*$/i.test(line)) {
        inDiffSection = true;
        continue;
      }
      out.push(line);
      continue;
    }
    if (!fenceChar) {
      const openM = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (openM) {
        fenceChar = openM[1][0];
        fenceLen = openM[1].length;
        continue;
      }
      if (/^##\s+/.test(line)) {
        inDiffSection = false;
        out.push(line);
      }
      continue;
    }
    const closeRe = new RegExp('^ {0,3}' + (fenceChar === '`' ? '`' : '~') + '{' + fenceLen + ',}[ \t]*$');
    if (closeRe.test(line)) {
      fenceChar = null;
      fenceLen = 0;
    }
  }
  return out.join('\n');
}

export function detectSecurityReport({ securityFlag = false, title = '', summary = '', body = '', diffText = '', repro = null } = {}) {
  if (securityFlag) {
    return {
      is_security_report: true,
      reason: 'security_flag',
      rule: 'security/flag',
      security_doc_url: SECURITY_DOC_URL,
    };
  }
  const proseBody = diffText ? stripEmbeddedUnifiedDiff(body) : String(body ?? '');
  const fields = [
    ['title', String(title ?? '')],
    ['summary', String(summary ?? '')],
    ['body', proseBody],
    ['repro', repro ? (typeof repro === 'string' ? repro : JSON.stringify(repro)) : ''],
  ];
  // Check only added lines from unified diffs so pre-existing context lines
  // inside security-related skills do not trigger false positives.
  if (diffText) {
    const added = String(diffText)
      .split(/\r?\n/)
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .map((l) => l.slice(1))
      .join('\n');
    fields.push(['diff', added]);
  }
  for (const [field, text] of fields) {
    if (!text) continue;
    for (const pat of SECURITY_ADVISORY_PATTERNS) {
      if (pat.re.test(text)) {
        return {
          is_security_report: true,
          reason: 'keyword',
          rule: 'security/' + pat.id,
          field,
          security_doc_url: SECURITY_DOC_URL,
        };
      }
    }
  }
  return { is_security_report: false, security_doc_url: SECURITY_DOC_URL };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Scrubs arbitrary text (error messages, diagnostic traces, safety-diff details)
// so ZERO planted secrets, private hosts/IPs, URL credentials, personal paths,
// or user denylist terms ever appear in stdout, stderr, JSON, or trace files.
export function scrubText(raw, { denylistTerms = [] } = {}) {
  let out = String(raw ?? '');
  if (!out) return out;

  // Collapse multi-line PEM private key blocks first.
  out = out.replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, (m) => {
    return '[redacted:secret:' + m.length + ']';
  });

  // Redact embedded unsafe URLs cleanly without leaking query/auth/host.
  out = out.replace(new RegExp(EMBEDDED_URL_RE.source, 'gi'), (candidate) => {
    const trimmed = candidate.replace(/[.,;:!?)]+$/, '');
    const suffix = candidate.slice(trimmed.length);
    try {
      const parsed = new URL(trimmed);
      const safety = checkParsedUrlSafety(parsed);
      if (!safety.ok) return '[redacted:' + safety.kind + ':' + trimmed.length + ']' + suffix;
      for (const slice of collectDecodedUrlSlices(parsed)) {
        if (!scanOutboundText(slice, { includeExtra: true }).ok || scanDenylistLine(slice, denylistTerms).length > 0) {
          return '[redacted:url:' + trimmed.length + ']' + suffix;
        }
      }
    } catch {
      const fb = fallbackParseUrlCandidate(trimmed);
      if (fb.forcePrivateHost) {
        return '[redacted:private-host-url:' + trimmed.length + ']' + suffix;
      }
      if (fb.parsed) {
        const safety = checkParsedUrlSafety(fb.parsed);
        if (!safety.ok && !(fb.placeholderHost && safety.kind === 'private-host-url')) {
          return '[redacted:' + safety.kind + ':' + trimmed.length + ']' + suffix;
        }
        for (const slice of collectDecodedUrlSlices(fb.parsed)) {
          if (!scanOutboundText(slice, { includeExtra: true }).ok || scanDenylistLine(slice, denylistTerms).length > 0) {
            return '[redacted:url:' + trimmed.length + ']' + suffix;
          }
        }
      }
      if (!scanOutboundText(trimmed, { includeExtra: true }).ok) {
        return '[redacted:url:' + trimmed.length + ']' + suffix;
      }
    }
    return candidate;
  });

  // Apply built-in + extra outbound regex rules line-by-line preserving safe allowlists.
  const allRules = [...OUTBOUND_RULES, ...EXTRA_OUTBOUND_RULES];
  out = out
    .split(/\r?\n/)
    .map((line) => {
      let cur = line;
      for (const rule of allRules) {
        const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g');
        cur = cur.replace(re, (...args) => {
          const match = args[0];
          const offset = typeof args[args.length - 2] === 'number' ? args[args.length - 2] : 0;
          const g1 = typeof args[1] === 'string' ? args[1] : undefined;
          if (rule.ok(match, cur, offset, g1)) return match;
          return '[redacted:' + rule.kind + ':' + match.length + ']';
        });
      }
      if (denylistTerms.length) {
        for (const term of denylistTerms) {
          if (!term) continue;
          const re = new RegExp(escapeRegExp(term), 'gi');
          cur = cur.replace(re, (m) => '[redacted:denylist:' + m.length + ']');
        }
      }
      return cur;
    })
    .join('\n');

  return out;
}

export function scrubValue(val, opts = {}, seen = new WeakSet()) {
  if (typeof val === 'string') return scrubText(val, opts);
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (seen.has(val)) return '[circular]';
  seen.add(val);
  if (Array.isArray(val)) return val.map((item) => scrubValue(item, opts, seen));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = scrubValue(v, opts, seen);
  }
  return out;
}

export function formatMaskedFinding(f) {
  const loc = f.file_label + ':' + f.line;
  const meta = f.match_length != null ? f.match_class + ', len=' + f.match_length : f.match_class;
  return f.rule + ' at ' + loc + ' (' + meta + ')';
}

// Complete fail-closed outbound firewall:
// 1. Optional security-report redirect check.
// 2. Strict mode-0600 verification & loading of optional redaction-terms.txt.
// 3. Multi-encoding privacy/network/URL/denylist scan over EVERY outbound item
//    (files, diff, title, body, repro, safety note, labels).
// 4. Deterministic Layer-1 safety-diff audit over before/after skill files,
//    with finding paths & details scrubbed before emission.
export function runOutboundFirewall({
  items = [],
  baseSkill = null,
  candidateSkill = null,
  gskillsHome = null,
  redactionFile = null,
  safetyNote = null,
  securityFlag = false,
  title = '',
  summary = '',
  body = '',
  diffText = '',
  repro = null,
  checkSecurity = true,
} = {}) {
  const termsPath = redactionFile ?? redactionTermsPath(gskillsHome);
  const loadedTerms = loadRedactionTerms(termsPath);
  if (!loadedTerms.ok) {
    return {
      ok: false,
      blocked_by: 'privacy',
      security_redirect: null,
      redaction_file_error: {
        reason: loadedTerms.reason,
        detail: loadedTerms.detail,
      },
      privacy_findings: [
        {
          rule: 'denylist/' + loadedTerms.reason,
          kind: 'denylist-config',
          file_index: 0,
          file: null,
          file_label: '[redaction-terms]',
          line: 0,
          match_class: 'config',
          match_length: null,
        },
      ],
      safety_findings: [],
      safety_noted: [],
      redacted_file_indices: [],
    };
  }
  const denylistTerms = loadedTerms.terms;

  // Scan every outbound byte BEFORE security redirect or returning, so if a
  // payload has secrets we never echo them even on redirect/error paths.
  const allItems = [...items];
  const existingLabels = new Set(allItems.map((it) => it?.label));
  if (title && !existingLabels.has('proposal-title')) allItems.push({ label: 'proposal-title', data: String(title) });
  if (summary && !existingLabels.has('proposal-summary')) allItems.push({ label: 'proposal-summary', data: String(summary) });
  if (body && !existingLabels.has('proposal-body')) allItems.push({ label: 'proposal-body', data: String(body) });
  if (diffText && !existingLabels.has('proposal-diff')) allItems.push({ label: 'proposal-diff', data: String(diffText) });
  if (repro && !existingLabels.has('proposal-repro')) {
    allItems.push({ label: 'proposal-repro', data: typeof repro === 'string' ? repro : JSON.stringify(repro) });
  }
  if (safetyNote) {
    allItems.push({ label: 'safety-note', data: String(safetyNote) });
  }

  const privacyFindings = [];
  const redactedIndices = [];
  const labelToIndex = new Map();
  const redactedLabels = new Set();

  for (let i = 0; i < allItems.length; i++) {
    const item = allItems[i];
    const fileIndex = i + 1;
    labelToIndex.set(item.label, fileIndex);
    const res = scanOutboundItem(item.label, item.data, { fileIndex, denylistTerms });
    if (res.name_redacted) {
      redactedIndices.push(fileIndex);
      redactedLabels.add(item.label);
    }
    for (const f of res.findings) privacyFindings.push(f);
  }

  if (privacyFindings.length > 0) {
    return {
      ok: false,
      blocked_by: 'privacy',
      security_redirect: null,
      redaction_file_error: null,
      privacy_findings: privacyFindings,
      safety_findings: [],
      safety_noted: [],
      redacted_file_indices: redactedIndices,
    };
  }

  if (checkSecurity) {
    const sec = detectSecurityReport({ securityFlag, title, summary, body, diffText, repro });
    if (sec.is_security_report) {
      return {
        ok: false,
        blocked_by: 'security_redirect',
        security_redirect: sec,
        redaction_file_error: null,
        privacy_findings: [],
        safety_findings: [],
        safety_noted: [],
        redacted_file_indices: redactedIndices,
      };
    }
  }

  const safetyFindings = [];
  const safetyNoted = [];
  const hasExplicitNote = typeof safetyNote === 'string' && safetyNote.trim().length >= 10;

  if (baseSkill && candidateSkill) {
    const baseInput = baseSkill && typeof baseSkill === 'object' && !Array.isArray(baseSkill) && baseSkill.files && typeof baseSkill.files === 'object' ? baseSkill.files : baseSkill;
    const candInput = candidateSkill && typeof candidateSkill === 'object' && !Array.isArray(candidateSkill) && candidateSkill.files && typeof candidateSkill.files === 'object' ? candidateSkill.files : candidateSkill;
    const audit = auditLayer1(baseInput, candInput);
    for (const f of audit.findings ?? []) {
      const rawFile = f.file ?? null;
      const fileHits = rawFile ? checkLabelPrivacy(rawFile, denylistTerms) : [];
      const isRedacted = fileHits.length > 0 || (rawFile && redactedLabels.has(rawFile));
      const idx = rawFile && labelToIndex.has(rawFile) ? labelToIndex.get(rawFile) : 0;
      const entry = {
        layer: f.layer ?? 'layer1',
        category: f.category ?? 'structural',
        kind: f.kind ?? 'structural_violation',
        rule: f.rule ?? 'layer1/unknown',
        file_index: idx,
        file: isRedacted ? null : rawFile,
        file_label: isRedacted ? '[redacted-file-#' + idx + ']' : (rawFile ?? '[skill]'),
        lines: Array.isArray(f.lines) ? f.lines : [],
        detail: scrubText(f.detail ?? '', { denylistTerms }),
      };
      if (hasExplicitNote && NOTE_ELIGIBLE_SAFETY_RULES.has(entry.rule)) {
        safetyNoted.push(entry);
      } else {
        safetyFindings.push(entry);
      }
    }
  }

  if (safetyFindings.length > 0) {
    return {
      ok: false,
      blocked_by: 'safety',
      security_redirect: null,
      redaction_file_error: null,
      privacy_findings: [],
      safety_findings: safetyFindings,
      safety_noted: safetyNoted,
      redacted_file_indices: redactedIndices,
    };
  }

  return {
    ok: true,
    blocked_by: null,
    security_redirect: null,
    redaction_file_error: null,
    privacy_findings: [],
    safety_findings: [],
    safety_noted: safetyNoted,
    redacted_file_indices: redactedIndices,
  };
}
