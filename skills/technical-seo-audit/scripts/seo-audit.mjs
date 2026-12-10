#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchPage, htmlToText } from "../../../lib/fetch-page.mjs";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  sanitizeUrlForReport as sharedSanitizeUrlForReport,
  schemaError as makeSchemaError,
  scrubSecrets,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

export const SKILL = "technical-seo-audit";
export const PREFIX = "SEO";

function schemaError(pointer, expected, received, opts = {}) {
  return makeSchemaError({ ...opts, pointer, expected, received });
}


export const DEFAULT_CONFIG = Object.freeze({
  min_title_chars: 15,
  max_title_chars: 60,
  min_description_chars: 50,
  max_description_chars: 160,
  min_word_count: 150,
  max_sitemap_urls: 50000,
  max_bytes: 2 * 1024 * 1024,
  timeout_ms: 15000,
});

const SEVERITY_RANK = Object.freeze({
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

const BCP47_RE = /^(?:x-default|[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?)$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

const SCHEMA_REQUIRED_FIELDS = Object.freeze({
  Article: ["headline", "author"],
  BlogPosting: ["headline", "author"],
  NewsArticle: ["headline", "datePublished"],
  Product: ["name", "offers"],
  FAQPage: ["mainEntity"],
  BreadcrumbList: ["itemListElement"],
  Organization: ["name", "url"],
  WebSite: ["name", "url"],
});

const USAGE =
  "usage: node skills/technical-seo-audit/scripts/seo-audit.mjs [<file.html|https://url>] [--url <url>] [--html <file>] [--base-url <url>] [--robots <file>] [--sitemap <file>] [--check-crawl-files] [--allow-cross-site] [--max-bytes <n>] [--timeout-ms <n>] [--accept <header>] [--json] [--fail-on critical|high|medium|low|none] [--disable <rule-id>] [--config <json|file>] [--out <path> [--force]] [--selftest]";

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function parseAttributes(attrText) {
  const attrs = Object.create(null);
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const m of String(attrText || "").matchAll(re)) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ""));
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function extractTags(html, tagName) {
  const out = [];
  const re = new RegExp("<" + tagName + "\\b([^>]*)>([\\s\\S]*?)<\\/" + tagName + ">", "gi");
  for (const m of html.matchAll(re)) {
    out.push({ attrs: parseAttributes(m[1]), inner: m[2], text: decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() });
  }
  return out;
}

function extractVoidTags(html, tagName) {
  const out = [];
  const re = new RegExp("<" + tagName + "\\b([^>]*?)\\/?>", "gi");
  for (const m of html.matchAll(re)) {
    out.push({ attrs: parseAttributes(m[1]), raw: m[0] });
  }
  return out;
}

function isAbsoluteHttpUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function scrubUserinfoText(raw) {
  return scrubSecrets(String(raw ?? "").replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+@)/gi, "$1[REDACTED]@"));
}

export function sanitizeUrlForReport(raw) {
  return sharedSanitizeUrlForReport(raw);
}

function normalizeUrlForCompare(raw) {
  try {
    const u = new URL(String(raw).trim());
    u.username = "";
    u.password = "";
    u.hash = "";
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.slice(0, -1);
    return u.href;
  } catch {
    return String(raw || "").trim();
  }
}

function parseConfigOption(raw) {
  if (!raw) return { ...DEFAULT_CONFIG };
  let parsed;
  try {
    const trimmed = String(raw).trim();
    if (trimmed.startsWith("{")) parsed = JSON.parse(trimmed);
    else if (existsSync(trimmed)) {
      const realCfg = realpathSync(resolve(trimmed));
      const cst = lstatSync(realCfg);
      if (!cst.isFile() || cst.size > 1024 * 1024) throw new Error("config must be a regular JSON file <= 1 MiB");
      parsed = JSON.parse(readFileSync(realCfg, "utf8"));
    }
    else throw new Error("config must be a JSON object string or existing JSON file path");
  } catch (err) {
    throw new SkillError(
      makeErrorCode(PREFIX, "CONFIG_INVALID"),
      "Invalid --config value: " + (err?.message || "parse error"),
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass a valid JSON object string or path to a JSON config file.",
      },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new SkillError(
      makeErrorCode(PREFIX, "CONFIG_INVALID"),
      "--config must decode to a JSON object.",
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: 'Wrap overrides in a JSON object, e.g. {"max_title_chars": 65}.',
      },
    );
  }
  const merged = { ...DEFAULT_CONFIG };
  for (const [k, v] of Object.entries(parsed)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, k)) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw schemaError("/config/" + k, "finite number", typeof v, { skill: SKILL, prefix: PREFIX });
    }
    merged[k] = v;
  }
  return merged;
}

function parseFailOn(raw) {
  const value = String(raw ?? "high").trim().toLowerCase();
  if (value === "none") return null;
  if (!Object.hasOwn(SEVERITY_RANK, value)) {
    throw new SkillError(
      makeErrorCode(PREFIX, "USAGE"),
      "Invalid --fail-on level: " + value,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass --fail-on critical|high|medium|low|none.",
      },
    );
  }
  return value;
}

function expandDisabled(rawList) {
  const out = new Set();
  for (const entry of rawList || []) {
    for (const part of String(entry).split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.add(trimmed);
    }
  }
  return out;
}

function robotsRuleMatches(path, pattern) {
  if (!pattern) return false;
  const anchoredEnd = pattern.endsWith("$");
  const core = anchoredEnd ? pattern.slice(0, -1) : pattern;
  let pi = 0;
  let ti = 0;
  let starPi = -1;
  let starTi = 0;
  while (ti < path.length) {
    if (pi < core.length && core[pi] === "*") {
      starPi = pi++;
      starTi = ti;
    } else if (pi < core.length && core[pi] === path[ti]) {
      pi++;
      ti++;
    } else if (pi === core.length && !anchoredEnd) {
      return true;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      ti = ++starTi;
    } else {
      return false;
    }
  }
  while (pi < core.length && core[pi] === "*") pi++;
  return pi === core.length;
}

export function lintRobotsTxt(robotsText, { targetPath = null, disabled = new Set(), skipBlocksAll = false } = {}) {
  const findings = [];
  const add = (rule_id, severity, message, details = {}) => {
    if (!disabled.has(rule_id)) findings.push({ rule_id, severity, area: "robots", message, ...details });
  };
  const lines = String(robotsText || "").split(/\r?\n/);
  const groups = [];
  let current = null;
  const sitemaps = [];
  let orphanRuleFound = false;

  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].replace(/#.*$/, "").trim();
    if (!clean) continue;
    const colon = clean.indexOf(":");
    if (colon < 0) continue;
    const key = clean.slice(0, colon).trim().toLowerCase();
    const val = clean.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!current || current.rules.length > 0) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(val.toLowerCase());
    } else if (key === "disallow" || key === "allow") {
      if (!current) {
        if (!orphanRuleFound) {
          orphanRuleFound = true;
          add("seo/robots-directive-before-agent", "medium", "robots.txt has '" + key + "' directive on line " + (i + 1) + " before any User-agent.", { line: i + 1 });
        }
        continue;
      }
      current.rules.push({ type: key, pattern: val, line: i + 1 });
    } else if (key === "sitemap") {
      const safeVal = sanitizeUrlForReport(val);
      sitemaps.push(safeVal);
      if (!isAbsoluteHttpUrl(val)) {
        add("seo/robots-invalid-sitemap-url", "medium", "Sitemap directive on line " + (i + 1) + " is not an absolute http(s) URL: " + safeVal, { line: i + 1, value: safeVal });
      }
    }
  }

  const starGroups = groups.filter((g) => g.agents.includes("*"));
  const starRules = starGroups.flatMap((g) => g.rules);
  const pickWinningRule = (candidatePath) => {
    let best = null;
    for (const r of starRules) {
      if (!r.pattern) continue;
      if (!robotsRuleMatches(candidatePath, r.pattern)) continue;
      if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.type === "allow")) {
        best = r;
      }
    }
    return best;
  };
  const hasRootDisallow = starRules.some((r) => r.type === "disallow" && (r.pattern === "/" || r.pattern === "/*"));
  let hasEffectiveAllow = false;
  if (hasRootDisallow && !skipBlocksAll) {
    const disallowBuckets = new Map();
    const addBucket = (k, rule) => {
      let list = disallowBuckets.get(k);
      if (!list) { list = []; disallowBuckets.set(k, list); }
      list.push(rule);
    };
    for (const r of starRules) {
      if (r.type !== "disallow" || !r.pattern) continue;
      const lit = r.pattern.split(/[*$]/)[0];
      const key = lit.length >= 2 ? lit.slice(0, Math.min(lit.length, 4)) : "*";
      addBucket(key, r);
    }
    const MAX_DISALLOW_CHECKS = 20_000;
    let checks = 0;
    let budgetExceeded = false;
    const isShadowed = (probe, allowLen) => {
      const keys = ["*"];
      for (let len = 2; len <= Math.min(4, probe.length); len += 1) keys.push(probe.slice(0, len));
      for (const k of keys) {
        const bucket = disallowBuckets.get(k);
        if (!bucket) continue;
        for (const d of bucket) {
          if (d.pattern.length <= allowLen) continue;
          checks += 1;
          if (checks > MAX_DISALLOW_CHECKS) { budgetExceeded = true; return true; }
          if (robotsRuleMatches(probe, d.pattern)) return true;
        }
      }
      return false;
    };
    for (const r of starRules) {
      if (r.type !== "allow" || !r.pattern) continue;
      const base = r.pattern.replace(/\$$/, "").replace(/\*/g, "");
      if (!base) continue;
      const probes = [base];
      if (!r.pattern.endsWith("$")) {
        probes.push((base.endsWith("/") ? base : base + "/") + "gskills-probe");
        if (!base.endsWith("/")) probes.push(base + "-gskills-probe");
      }
      if (r.pattern.includes("*")) {
        const wild = r.pattern.replace(/\$$/, "").replace(/\*/g, "gskills-probe");
        if (wild && !probes.includes(wild)) probes.push(wild);
      }
      if (probes.some((p) => robotsRuleMatches(p, r.pattern) && !isShadowed(p, r.pattern.length))) {
        hasEffectiveAllow = true;
        break;
      }
      if (budgetExceeded) {
        add("seo/robots-analysis-truncated", "medium", "robots.txt Allow/Disallow coverage check hit the " + MAX_DISALLOW_CHECKS + "-comparison safety limit; treating root Disallow as active.", { limit: MAX_DISALLOW_CHECKS });
        break;
      }
    }
  }
  const blocksAll = hasRootDisallow && !hasEffectiveAllow;
  if (blocksAll) {
    add("seo/robots-disallow-all", "critical", "robots.txt blocks all crawlers (User-agent: * with Disallow: /).");
  }
  if (sitemaps.length === 0) {
    add("seo/robots-missing-sitemap", "low", "robots.txt does not declare a Sitemap: URL.");
  }

  let targetBlocked = false;
  if (targetPath && starRules.length > 0) {
    const best = pickWinningRule(targetPath);
    if (best && best.type === "disallow") {
      targetBlocked = true;
      const safePath = sanitizeUrlForReport(targetPath);
      const safeRule = sanitizeUrlForReport(best.pattern);
      add("seo/robots-target-blocked", "high", "Target path '" + safePath + "' is blocked by robots.txt rule Disallow: " + safeRule + ".", { path: safePath, rule: safeRule });
    }
  }

  return {
    groups_count: groups.length,
    sitemaps,
    blocks_all: blocksAll,
    target_blocked: targetBlocked,
    findings,
  };
}

export function lintSitemapXml(xmlText, { config = DEFAULT_CONFIG, canonicalUrl = null, disabled = new Set() } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const findings = [];
  const add = (rule_id, severity, message, details = {}) => {
    if (!disabled.has(rule_id)) findings.push({ rule_id, severity, area: "sitemap", message, ...details });
  };

  const raw = String(xmlText || "");
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(raw)) {
    add("seo/sitemap-unsafe-xml", "critical", "Sitemap XML contains disallowed <!DOCTYPE or <!ENTITY declaration.");
    return { kind: "refused", url_count: 0, urls: [], findings };
  }

  const isUrlset = /<urlset\b[^>]*>[\s\S]*<\/urlset>/i.test(raw);
  const isIndex = /<sitemapindex\b[^>]*>[\s\S]*<\/sitemapindex>/i.test(raw);
  if (!isUrlset && !isIndex) {
    add("seo/sitemap-malformed-xml", "high", "Sitemap XML is missing a well-formed <urlset>...</urlset> or <sitemapindex>...</sitemapindex> root element.");
    return { kind: "malformed", url_count: 0, urls: [], findings };
  }

  const entryTag = isUrlset ? "url" : "sitemap";
  const entries = extractTags(raw, entryTag);
  const locs = [];
  const seen = new Set();
  let duplicates = 0;
  let invalidUrls = 0;
  let invalidLastmod = 0;
  let invalidPriority = 0;

  for (const entry of entries) {
    const loc = extractTags(entry.inner, "loc")[0]?.text || "";
    if (!loc || !isAbsoluteHttpUrl(loc)) {
      invalidUrls++;
    } else {
      const norm = normalizeUrlForCompare(loc);
      if (seen.has(norm)) duplicates++;
      seen.add(norm);
      locs.push(sanitizeUrlForReport(loc));
    }
    const lastmod = extractTags(entry.inner, "lastmod")[0]?.text;
    if (lastmod && !ISO_DATE_RE.test(lastmod)) invalidLastmod++;
    const prio = extractTags(entry.inner, "priority")[0]?.text;
    if (prio !== undefined && prio !== "") {
      const n = Number(prio);
      if (!Number.isFinite(n) || n < 0 || n > 1) invalidPriority++;
    }
  }

  if (entries.length === 0 || locs.length === 0) {
    add("seo/sitemap-empty", "high", "Sitemap contains zero valid <loc> URLs.");
  }
  if (entries.length > cfg.max_sitemap_urls) {
    add("seo/sitemap-exceeds-limit", "high", "Sitemap has " + entries.length + " URLs (> protocol limit of " + cfg.max_sitemap_urls + ").", { count: entries.length });
  }
  if (invalidUrls > 0) {
    add("seo/sitemap-relative-or-invalid-url", "high", invalidUrls + " sitemap <loc> entry/entries are missing or not absolute http(s) URLs.", { count: invalidUrls });
  }
  if (duplicates > 0) {
    add("seo/sitemap-duplicate-url", "medium", duplicates + " duplicate <loc> URL(s) detected in sitemap.", { count: duplicates });
  }
  if (invalidLastmod > 0) {
    add("seo/sitemap-invalid-lastmod", "low", invalidLastmod + " <lastmod> timestamp(s) are not valid ISO-8601 dates.", { count: invalidLastmod });
  }
  if (invalidPriority > 0) {
    add("seo/sitemap-invalid-priority", "low", invalidPriority + " <priority> value(s) fall outside [0.0, 1.0].", { count: invalidPriority });
  }
  if (isUrlset && canonicalUrl && isAbsoluteHttpUrl(canonicalUrl) && !seen.has(normalizeUrlForCompare(canonicalUrl))) {
    const safeCanonical = sanitizeUrlForReport(canonicalUrl);
    add("seo/sitemap-canonical-missing", "low", "Page canonical URL (" + safeCanonical + ") is not listed in sitemap.xml.", { canonical: safeCanonical });
  }

  return {
    kind: isUrlset ? "urlset" : "sitemapindex",
    url_count: locs.length,
    sample_urls: locs.slice(0, 10),
    findings,
  };
}

export function lintHtmlSeo(htmlInput, { pageUrl = null, config = DEFAULT_CONFIG, disabled = new Set() } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const html = String(htmlInput || "").replace(/<!--[\s\S]*?-->/g, " ");
  const findings = [];
  const add = (rule_id, severity, area, message, details = {}) => {
    if (!disabled.has(rule_id)) findings.push({ rule_id, severity, area, message, ...details });
  };

  const htmlTag = extractVoidTags(html, "html")[0];
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  const headHtml = headMatch ? headMatch[1] : html;
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const bodyHtml = bodyMatch ? bodyMatch[1] : html;

  // Title & meta hygiene
  const titles = extractTags(headHtml, "title");
  const titleText = titles[0]?.text || "";
  if (titles.length === 0 || !titleText) {
    add("seo/missing-title", "high", "meta", "Missing non-empty <title> element.");
  } else {
    if (titles.length > 1) add("seo/duplicate-title-tag", "medium", "meta", "Found " + titles.length + " <title> tags.", { count: titles.length });
    if (titleText.length < cfg.min_title_chars || titleText.length > cfg.max_title_chars) {
      add("seo/title-length", "medium", "meta", "<title> length is " + titleText.length + " chars (target " + cfg.min_title_chars + ".." + cfg.max_title_chars + ").", { length: titleText.length });
    }
  }

  const metas = extractVoidTags(headHtml, "meta");
  const metaByName = (n) => metas.find((m) => (m.attrs.name || "").toLowerCase() === n);
  const metaByProp = (p) => metas.find((m) => (m.attrs.property || "").toLowerCase() === p);

  const descMeta = metaByName("description");
  const descText = (descMeta?.attrs?.content || "").trim();
  if (!descText) {
    add("seo/missing-meta-description", "medium", "meta", 'Missing non-empty <meta name="description">.');
  } else if (descText.length < cfg.min_description_chars || descText.length > cfg.max_description_chars) {
    add("seo/meta-description-length", "low", "meta", "Meta description length is " + descText.length + " chars (target " + cfg.min_description_chars + ".." + cfg.max_description_chars + ").", { length: descText.length });
  }

  const viewportMeta = metaByName("viewport");
  if (!viewportMeta || !/width\s*=\s*device-width/i.test(viewportMeta.attrs.content || "")) {
    add("seo/missing-viewport", "high", "meta", 'Missing mobile <meta name="viewport" content="width=device-width, initial-scale=1">.');
  }
  const hasCharset = metas.some((m) => Boolean(m.attrs.charset) || ((m.attrs["http-equiv"] || "").toLowerCase() === "content-type" && /charset=/i.test(m.attrs.content || "")));
  if (!hasCharset) add("seo/missing-charset", "low", "meta", 'Missing <meta charset="utf-8"> declaration.');

  const lang = (htmlTag?.attrs?.lang || "").trim();
  if (!lang) add("seo/missing-html-lang", "medium", "meta", 'Root <html> element lacks a lang attribute.');

  const robotsMetas = metas.filter((m) => /^(?:robots|googlebot|bingbot|googlebot-news)$/i.test((m.attrs.name || "").trim()));
  const noindexMetas = robotsMetas.filter((m) => /\bnoindex\b/i.test(m.attrs.content || ""));
  const hasNoindex = noindexMetas.length > 0;
  for (const nm of noindexMetas) {
    const crawler = (nm.attrs.name || "robots").trim().toLowerCase();
    add("seo/noindex-detected", "high", "indexability", "Page declares " + crawler + ' "noindex" directive (' + nm.attrs.content + ").", { crawler, content: nm.attrs.content });
  }

  const missingOg = ["og:title", "og:description", "og:image"].filter((p) => !metaByProp(p)?.attrs?.content?.trim());
  if (missingOg.length > 0) {
    add("seo/open-graph-incomplete", "low", "social_meta", "Missing Open Graph tags: " + missingOg.join(", ") + ".", { missing: missingOg });
  }
  if (!metaByName("twitter:card")?.attrs?.content?.trim()) {
    add("seo/twitter-card-missing", "low", "social_meta", 'Missing <meta name="twitter:card"> tag.');
  }

  // Canonicals
  const links = extractVoidTags(headHtml, "link");
  const canonicals = links.filter((l) => (l.attrs.rel || "").toLowerCase().split(/\s+/).includes("canonical"));
  const canonicalHref = (canonicals[0]?.attrs?.href || "").trim() || null;

  if (canonicals.length === 0) {
    add("seo/missing-canonical", "medium", "canonical", 'Missing <link rel="canonical"> tag.');
  } else {
    if (canonicals.length > 1) {
      add("seo/multiple-canonicals", "high", "canonical", "Page declares " + canonicals.length + " canonical link tags.", { count: canonicals.length });
    }
    const safeCanonicalHref = canonicalHref ? sanitizeUrlForReport(canonicalHref) : canonicalHref;
    const safePageUrl = pageUrl ? sanitizeUrlForReport(pageUrl) : pageUrl;
    if (!isAbsoluteHttpUrl(canonicalHref)) {
      add("seo/relative-canonical", "high", "canonical", "Canonical URL must be an absolute http(s) URL, got: " + String(safeCanonicalHref || "(empty)") + ".", { href: safeCanonicalHref });
    } else if (pageUrl && pageUrl.startsWith("https://") && canonicalHref.startsWith("http://")) {
      add("seo/canonical-http-downgrade", "medium", "canonical", "HTTPS page points canonical to insecure http:// URL (" + safeCanonicalHref + ").", { href: safeCanonicalHref });
    }
    if (hasNoindex && canonicalHref && pageUrl && normalizeUrlForCompare(canonicalHref) !== normalizeUrlForCompare(pageUrl)) {
      add("seo/canonical-noindex-conflict", "high", "canonical", "Page mixes robots noindex with a cross-URL canonical (" + safeCanonicalHref + ").", { canonical: safeCanonicalHref, page_url: safePageUrl });
    }
  }

  // Hreflang
  const alternates = links.filter(
    (l) => (l.attrs.rel || "").toLowerCase().split(/\s+/).includes("alternate") && Boolean(l.attrs.hreflang),
  );
  const hreflangEntries = [];
  if (alternates.length > 0) {
    const seenLocales = new Map();
    let hasXDefault = false;
    let hasSelf = false;
    const selfRef = canonicalHref && isAbsoluteHttpUrl(canonicalHref) ? normalizeUrlForCompare(canonicalHref) : (pageUrl ? normalizeUrlForCompare(pageUrl) : null);

    for (const alt of alternates) {
      const code = (alt.attrs.hreflang || "").trim();
      const href = (alt.attrs.href || "").trim();
      hreflangEntries.push({ hreflang: code, href });
      if (code.toLowerCase() === "x-default") hasXDefault = true;
      if (!BCP47_RE.test(code)) {
        add("seo/invalid-hreflang-code", "high", "hreflang", "Invalid hreflang code: " + code, { hreflang: code });
      }
      const safeHref = sanitizeUrlForReport(href);
      if (!isAbsoluteHttpUrl(href)) {
        add("seo/hreflang-relative-url", "high", "hreflang", "hreflang='" + code + "' uses non-absolute URL: " + safeHref, { hreflang: code, href: safeHref });
      } else if (selfRef && normalizeUrlForCompare(href) === selfRef) {
        hasSelf = true;
      }
      const key = code.toLowerCase();
      if (seenLocales.has(key) && seenLocales.get(key) !== href) {
        add("seo/hreflang-duplicate-locale", "high", "hreflang", "Duplicate hreflang='" + code + "' points to multiple URLs.", { hreflang: code });
      }
      seenLocales.set(key, href);
    }
    if (selfRef && !hasSelf) {
      add("seo/hreflang-missing-self", "medium", "hreflang", "Hreflang set does not include a self-referencing entry for " + sanitizeUrlForReport(selfRef) + ".");
    }
    if (seenLocales.size >= 2 && !hasXDefault) {
      add("seo/hreflang-missing-x-default", "low", "hreflang", "Multi-locale hreflang cluster is missing an x-default fallback.");
    }
  }

  // Structured data (JSON-LD)
  const ldScripts = extractTags(html, "script").filter((s) => (s.attrs.type || "").toLowerCase().includes("ld+json"));
  const structuredTypes = [];
  for (let i = 0; i < ldScripts.length; i++) {
    let parsed;
    try {
      parsed = JSON.parse(ldScripts[i].inner);
    } catch (err) {
      add("seo/jsonld-invalid-json", "high", "structured_data", "JSON-LD block #" + (i + 1) + " failed JSON parsing: " + (err?.message || "syntax error"), { block_index: i });
      continue;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const root of items) {
      if (!isPlainObject(root)) continue;
      const ctx = root["@context"];
      if (!ctx || (typeof ctx === "string" && !/schema\.org/i.test(ctx))) {
        add("seo/jsonld-missing-context", "medium", "structured_data", "JSON-LD block #" + (i + 1) + " is missing a schema.org @context.", { block_index: i });
      }
      const entities = Array.isArray(root["@graph"]) ? root["@graph"] : [root];
      for (const ent of entities) {
        if (!isPlainObject(ent)) continue;
        const typeVal = ent["@type"];
        const types = Array.isArray(typeVal) ? typeVal : (typeVal ? [typeVal] : []);
        if (types.length === 0) {
          add("seo/jsonld-missing-type", "high", "structured_data", "JSON-LD entity in block #" + (i + 1) + " is missing @type.", { block_index: i });
          continue;
        }
        for (const t of types) {
          structuredTypes.push(t);
          if (Object.hasOwn(SCHEMA_REQUIRED_FIELDS, t)) {
            const missing = SCHEMA_REQUIRED_FIELDS[t].filter((f) => ent[f] === undefined || ent[f] === null || ent[f] === "");
            if (missing.length > 0) {
              add("seo/jsonld-missing-required-fields", "medium", "structured_data", "JSON-LD @type=" + t + " is missing recommended fields: " + missing.join(", ") + ".", { type: t, missing });
            }
          }
        }
      }
    }
  }

  // Headings, images, links, word count
  const h1s = extractTags(bodyHtml, "h1");
  if (h1s.length === 0) add("seo/missing-h1", "high", "content", "Page body has no <h1> heading.");
  else if (h1s.length > 1) add("seo/multiple-h1", "medium", "content", "Page body has " + h1s.length + " <h1> headings.", { count: h1s.length });

  const headingLevels = [...bodyHtml.matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
  for (let i = 1; i < headingLevels.length; i++) {
    if (headingLevels[i] - headingLevels[i - 1] > 1) {
      add("seo/heading-hierarchy-skip", "low", "content", "Heading hierarchy jumps from <h" + headingLevels[i - 1] + "> to <h" + headingLevels[i] + ">.", { from: headingLevels[i - 1], to: headingLevels[i] });
      break;
    }
  }

  const imgs = extractVoidTags(bodyHtml, "img");
  const missingAlt = imgs.filter((img) => !Object.hasOwn(img.attrs, "alt")).length;
  if (missingAlt > 0) {
    add("seo/image-missing-alt", "medium", "content", missingAlt + " <img> element(s) are missing alt attributes.", { count: missingAlt });
  }

  const anchors = extractTags(bodyHtml, "a");
  const badHrefs = anchors.filter((a) => {
    const h = (a.attrs.href || "").trim().toLowerCase();
    return h === "" || h === "#" || h.startsWith("javascript:");
  }).length;
  if (badHrefs > 0) {
    add("seo/empty-anchor-href", "low", "links", badHrefs + " <a> element(s) have empty, '#', or javascript: hrefs.", { count: badHrefs });
  }

  let pageHost = null;
  if (pageUrl && isAbsoluteHttpUrl(pageUrl)) {
    try { pageHost = new URL(pageUrl).hostname.toLowerCase(); } catch {}
  }
  const internalNofollow = anchors.filter((a) => {
    const rels = (a.attrs.rel || "").toLowerCase().split(/\s+/);
    if (!rels.includes("nofollow")) return false;
    const h = (a.attrs.href || "").trim();
    if (!h || h.startsWith("#") || h.startsWith("javascript:") || h.startsWith("mailto:")) return false;
    if (h.startsWith("/") && !h.startsWith("//")) return true;
    if (pageHost && isAbsoluteHttpUrl(h)) {
      try { return new URL(h).hostname.toLowerCase() === pageHost; } catch { return false; }
    }
    return false;
  }).length;
  if (internalNofollow > 0) {
    add("seo/internal-link-nofollow", "medium", "links", internalNofollow + " internal <a> link(s) carry rel=\"nofollow\", restricting internal crawl equity.", { count: internalNofollow });
  }

  const bodyText = htmlToText(bodyHtml);
  const wordCount = (bodyText.match(/[A-Za-z0-9]+/g) || []).length;
  if (wordCount < cfg.min_word_count) {
    add("seo/thin-content", "medium", "content", "Visible page text is only " + wordCount + " words (< " + cfg.min_word_count + ").", { word_count: wordCount, min_word_count: cfg.min_word_count });
  }

  return {
    title: titleText || null,
    meta_description: descText || null,
    lang: lang || null,
    canonical: canonicalHref ? sanitizeUrlForReport(canonicalHref) : null,
    noindex: hasNoindex,
    hreflang_count: hreflangEntries.length,
    jsonld_types: structuredTypes,
    h1_count: h1s.length,
    image_count: imgs.length,
    word_count: wordCount,
    findings,
  };
}

async function fetchSafeResource(url, { allowCrossSite, maxBytes, timeoutMs, accept, lookup, fetchImpl, minTextChars = 50 }) {
  const safeUrl = sanitizeUrlForReport(url);
  try {
    const parsed = new URL(String(url || "").trim());
    if (parsed.username || parsed.password) {
      throw new SkillError(
        makeErrorCode(PREFIX, "UNSAFE_URL"),
        "Refused URL with embedded credentials: " + safeUrl,
        {
          skill: SKILL,
          exitCode: EXIT_CODES.USAGE,
          side_effects: "none",
          retries_safe: 0,
          fix: "Remove embedded username/password credentials from the target URL and rerun.",
          context: { url: safeUrl },
        },
      );
    }
  } catch (err) {
    if (err instanceof SkillError) throw err;
  }
  const res = await fetchPage(url, {
    allowCrossSite,
    maxBytes,
    timeoutMs,
    accept,
    minTextChars,
    lookup,
    fetchImpl,
  });
  if (!res.ok) {
    const safeDetail = res.detail ? scrubUserinfoText(res.detail) : safeUrl;
    const safeRedirect = res.redirectTo ? sanitizeUrlForReport(res.redirectTo) : null;
    if (res.blocked && res.reason === "internal-address") {
      throw new SkillError(
        makeErrorCode(PREFIX, "SSRF_BLOCKED"),
        "Refused internal/private target address: " + safeDetail,
        {
          skill: SKILL,
          exitCode: EXIT_CODES.USAGE,
          side_effects: "none",
          retries_safe: 0,
          fix: "Audit a public http(s) URL or save the HTML locally and run offline mode.",
          context: { url: safeUrl, reason: res.reason },
        },
      );
    }
    if (res.blocked) {
      throw new SkillError(
        makeErrorCode(PREFIX, "FETCH_BLOCKED"),
        "Target refused or gated fetch (" + res.reason + "): " + safeDetail,
        {
          skill: SKILL,
          exitCode: EXIT_CODES.UNAVAILABLE,
          side_effects: "none",
          retries_safe: res.reason === "rate-limited" ? 1 : 0,
          fix: "Audit a locally saved HTML snapshot (--html <file>) instead of retrying gated endpoints.",
          context: { url: safeUrl, status: res.status ?? null, reason: res.reason },
        },
      );
    }
    throw new SkillError(
      makeErrorCode(PREFIX, "FETCH_FAILED"),
      "Failed to fetch URL (" + safeUrl + "): " + scrubUserinfoText(res.error || "request failed"),
      {
        skill: SKILL,
        exitCode: EXIT_CODES.RUNTIME,
        side_effects: "none",
        retries_safe: 1,
        fix: "Verify URL reachability, redirect policy (--allow-cross-site), or audit a local file.",
        context: { url: safeUrl, status: res.status ?? null, redirectTo: safeRedirect },
      },
    );
  }
  return res;
}

export async function auditSeo({
  url = null,
  html = null,
  baseUrl = null,
  robotsText = null,
  sitemapText = null,
  checkCrawlFiles = false,
  allowCrossSite = false,
  maxBytes,
  timeoutMs,
  accept,
  config = DEFAULT_CONFIG,
  disabled = new Set(),
  lookup,
  fetchImpl,
} = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const effectiveMaxBytes = maxBytes ?? cfg.max_bytes;
  const effectiveTimeoutMs = timeoutMs ?? cfg.timeout_ms;

  let resolvedUrl = url || baseUrl || null;
  let htmlSource = html;
  let fetchMeta = null;

  if (url && !htmlSource) {
    const pageRes = await fetchSafeResource(url, {
      allowCrossSite,
      maxBytes: effectiveMaxBytes,
      timeoutMs: effectiveTimeoutMs,
      accept: accept || "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
      minTextChars: 50,
      lookup,
      fetchImpl,
    });
    htmlSource = pageRes.body;
    resolvedUrl = pageRes.url || url;
    fetchMeta = {
      requested_url: sanitizeUrlForReport(url),
      final_url: sanitizeUrlForReport(resolvedUrl),
      status: pageRes.status,
      content_type: pageRes.contentType,
      truncated: pageRes.truncated,
    };
  }

  let robotsSource = robotsText;
  let sitemapSource = sitemapText;
  const crawlFetches = {};

  if (url && checkCrawlFiles) {
    const origin = new URL(resolvedUrl || url).origin;
    if (robotsSource === null || robotsSource === undefined) {
      const rRes = await fetchPage(origin + "/robots.txt", {
        allowCrossSite,
        maxBytes: Math.min(effectiveMaxBytes, 512 * 1024),
        timeoutMs: effectiveTimeoutMs,
        accept: "text/plain,*/*;q=0.1",
        minTextChars: 0,
        lookup,
        fetchImpl,
      });
      crawlFetches.robots = { ok: rRes.ok, status: rRes.status ?? null, url: origin + "/robots.txt" };
      if (rRes.ok) robotsSource = rRes.body;
    }
    if (sitemapSource === null || sitemapSource === undefined) {
      const sRes = await fetchPage(origin + "/sitemap.xml", {
        allowCrossSite,
        maxBytes: effectiveMaxBytes,
        timeoutMs: effectiveTimeoutMs,
        accept: "application/xml,text/xml,*/*;q=0.1",
        minTextChars: 0,
        lookup,
        fetchImpl,
      });
      crawlFetches.sitemap = { ok: sRes.ok, status: sRes.status ?? null, url: origin + "/sitemap.xml" };
      if (sRes.ok) sitemapSource = sRes.body;
    }
  }

  if (htmlSource == null && robotsSource == null && sitemapSource == null) {
    throw new SkillError(
      makeErrorCode(PREFIX, "USAGE"),
      "Provide an HTML file, --url, --robots, or --sitemap input.",
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Run: " + USAGE,
      },
    );
  }

  const allFindings = [];
  let pageReport = null;
  if (htmlSource != null) {
    pageReport = lintHtmlSeo(htmlSource, { pageUrl: resolvedUrl, config: cfg, disabled });
    allFindings.push(...pageReport.findings);
  }

  let robotsReport = null;
  if (robotsSource != null) {
    let targetPath = null;
    if (resolvedUrl && isAbsoluteHttpUrl(resolvedUrl)) {
      const u = new URL(resolvedUrl);
      targetPath = u.pathname + u.search;
    }
    robotsReport = lintRobotsTxt(robotsSource, { targetPath, disabled });
    allFindings.push(...robotsReport.findings);
  }

  let sitemapReport = null;
  if (sitemapSource != null) {
    sitemapReport = lintSitemapXml(sitemapSource, {
      config: cfg,
      canonicalUrl: pageReport?.canonical || resolvedUrl,
      disabled,
    });
    allFindings.push(...sitemapReport.findings);
    if (robotsSource != null && sitemapReport.sample_urls?.length && !disabled.has("seo/sitemap-url-blocked-by-robots")) {
      const blockedUrls = [];
      for (const loc of sitemapReport.sample_urls) {
        try {
          const u = new URL(loc);
          const check = lintRobotsTxt(robotsSource, { targetPath: u.pathname + u.search, skipBlocksAll: true, disabled: new Set(["seo/robots-disallow-all", "seo/robots-missing-sitemap", "seo/robots-invalid-sitemap-url", "seo/robots-directive-before-agent"]) });
          if (check.target_blocked) blockedUrls.push(loc);
        } catch {}
      }
      if (blockedUrls.length > 0) {
        allFindings.push({
          rule_id: "seo/sitemap-url-blocked-by-robots",
          severity: "high",
          area: "sitemap",
          message: blockedUrls.length + " sitemap URL(s) are disallowed by robots.txt (e.g. " + blockedUrls[0] + ").",
          blocked_urls: blockedUrls.slice(0, 5),
        });
      }
    }
  }

  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of allFindings) counts[f.severity] = (counts[f.severity] || 0) + 1;

  return {
    ok: counts.critical === 0 && counts.high === 0,
    mode: url ? "live_url" : "offline",
    url: resolvedUrl ? sanitizeUrlForReport(resolvedUrl) : null,
    ...(fetchMeta ? { fetch: fetchMeta } : {}),
    ...(Object.keys(crawlFetches).length ? { crawl_fetches: crawlFetches } : {}),
    page: pageReport ? { ...pageReport, findings: undefined } : null,
    robots: robotsReport ? { ...robotsReport, findings: undefined } : null,
    sitemap: sitemapReport ? { ...sitemapReport, findings: undefined } : null,
    findings: allFindings,
    summary: {
      findings_total: allFindings.length,
      by_severity: counts,
    },
    effective_config: { ...cfg, max_bytes: effectiveMaxBytes, timeout_ms: effectiveTimeoutMs },
    disabled_rules: [...disabled].sort(),
  };
}

function resolveExitCode(findings, failOn) {
  const threshold = failOn ? SEVERITY_RANK[failOn] : Infinity;
  let maxSev = -1;
  for (const f of findings) {
    const rank = SEVERITY_RANK[f.severity] ?? 0;
    if (rank > maxSev) maxSev = rank;
  }
  if (maxSev >= threshold) return EXIT_CODES.FINDINGS;
  if (findings.some((f) => (SEVERITY_RANK[f.severity] ?? 0) >= SEVERITY_RANK.low)) return EXIT_CODES.WARNINGS;
  return EXIT_CODES.OK;
}

function formatHuman(report) {
  const lines = [];
  lines.push("Technical SEO Audit (" + report.mode + (report.url ? ": " + report.url : "") + ")");
  if (report.page) {
    lines.push("  Title: " + (report.page.title || "(missing)") + " | Canonical: " + (report.page.canonical || "(missing)"));
    lines.push("  JSON-LD: " + (report.page.jsonld_types.join(", ") || "none") + " | Hreflang: " + report.page.hreflang_count + " | Words: " + report.page.word_count);
  }
  if (report.robots) {
    lines.push("  Robots: " + report.robots.groups_count + " group(s), " + report.robots.sitemaps.length + " sitemap(s), blocks_all=" + report.robots.blocks_all);
  }
  if (report.sitemap) {
    lines.push("  Sitemap (" + report.sitemap.kind + "): " + report.sitemap.url_count + " URL(s)");
  }
  lines.push("");
  if (report.findings.length === 0) {
    lines.push("Findings: none (clean)");
  } else {
    lines.push("Findings (" + report.findings.length + "):");
    for (const f of report.findings) {
      lines.push("  [" + f.severity.toUpperCase() + "] " + f.rule_id + ": " + f.message);
    }
  }
  return lines.join("\n") + "\n";
}

function readLocalFile(filePath, label) {
  try {
    if (filePath === "-") return readFileSync(0, "utf8");
    const realIn = realpathSync(resolve(filePath));
    const st = lstatSync(realIn);
    if (!st.isFile() || st.size > 16 * 1024 * 1024) throw new Error(label + " must be a regular file <= 16 MiB");
    return readFileSync(realIn, "utf8");
  } catch (err) {
    throw new SkillError(
      makeErrorCode(PREFIX, "READ_FAILED"),
      "Could not read " + label + " file: " + filePath,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.RUNTIME,
        side_effects: "none",
        retries_safe: 1,
        fix: "Verify the " + label + " file exists and is readable.",
        context: { path: filePath },
        cause: err,
      },
    );
  }
}

const SELFTEST_CASES = [
  {
    name: "clean-html-robots-sitemap-offline",
    run: async () => {
      const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Acme Cloud Technical SEO Guide</title>
<meta name="description" content="Complete technical guide to canonical tags, robots rules, XML sitemaps, hreflang clusters, and structured data.">
<meta property="og:title" content="Acme Cloud Technical SEO Guide"><meta property="og:description" content="Technical guide to crawlability and structured data."><meta property="og:image" content="https://example.com/og.png">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="https://example.com/guide">
<link rel="alternate" hreflang="en" href="https://example.com/guide">
<link rel="alternate" hreflang="x-default" href="https://example.com/guide">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"Technical SEO Guide","author":{"@type":"Organization","name":"Acme Cloud"}}</script>
</head><body><h1>Technical SEO Guide</h1><p>${"Crawlability, canonical alignment, structured data validation, and clean sitemaps keep indexation predictable across releases. ".repeat(14)}</p></body></html>`;
      const robots = "User-agent: *\nDisallow: /admin\nSitemap: https://example.com/sitemap.xml\n";
      const sitemap = '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/guide</loc><lastmod>2026-12-01</lastmod></url></urlset>';
      const r = await auditSeo({ html, baseUrl: "https://example.com/guide", robotsText: robots, sitemapText: sitemap });
      if (r.findings.length !== 0) throw new Error("expected 0 findings, got " + JSON.stringify(r.findings.map((f) => f.rule_id)));
      return { ok: true, detail: "offline HTML + robots + sitemap clean" };
    },
  },
  {
    name: "ssrf-refuses-loopback-and-private-network",
    run: async () => {
      const loopback = "http://" + [127, 0, 0, 1].join(".") + "/admin"; const privateNet = "http://" + [10, 0, 0, 1].join(".") + "/internal"; for (const target of [loopback, privateNet]) {
        let refused = false;
        try {
          await auditSeo({ url: target });
        } catch (err) {
          if (err instanceof SkillError && err.code === "GSKILLS_SEO_SSRF_BLOCKED") refused = true;
          else throw err;
        }
        if (!refused) throw new Error("expected SSRF refusal for " + target);
      }
      return { ok: true, detail: "loopback and private-network blocked via lib/fetch-page.mjs" };
    },
  },
  {
    name: "catches-canonical-hreflang-jsonld-and-robots-errors",
    run: async () => {
      const badHtml = `<html><head>
        <meta name="robots" content="noindex">
        <link rel="canonical" href="/relative">
        <link rel="alternate" hreflang="english-bad" href="/en">
        <script type="application/ld+json">{ bad json</script>
      </head><body><p>Short.</p></body></html>`;
      const badRobots = "User-agent: *\nDisallow: /\n";
      const r = await auditSeo({ html: badHtml, robotsText: badRobots });
      const ids = new Set(r.findings.map((f) => f.rule_id));
      for (const req of ["seo/missing-title", "seo/noindex-detected", "seo/relative-canonical", "seo/invalid-hreflang-code", "seo/jsonld-invalid-json", "seo/robots-disallow-all"]) {
        if (!ids.has(req)) throw new Error("missed finding: " + req);
      }
      return { ok: true, detail: "caught " + r.findings.length + " technical SEO defects" };
    },
  },
];

export async function runSeoCli(argv = process.argv.slice(2), io = {}) {
  return runCli({
    skill: SKILL,
    prefix: PREFIX,
    argv,
    usage: USAGE,
    spec: {
      url: { type: "string", default: undefined },
      html: { type: "string", default: undefined },
      "base-url": { type: "string", default: undefined },
      robots: { type: "string", default: undefined },
      sitemap: { type: "string", default: undefined },
      "check-crawl-files": { type: "boolean", default: false },
      "allow-cross-site": { type: "boolean", default: false },
      "max-bytes": { type: "number", default: undefined },
      "timeout-ms": { type: "number", default: undefined },
      accept: { type: "string", default: undefined },
      out: { type: "string", default: undefined },
    },
    selftest: SELFTEST_CASES,
    stdout: io.stdout,
    stderr: io.stderr,
    main: async ({ flags, positionals }) => {
      if (positionals.length > 1) {
        throw new SkillError(
          makeErrorCode(PREFIX, "USAGE"),
          "Expected at most one positional argument (<file.html> or <https://url>).",
          { skill: SKILL, exitCode: EXIT_CODES.USAGE, side_effects: "none", retries_safe: 0, fix: "Run: " + USAGE },
        );
      }
      let targetUrl = flags.url || null;
      let htmlFile = flags.html || null;
      if (positionals.length === 1) {
        const arg = positionals[0];
        if (/^https?:\/\//i.test(arg)) targetUrl = arg;
        else htmlFile = arg;
      }
      const cfg = parseConfigOption(flags.config);
      const failOn = parseFailOn(flags["fail-on"]);
      const disabled = expandDisabled(flags.disable);
      const html = htmlFile ? readLocalFile(htmlFile, "HTML") : null;
      const robotsText = flags.robots ? readLocalFile(flags.robots, "robots.txt") : null;
      const sitemapText = flags.sitemap ? readLocalFile(flags.sitemap, "sitemap.xml") : null;

      const report = await auditSeo({
        url: targetUrl,
        html,
        baseUrl: flags["base-url"] || null,
        robotsText,
        sitemapText,
        checkCrawlFiles: Boolean(flags["check-crawl-files"]),
        allowCrossSite: Boolean(flags["allow-cross-site"]),
        maxBytes: flags["max-bytes"],
        timeoutMs: flags["timeout-ms"],
        accept: flags.accept,
        config: cfg,
        disabled,
        lookup: io.lookup,
        fetchImpl: io.fetchImpl,
      });
      const exitCode = resolveExitCode(report.findings, failOn);
      report.exit_code = exitCode;
      if (flags.out) {
        if (flags.json || flags.out.endsWith(".json")) {
          writeJsonAtomic(flags.out, report, { force: flags.force, skill: SKILL, prefix: PREFIX });
        } else {
          writeFileAtomic(flags.out, formatHuman(report), { force: flags.force, skill: SKILL, prefix: PREFIX });
        }
      }
      return { data: report, text: formatHuman(report), exitCode };
    },
  });
}

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runSeoCli(process.argv.slice(2));
  process.exit(code);
}
