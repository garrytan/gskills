import fs from 'node:fs';
import path from 'node:path';
import {
  isPrivateHostname,
  redactUrlForError,
  safeDecodeUrlComponent,
  scanOutboundText,
  validateSourceUrl,
} from '../../lib/outbound-firewall.mjs';
import { ResearchError } from './errors.mjs';

export {
  isPrivateHostname,
  redactUrlForError,
  safeDecodeUrlComponent,
  scanOutboundText,
  validateSourceUrl,
};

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
