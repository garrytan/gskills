#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  schemaError as makeSchemaError,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

export const SKILL = "landing-page-cro";
export const PREFIX = "CRO";

function schemaError(pointer, expected, received, opts = {}) {
  return makeSchemaError({ ...opts, pointer, expected, received });
}

const SENSITIVE_QUERY_PARAM_RE = /^(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|auth|key|secret|password|passwd|sig|signature|client_secret|x-amz-signature|x-amz-credential|x-amz-security-token|session|jwt|bearer)$/i;

function redactParamString(paramStr) {
  if (!paramStr) return paramStr;
  const params = new URLSearchParams(paramStr);
  let changed = false;
  for (const k of [...params.keys()]) {
    if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
      params.set(k, "[REDACTED]");
      changed = true;
    }
  }
  return changed ? params.toString() : paramStr;
}

function redactFragment(rawHash) {
  if (!rawHash) return rawHash;
  const qIdx = rawHash.indexOf("?");
  if (qIdx >= 0) {
    const before = rawHash.slice(0, qIdx);
    if (!before.includes("=") && !before.includes("&")) {
      return before + "?" + redactParamString(rawHash.slice(qIdx + 1));
    }
    return redactParamString(rawHash);
  }
  if (rawHash.includes("=")) {
    return redactParamString(rawHash);
  }
  return rawHash;
}

function sanitizeHrefForReport(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s) && !s.startsWith("//")) {
    const hashIdx = s.indexOf("#");
    const beforeHash = hashIdx >= 0 ? s.slice(0, hashIdx) : s;
    const rawHash = hashIdx >= 0 ? s.slice(hashIdx + 1) : "";
    const qIdx = beforeHash.indexOf("?");
    const basePart = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
    const cleanQuery = qIdx >= 0 ? "?" + redactParamString(beforeHash.slice(qIdx + 1)) : "";
    const cleanHash = hashIdx >= 0 ? "#" + redactFragment(rawHash) : "";
    return basePart + cleanQuery + cleanHash;
  }
  try {
    const u = new URL(s.startsWith("//") ? "https:" + s : s);
    if (u.protocol === "http:" || u.protocol === "https:") {
      u.username = "";
      u.password = "";
      for (const k of [...u.searchParams.keys()]) {
        if (SENSITIVE_QUERY_PARAM_RE.test(k)) u.searchParams.set(k, "[REDACTED]");
      }
      if (u.hash.length > 1) {
        u.hash = "#" + redactFragment(u.hash.slice(1));
      }
      return u.href;
    }
  } catch {}
  return s.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+@)/gi, "$1[REDACTED]@");
}


export const DEFAULT_CONFIG = Object.freeze({
  max_headline_words: 14,
  max_hero_ctas: 3,
  warn_form_fields: 5,
  high_form_fields: 7,
  max_reading_grade: 11.0,
  high_reading_grade: 14.0,
  max_paragraph_words: 75,
  max_buzzwords: 3,
  max_fixed_inline_px: 599,
});

const SEVERITY_RANK = Object.freeze({
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

const VAGUE_CTA_SET = new Set([
  "submit",
  "click here",
  "learn more",
  "more info",
  "read more",
  "go",
  "send",
  "continue",
  "ok",
  "next",
  "here",
]);

const BUZZWORDS = [
  "synergy",
  "leverage",
  "paradigm",
  "best-in-class",
  "next-gen",
  "revolutionary",
  "disruptive",
  "world-class",
  "seamlessly",
  "holistic",
  "end-to-end",
  "game-changing",
  "cutting-edge",
  "thought leadership",
];

const HIGH_FRICTION_FIELD_RE = /(?:phone|tel|mobile|fax|address|street|zip|postal|ssn|birth|dob|budget|revenue|company[_-]?size|employees)/i;
const AUTOCOMPLETE_CANDIDATE_RE = /^(?:email|tel|name|given-name|family-name|first[-_]?name|last[-_]?name|full[-_]?name|organization|company)$/i;

const USAGE =
  "usage: node skills/landing-page-cro/scripts/cro-audit.mjs <page.html|-> [--json] [--fail-on critical|high|medium|low|none] [--disable <rule-id>] [--config <json|file>] [--out <path> [--force]] [--selftest]";

function round2(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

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
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : " ";
    });
}

function stripTags(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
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
    out.push({ attrs: parseAttributes(m[1]), inner: m[2], text: stripTags(m[2]), raw: m[0], index: m.index });
  }
  return out;
}

function extractVoidTags(html, tagName) {
  const out = [];
  const re = new RegExp("<" + tagName + "\\b([^>]*?)\\/?>", "gi");
  for (const m of html.matchAll(re)) {
    out.push({ attrs: parseAttributes(m[1]), raw: m[0], index: m.index });
  }
  return out;
}

function countSyllables(word) {
  const clean = word.toLowerCase().replace(/[^a-z]/g, "");
  if (!clean) return 0;
  if (clean.length <= 3) return 1;
  const trimmed = clean.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "").replace(/^y/, "");
  const groups = trimmed.match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

function computeReadability(text) {
  const words = (String(text || "").match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []);
  const wordCount = words.length;
  const sentences = String(text || "")
    .split(/[.!?]+(?:\s+|$)/)
    .map((s) => s.trim())
    .filter((s) => /[A-Za-z0-9]/.test(s));
  const sentenceCount = Math.max(1, sentences.length);
  let syllables = 0;
  for (const w of words) syllables += countSyllables(w);
  const avgWordsPerSentence = wordCount / sentenceCount;
  const avgSyllablesPerWord = wordCount > 0 ? syllables / wordCount : 0;
  const fkGrade = wordCount >= 10
    ? 0.39 * avgWordsPerSentence + 11.8 * avgSyllablesPerWord - 15.59
    : null;
  return {
    word_count: wordCount,
    sentence_count: sentences.length,
    avg_words_per_sentence: round2(avgWordsPerSentence),
    flesch_kincaid_grade: fkGrade !== null ? round2(Math.max(0, fkGrade)) : null,
  };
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
        fix: 'Pass a JSON object, e.g. {"max_reading_grade": 10}.',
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

function extractHeroHtml(bodyHtml) {
  const withoutNav = bodyHtml.replace(/<(?:nav|footer)\b[^>]*>[\s\S]*?<\/(?:nav|footer)>/gi, " ");
  const heroMatch =
    /<(?:section|div|header)\b[^>]*\b(?:id|class)\s*=\s*["'][^"']*\bhero\b[^"']*["'][^>]*>[\s\S]*?<\/(?:section|div|header)>/i.exec(withoutNav) ||
    /<section\b[^>]*>[\s\S]*?<\/section>/i.exec(withoutNav) ||
    /<main\b[^>]*>[\s\S]*?<\/main>/i.exec(withoutNav);
  if (heroMatch) return heroMatch[0];
  return withoutNav.slice(0, Math.min(withoutNav.length, 4000));
}

function extractCtas(htmlFragment) {
  const ctas = [];
  for (const b of extractTags(htmlFragment, "button")) {
    const type = (b.attrs.type || "submit").toLowerCase();
    if (type === "reset") continue;
    const label = b.text || b.attrs["aria-label"] || "";
    if (label) ctas.push({ tag: "button", label, href: null, vague: VAGUE_CTA_SET.has(label.toLowerCase()) });
  }
  for (const inp of extractVoidTags(htmlFragment, "input")) {
    const type = (inp.attrs.type || "text").toLowerCase();
    if (type !== "submit" && type !== "button") continue;
    const label = (inp.attrs.value || inp.attrs["aria-label"] || "").trim();
    if (label) ctas.push({ tag: "input", label, href: null, vague: VAGUE_CTA_SET.has(label.toLowerCase()) });
  }
  for (const a of extractTags(htmlFragment, "a")) {
    const cls = (a.attrs.class || "").toLowerCase();
    const role = (a.attrs.role || "").toLowerCase();
    const href = (a.attrs.href || "").trim();
    const label = a.text || a.attrs["aria-label"] || "";
    const looksCta =
      role === "button" ||
      /\b(?:btn|button|cta|primary|signup|sign-up|trial|demo)\b/.test(cls) ||
      /\b(?:start|try|get started|book|request|sign up|create|join|schedule|download|buy|claim)\b/i.test(label) ||
      VAGUE_CTA_SET.has(label.toLowerCase());
    if (label && looksCta) {
      ctas.push({ tag: "a", label, href: sanitizeHrefForReport(href), vague: VAGUE_CTA_SET.has(label.toLowerCase()) });
    }
  }
  return ctas;
}

export function auditLandingPage(htmlInput, { config = DEFAULT_CONFIG, disabled = new Set() } = {}) {
  if (typeof htmlInput !== "string" || !htmlInput.trim()) {
    throw schemaError("/", "non-empty HTML document", typeof htmlInput, { skill: SKILL, prefix: PREFIX });
  }
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const html = htmlInput.replace(/<!--[\s\S]*?-->/g, " ");
  const findings = [];
  const addFinding = (rule_id, severity, dimension, message, details = {}) => {
    if (disabled.has(rule_id)) return;
    findings.push({ rule_id, severity, dimension, message, ...details });
  };

  const htmlTag = extractVoidTags(html, "html")[0];
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  const headHtml = headMatch ? headMatch[1] : "";
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const bodyHtml = bodyMatch ? bodyMatch[1] : html;
  const heroHtml = extractHeroHtml(bodyHtml);

  // 1. Hero & CTA Clarity
  const h1s = extractTags(bodyHtml, "h1");
  const primaryH1 = h1s[0]?.text || null;
  const h1Words = primaryH1 ? primaryH1.split(/\s+/).filter(Boolean).length : 0;

  if (h1s.length === 0) {
    addFinding("cro/missing-h1", "high", "hero_cta", "Page has no <h1> headline to establish the core value proposition.");
  } else {
    if (h1s.length > 1) {
      addFinding("cro/multiple-h1", "medium", "hero_cta", "Page contains " + h1s.length + " <h1> tags, diluting primary headline hierarchy.", { count: h1s.length });
    }
    if (h1Words > cfg.max_headline_words) {
      addFinding("cro/long-headline", "medium", "hero_cta", "Primary <h1> is " + h1Words + " words (> " + cfg.max_headline_words + "); tighten for immediate scannability.", { words: h1Words, max_words: cfg.max_headline_words });
    }
  }

  const heroCtas = extractCtas(heroHtml);
  const allCtas = extractCtas(bodyHtml);
  const vagueCtas = allCtas.filter((c) => c.vague);

  if (heroCtas.length === 0) {
    addFinding("cro/missing-primary-cta", "high", "hero_cta", "No clear call-to-action button or action link found in the hero/above-the-fold section.");
  } else if (heroCtas.length > cfg.max_hero_ctas) {
    addFinding("cro/competing-hero-ctas", "medium", "hero_cta", "Hero contains " + heroCtas.length + " competing CTAs (> " + cfg.max_hero_ctas + "); focus on one primary action.", { count: heroCtas.length, labels: heroCtas.map((c) => c.label) });
  }
  for (const vc of vagueCtas) {
    addFinding("cro/vague-cta-copy", "medium", "hero_cta", 'CTA "' + vc.label + '" uses generic copy instead of a specific outcome/action verb.', { label: vc.label });
  }

  // 2. Form Friction Audit
  const forms = extractTags(bodyHtml, "form");
  const formSummaries = [];
  for (let fi = 0; fi < forms.length; fi++) {
    const f = forms[fi];
    const labels = extractTags(f.inner, "label");
    const labeledFor = new Set(labels.map((l) => l.attrs.for).filter(Boolean));
    const fields = [];
    for (const inp of extractVoidTags(f.inner, "input")) {
      const type = (inp.attrs.type || "text").toLowerCase();
      if (["hidden", "submit", "button", "image", "reset"].includes(type)) continue;
      fields.push({ tag: "input", type, attrs: inp.attrs, index: inp.index });
    }
    for (const sel of extractTags(f.inner, "select")) {
      fields.push({ tag: "select", type: "select", attrs: sel.attrs, index: sel.index });
    }
    for (const ta of extractTags(f.inner, "textarea")) {
      fields.push({ tag: "textarea", type: "textarea", attrs: ta.attrs, index: ta.index });
    }

    let unlabeledCount = 0;
    let missingAutocompleteCount = 0;
    const highFrictionFields = [];

    for (const field of fields) {
      const id = field.attrs.id || "";
      const name = field.attrs.name || "";
      const wrappedByLabel = labels.some((l) => field.index > l.index && field.index < l.index + l.raw.length);
      const hasLabel =
        Boolean(id && labeledFor.has(id)) ||
        wrappedByLabel ||
        Boolean(field.attrs["aria-label"]) ||
        Boolean(field.attrs["aria-labelledby"]);
      if (!hasLabel) unlabeledCount++;

      const fieldHint = (name + " " + id + " " + field.type).trim();
      if (field.tag === "input" && (AUTOCOMPLETE_CANDIDATE_RE.test(field.type) || AUTOCOMPLETE_CANDIDATE_RE.test(name))) {
        if (!field.attrs.autocomplete) missingAutocompleteCount++;
      }
      const isOptional = !Object.hasOwn(field.attrs, "required") && /optional/i.test(field.attrs.placeholder || "");
      if (!isOptional && HIGH_FRICTION_FIELD_RE.test(fieldHint)) {
        highFrictionFields.push(name || id || field.type);
      }
    }

    if (fields.length >= cfg.high_form_fields) {
      addFinding("cro/high-form-friction", "high", "form_friction", "Form #" + (fi + 1) + " asks for " + fields.length + " visible fields (>= " + cfg.high_form_fields + "); trim non-essential inputs.", { form_index: fi, field_count: fields.length });
    } else if (fields.length >= cfg.warn_form_fields) {
      addFinding("cro/high-form-friction", "medium", "form_friction", "Form #" + (fi + 1) + " has " + fields.length + " visible fields (>= " + cfg.warn_form_fields + "); consider progressive profiling.", { form_index: fi, field_count: fields.length });
    }
    if (unlabeledCount > 0) {
      addFinding("cro/unlabeled-form-field", "high", "form_friction", "Form #" + (fi + 1) + " has " + unlabeledCount + " visible field(s) without an associated <label> or aria-label.", { form_index: fi, unlabeled_count: unlabeledCount });
    }
    if (missingAutocompleteCount > 0) {
      addFinding("cro/missing-autocomplete", "low", "form_friction", "Form #" + (fi + 1) + " has " + missingAutocompleteCount + " identity/contact field(s) missing autocomplete attributes.", { form_index: fi, count: missingAutocompleteCount });
    }
    if (highFrictionFields.length > 0) {
      addFinding("cro/high-friction-field-early", "medium", "form_friction", "Form #" + (fi + 1) + " requests high-friction field(s) upfront: " + highFrictionFields.join(", ") + ".", { form_index: fi, fields: highFrictionFields });
    }

    formSummaries.push({
      form_index: fi,
      visible_fields: fields.length,
      unlabeled_fields: unlabeledCount,
      missing_autocomplete: missingAutocompleteCount,
      high_friction_fields: highFrictionFields,
    });
  }

  // 3. Social Proof & Trust / Risk Reversal
  const plainBody = stripTags(bodyHtml);
  const blockquotes = extractTags(bodyHtml, "blockquote");
  const hasCustomerMetric = /\b\d[\d,.]*\+?\s*(?:k|m|million|thousand)?\s+(?:teams|companies|customers|users|developers|organizations|orgs|businesses|reviews|stars)\b/i.test(plainBody);
  const hasLogoStrip = /\b(?:trusted by|used by|loved by|backed by|customers include|as seen in)\b/i.test(plainBody);
  const hasRating = /\b[45]\.\d\s*\/\s*5\b|\b\d\s+out of\s+5\s+stars?\b/i.test(plainBody);
  const socialProofSignals = [];
  if (blockquotes.length > 0) socialProofSignals.push("testimonials:" + blockquotes.length);
  if (hasCustomerMetric) socialProofSignals.push("customer_metrics");
  if (hasLogoStrip) socialProofSignals.push("customer_logos");
  if (hasRating) socialProofSignals.push("ratings");

  if (socialProofSignals.length === 0) {
    addFinding("cro/missing-social-proof", "medium", "social_proof", "No concrete social proof detected (testimonials, customer counts, ratings, or customer logo strip).");
  }

  const hasRiskReversal = /\b(?:no credit card|free trial|cancel anytime|money[- ]back|guarantee|soc\s*2|gdpr|hipaa|no spam|unsubscribe anytime|privacy policy)\b/i.test(plainBody);
  if (!hasRiskReversal) {
    addFinding("cro/missing-risk-reversal", "low", "social_proof", "No risk-reversal or trust cue found near conversion points (e.g., no credit card, cancel anytime, security badge, or privacy reassurance).");
  }

  // 4. Mobile Viewport & Meta Hygiene
  const metas = extractVoidTags(html, "meta");
  const viewportMeta = metas.find((m) => (m.attrs.name || "").toLowerCase() === "viewport");
  const titleTag = extractTags(headHtml || html, "title")[0];
  const langAttr = htmlTag?.attrs?.lang || "";

  if (!viewportMeta || !/width\s*=\s*device-width/i.test(viewportMeta.attrs.content || "")) {
    addFinding("cro/missing-viewport", "high", "mobile_hygiene", 'Missing responsive <meta name="viewport" content="width=device-width, initial-scale=1">.');
  } else if (/user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\.0+)?(?:\D|$)/i.test(viewportMeta.attrs.content || "")) {
    addFinding("cro/zoom-disabled-viewport", "high", "mobile_hygiene", "Viewport meta disables pinch-to-zoom (user-scalable=no or maximum-scale=1), hurting mobile usability and accessibility.");
  }

  if (!titleTag || !titleTag.text) {
    addFinding("cro/missing-meta-title", "medium", "mobile_hygiene", "Missing non-empty <title> element.");
  }
  if (!langAttr.trim()) {
    addFinding("cro/missing-html-lang", "low", "mobile_hygiene", 'Root <html> element is missing a lang attribute (e.g. lang="en").');
  }

  const headScripts = extractVoidTags(headHtml, "script").filter((s) => Boolean(s.attrs.src));
  const blockingScripts = headScripts.filter((s) => !Object.hasOwn(s.attrs, "async") && !Object.hasOwn(s.attrs, "defer") && (s.attrs.type || "").toLowerCase() !== "module");
  if (blockingScripts.length > 0) {
    addFinding("cro/render-blocking-head-script", "medium", "mobile_hygiene", blockingScripts.length + " synchronous external <script> tag(s) in <head> without defer/async delay above-the-fold paint.", { count: blockingScripts.length });
  }

  const fixedWideMatches = [...bodyHtml.matchAll(/style\s*=\s*["'][^"']*\bwidth\s*:\s*(\d+)px/gi)]
    .map((m) => Number(m[1]))
    .filter((px) => px > cfg.max_fixed_inline_px);
  if (fixedWideMatches.length > 0) {
    addFinding("cro/fixed-wide-inline-style", "medium", "mobile_hygiene", "Found " + fixedWideMatches.length + " inline fixed pixel width(s) > " + cfg.max_fixed_inline_px + "px (max " + Math.max(...fixedWideMatches) + "px), risking horizontal overflow on 375px mobile screens.", { widths_px: fixedWideMatches });
  }

  const heroImages = extractVoidTags(heroHtml, "img");
  const heroMissingAlt = heroImages.filter((img) => !Object.hasOwn(img.attrs, "alt"));
  if (heroMissingAlt.length > 0) {
    addFinding("cro/hero-image-missing-alt", "low", "mobile_hygiene", heroMissingAlt.length + " hero <img> tag(s) lack an alt attribute.", { count: heroMissingAlt.length });
  }

  // 5. Readability & Copy Clarity
  const copySourceHtml = bodyHtml.replace(/<(?:nav|footer|header)\b[^>]*>[\s\S]*?<\/(?:nav|footer|header)>/gi, " ");
  const copyText = stripTags(copySourceHtml);
  const readability = computeReadability(copyText);

  if (readability.flesch_kincaid_grade !== null) {
    if (readability.flesch_kincaid_grade > cfg.high_reading_grade) {
      addFinding("cro/high-reading-grade", "high", "readability", "Copy reading grade (" + readability.flesch_kincaid_grade + ") exceeds " + cfg.high_reading_grade + "; simplify sentences for faster landing-page comprehension.", { grade: readability.flesch_kincaid_grade });
    } else if (readability.flesch_kincaid_grade > cfg.max_reading_grade) {
      addFinding("cro/high-reading-grade", "medium", "readability", "Copy reading grade (" + readability.flesch_kincaid_grade + ") exceeds target (" + cfg.max_reading_grade + ").", { grade: readability.flesch_kincaid_grade });
    }
  }

  const paragraphs = extractTags(copySourceHtml, "p");
  const wallParagraphs = paragraphs
    .map((p, idx) => ({ index: idx, words: p.text.split(/\s+/).filter(Boolean).length }))
    .filter((p) => p.words > cfg.max_paragraph_words);
  if (wallParagraphs.length > 0) {
    addFinding("cro/wall-of-text", "medium", "readability", wallParagraphs.length + " paragraph(s) exceed " + cfg.max_paragraph_words + " words (longest: " + Math.max(...wallParagraphs.map((p) => p.words)) + " words); split into scannable blocks.", { count: wallParagraphs.length, max_words: Math.max(...wallParagraphs.map((p) => p.words)) });
  }

  const lowerCopy = copyText.toLowerCase();
  const buzzwordHits = [];
  for (const bw of BUZZWORDS) {
    const re = new RegExp("\\b" + bw.replace(/[.*+?^$()|[\]\\]/g, "\\$&") + "\\b", "gi");
    const m = lowerCopy.match(re);
    if (m) buzzwordHits.push({ term: bw, count: m.length });
  }
  const totalBuzzwords = buzzwordHits.reduce((s, h) => s + h.count, 0);
  if (totalBuzzwords > cfg.max_buzzwords) {
    addFinding("cro/buzzword-heavy-copy", "medium", "readability", "Detected " + totalBuzzwords + " vague marketing buzzword occurrences (> " + cfg.max_buzzwords + "): " + buzzwordHits.map((b) => b.term).join(", ") + ".", { total: totalBuzzwords, hits: buzzwordHits });
  }

  // Transparent 0-100 dimension scoring
  const penalties = { critical: 25, high: 15, medium: 7, low: 3, info: 0 };
  const dimScores = { hero_cta: 25, form_friction: 20, social_proof: 15, mobile_hygiene: 20, readability: 20 };
  for (const f of findings) {
    if (Object.hasOwn(dimScores, f.dimension)) {
      dimScores[f.dimension] = Math.max(0, dimScores[f.dimension] - (penalties[f.severity] ?? 0));
    }
  }
  const totalScore = Object.values(dimScores).reduce((s, v) => s + v, 0);

  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1;

  return {
    ok: counts.critical === 0 && counts.high === 0,
    score: totalScore,
    dimensions: dimScores,
    metrics: {
      headline: primaryH1,
      headline_words: h1Words,
      h1_count: h1s.length,
      hero_ctas: heroCtas,
      total_ctas: allCtas.length,
      forms: formSummaries,
      social_proof_signals: socialProofSignals,
      has_risk_reversal: hasRiskReversal,
      has_viewport: Boolean(viewportMeta),
      readability,
      buzzwords_found: totalBuzzwords,
    },
    findings,
    summary: {
      findings_total: findings.length,
      by_severity: counts,
    },
    effective_config: cfg,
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
  lines.push("Landing Page CRO Audit — Score " + report.score + "/100");
  lines.push("  Headline: " + (report.metrics.headline || "(missing)") + " (" + report.metrics.headline_words + " words)");
  lines.push("  Hero CTAs: " + (report.metrics.hero_ctas.map((c) => c.label).join(", ") || "(none)"));
  lines.push("  Forms: " + report.metrics.forms.length + " | Social proof: " + (report.metrics.social_proof_signals.join(", ") || "none") + " | FK grade: " + (report.metrics.readability.flesch_kincaid_grade ?? "n/a"));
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

function readHtmlInput(inputArg) {
  try {
    if (inputArg === "-") return readFileSync(0, "utf8");
    const realIn = realpathSync(resolve(inputArg));
    const st = lstatSync(realIn);
    if (!st.isFile() || st.size > 16 * 1024 * 1024) throw new Error("HTML input must be a regular file <= 16 MiB");
    return readFileSync(realIn, "utf8");
  } catch (err) {
    throw new SkillError(
      makeErrorCode(PREFIX, "READ_FAILED"),
      "Could not read landing page HTML: " + inputArg,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.RUNTIME,
        side_effects: "none",
        retries_safe: 1,
        fix: "Confirm the HTML file exists and is readable, or pass '-' for stdin.",
        context: { input: inputArg },
        cause: err,
      },
    );
  }
}

const SELFTEST_CASES = [
  {
    name: "clean-landing-page-passes",
    run: () => {
      const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Acme Cloud — Deploy in Minutes</title></head>
<body>
  <section class="hero">
    <h1>Deploy verified cloud jobs in two minutes</h1>
    <p>Skip brittle scripts. Ship reliable pipelines with clear alerts and rollback safety.</p>
    <a class="btn primary" href="#signup">Start free trial</a>
    <p>No credit card required. Cancel anytime.</p>
  </section>
  <section>
    <p>Trusted by 1,200+ engineering teams with a 4.9/5 rating.</p>
    <blockquote>"We cut release prep time by half in week one." — Engineering Lead, Beacon Ops</blockquote>
    <form id="signup">
      <label for="work-email">Work email</label>
      <input id="work-email" name="email" type="email" autocomplete="email" required>
      <button type="submit">Create free account</button>
    </form>
  </section>
</body></html>`;
      const r = auditLandingPage(html);
      if (r.findings.length !== 0 || r.score !== 100) throw new Error("expected clean score 100, got " + r.score + " findings=" + r.findings.length);
      return { ok: true, detail: "score 100, 0 findings" };
    },
  },
  {
    name: "catches-friction-vague-cta-and-viewport-issues",
    run: () => {
      const bad = `<html><head><script src="/app.js"></script></head><body>
        <section class="hero">
          <a class="btn" href="/go">Click here</a>
          <div style="width:960px">Wide block</div>
        </section>
        <form>
          <input name="email" type="email">
          <input name="phone" type="tel" required>
          <input name="f3" type="text"><input name="f4" type="text"><input name="f5" type="text">
          <input name="f6" type="text"><input name="f7" type="text">
          <button type="submit">Submit</button>
        </form>
      </body></html>`;
      const r = auditLandingPage(bad);
      const ids = new Set(r.findings.map((f) => f.rule_id));
      for (const req of ["cro/missing-h1", "cro/vague-cta-copy", "cro/high-form-friction", "cro/unlabeled-form-field", "cro/missing-viewport", "cro/render-blocking-head-script", "cro/fixed-wide-inline-style", "cro/missing-social-proof"]) {
        if (!ids.has(req)) throw new Error("missing expected finding: " + req);
      }
      return { ok: true, detail: "caught " + r.findings.length + " friction issues" };
    },
  },
];

export async function runCroCli(argv = process.argv.slice(2), io = {}) {
  return runCli({
    skill: SKILL,
    prefix: PREFIX,
    argv,
    usage: USAGE,
    spec: {
      out: { type: "string", default: undefined },
    },
    selftest: SELFTEST_CASES,
    stdout: io.stdout,
    stderr: io.stderr,
    main: ({ flags, positionals }) => {
      if (positionals.length !== 1) {
        throw new SkillError(
          makeErrorCode(PREFIX, "USAGE"),
          "Provide exactly one HTML file path (or '-' for stdin).",
          {
            skill: SKILL,
            exitCode: EXIT_CODES.USAGE,
            side_effects: "none",
            retries_safe: 0,
            fix: "Run: " + USAGE,
          },
        );
      }
      const cfg = parseConfigOption(flags.config);
      const failOn = parseFailOn(flags["fail-on"]);
      const disabled = expandDisabled(flags.disable);
      const html = readHtmlInput(positionals[0]);
      const report = auditLandingPage(html, { config: cfg, disabled });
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
  const code = await runCroCli(process.argv.slice(2));
  process.exit(code);
}
