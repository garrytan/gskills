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

const SIGNED_PARAM = /^(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig|token|access[_-]?token|auth|api[_-]?key|apikey|key|password|secret)$/i;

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

export function redactUrlForError(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? '').trim());
    const safeOrigin = `${u.protocol}//${u.host}`;
    if (!scanOutboundText(safeOrigin).ok) return '[redacted-url]';
    const pathPart = u.pathname && scanOutboundText(u.pathname).ok ? u.pathname : '/[redacted]';
    const suffix = u.username || u.password || u.search || u.hash ? ' [redacted]' : '';
    return `${safeOrigin}${pathPart}${suffix}`;
  } catch {
    return '[malformed-url]';
  }
}

export function scanOutboundText(text) {
  const input = String(text ?? '');
  const findings = [];
  const lines = input.split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const rule of OUTBOUND_RULES) {
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(line))) {
        if (!rule.ok(match[0], line, match.index, match[1])) {
          findings.push({ kind: rule.kind, label: rule.label, line: idx + 1 });
          break;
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
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URLs with embedded credentials are refused' };
  }
  for (const key of parsed.searchParams.keys()) {
    if (SIGNED_PARAM.test(key)) {
      return { ok: false, reason: `signed or credential query parameter "${key}" is refused` };
    }
  }
  if (isPrivateHostname(parsed.hostname)) {
    return { ok: false, reason: 'loopback, private-network, and local hostnames are refused' };
  }
  const scan = scanOutboundText(parsed.href);
  if (!scan.ok) {
    const kinds = [...new Set(scan.findings.map((f) => f.kind))].join(', ');
    return { ok: false, reason: `URL contains sensitive or restricted data (${kinds})` };
  }
  return { ok: true, url: parsed.href };
}

export function validateSourceLicense(source) {
  const cls = typeof source?.license_class === 'string' ? source.license_class.trim() : '';
  if (!ALLOWED_LICENSE_CLASS_SET.has(cls)) {
    return {
      ok: false,
      reason: 'non_permissive',
      detail: `license_class "${cls || '(missing)'}" is not in the positive allowlist (${ALLOWED_LICENSE_CLASSES.join(', ')})`,
    };
  }
  if (source?.spdx !== undefined && source?.spdx !== null && String(source.spdx).trim() !== '') {
    const spdx = String(source.spdx).trim();
    if (!ALLOWED_PERMISSIVE_SPDX_SET.has(spdx)) {
      return {
        ok: false,
        reason: 'non_permissive',
        detail: `spdx "${spdx}" is not in the positive permissive SPDX allowlist`,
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
